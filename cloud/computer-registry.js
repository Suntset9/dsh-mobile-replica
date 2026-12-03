import { tokenPattern } from '../public/computer-routes.js';

function clean(value, limit) {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, limit) : '';
}
export function registryMetadata(input) {
  const meta = {};
  const name = clean(input?.name, 80);
  if (typeof input?.fingerprint === 'string' && tokenPattern.test(input.fingerprint)) meta.fingerprint = input.fingerprint;
  if (name) meta.name = name;
  if (['codex', 'dsh'].includes(input?.engine)) meta.engine = input.engine;
  if (['win32', 'darwin', 'linux'].includes(input?.platform)) meta.platform = input.platform;
  if (typeof input?.version === 'string' && /^[0-9][0-9A-Za-z.-]{0,31}$/.test(input.version)) meta.version = input.version;
  return meta;
}

// Called inside the same transaction that checks enrollment. A self-signed
// heartbeat can request admission but cannot publish routes or edit DNS.
export async function noteCandidate(tx, id, machine) {
  const key = 'candidate:' + id;
  const previous = await tx.get(key);
  if (!previous && (await tx.list({ prefix:'candidate:', limit:100 })).size >= 100) return;
  const now = Date.now();
  if (previous && now - previous.seen < 30000) return;
  await tx.put(key, {meta:{...previous?.meta, ...registryMetadata(machine)}, seen:now});
}

async function records(storage, prefix) {
  const all = new Map();
  let startAfter;
  for (;;) {
    const page = await storage.list({prefix, limit:128, ...(startAfter ? {startAfter} : {})});
    for (const [key, value] of page) {
      all.set(key.slice(prefix.length), value);
      startAfter = key;
    }
    if (page.size < 128) return all;
  }
}

function registryEntry(id, owner, {route, candidate, blocked, alias, allowed}, now) {
  const meta = {...blocked?.meta, ...candidate?.meta, ...route?.meta};
  const registered = id === owner || allowed;
  const registration = blocked ? 'disabled' : registered ? 'approved' : 'pending';
  const seen = route?.seenAt || route?.stamp || candidate?.seen || blocked?.seen || 0;
  const stopped = route?.stoppedAt || 0;
  const historical = id !== owner && registration !== 'pending' && !alias && !meta.name &&
    !['codex','dsh'].includes(meta.engine) && (!!blocked || !!stopped || (seen > 0 && now - seen > 300000));
  return {
    id, owner:id === owner, registration, alias:alias || '', ...meta, seen, stopped, historical,
    published:!!route, adminChat:!!route?.adminChat && registered && !blocked,
    ...(registered && !blocked && route?.adminChat?.scope === 'workspace' ? {adminWorkspace:true} : {}),
  };
}

export async function adminRegistryList(storage, owner) {
  const [routes, candidates, blocked, names, allowed] = await Promise.all(
    ['route:', 'candidate:', 'blocked:', 'name:', 'allow:'].map(prefix => records(storage, prefix))
  );
  const ids = new Set([...routes.keys(), ...candidates.keys(), ...blocked.keys()]);
  const now = Date.now(), services = [];
  for (const id of ids) {
    const block = blocked.get(id);
    if (block?.removed) continue;
    services.push(registryEntry(id, owner, {route:routes.get(id), candidate:candidates.get(id),
      blocked:block, alias:names.get(id), allowed:allowed.has(id)}, now));
  }
  services.sort((a,b) => Number(b.owner) - Number(a.owner) || b.seen - a.seen || a.id.localeCompare(b.id));
  return services;
}

export async function registryAction(storage, owner, id, operation, input) {
  if (!tokenPattern.test(id) || !['rename','identify','approve','disable','restore','remove'].includes(operation)) return 400;
  if (id === owner && !['rename','identify'].includes(operation)) return 409;
  return storage.transaction(async tx => {
    const pending = await tx.get('candidate:' + id), route = await tx.get('route:' + id), blocked = await tx.get('blocked:' + id);
    if (blocked?.removed) return operation === 'remove' ? 200 : 404;
    if (!pending && !route && !blocked) return 404;
    if (operation === 'remove') {
      const entry = registryEntry(id, owner, {route, candidate:pending, blocked,
        alias:await tx.get('name:' + id), allowed:await tx.get('allow:' + id)}, Date.now());
      if (!entry.historical) return 409;
      // Retire this registration key so a late heartbeat or an old grant cannot republish it.
      await tx.put('blocked:' + id, {removed:true});
      for (const prefix of ['route:', 'candidate:', 'name:', 'allow:', 'delegate:']) await tx.delete(prefix + id);
    } else if (operation === 'identify') {
      // Identification also applies before admission. Only fill missing display fields.
      const record = route || pending;
      if (!record || blocked) return 409;
      const {name,engine,fingerprint} = registryMetadata(input);
      if (!name || !engine || !fingerprint) return 400;
      const current = record.meta || {};
      if ((current.fingerprint && current.fingerprint !== fingerprint) || (current.engine && current.engine !== engine)) return 409;
      const missing = Object.entries({name,engine,fingerprint}).filter(([field]) => !current[field]);
      if (missing.length) {
        const key = (route ? 'route:' : 'candidate:') + id;
        await tx.put(key, {...record, meta:{...current,...Object.fromEntries(missing)}});
      }
    } else if (operation === 'rename') {
      if (typeof input?.alias !== 'string' || input.alias.trim().length > 80) return 400;
      await tx.put('name:' + id, clean(input.alias, 80));
    } else if (operation === 'disable') {
      if (!blocked) await tx.put('blocked:' + id, {meta:pending?.meta || {}, seen:pending?.seen || 0});
      await tx.delete('allow:' + id);
      await tx.delete('candidate:' + id);
    } else {
      if ((operation === 'approve' && blocked) || (operation === 'restore' && !blocked)) return 409;
      if (blocked && !route) await tx.put('candidate:' + id, {meta:blocked.meta, seen:blocked.seen});
      await tx.delete('blocked:' + id);
      await tx.put('allow:' + id, true);
    }
    return 200;
  });
}
