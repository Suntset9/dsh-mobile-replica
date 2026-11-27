import { readFile, readdir, lstat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { createPublicKey, verify } from 'node:crypto';
import { stateRoot, dshHome } from './paths.js';
import { HttpError } from './store.js';

async function optional(path, fallback) {
  try {
    return await readFile(path);
  } catch (e) {
    if (e.code === 'ENOENT') return fallback;
    throw e;
  }
}
export async function ownRelease(root) {
  const path = join(root, 'release-feed'),
    signed = await optional(join(path, 'signed.json'), null);
  const version = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version;
  if (!signed) return { version, candidate: null };
  const record = JSON.parse(signed),
    data = Buffer.from(record.manifest, 'base64'),
    sig = Buffer.from(record.signature, 'base64');
  const key = createPublicKey(await readFile(join(path, 'trusted-ed25519.pem')));
  if (key.asymmetricKeyType !== 'ed25519' || !verify(null, data, key, sig))
    throw new HttpError(409, '自有发布源签名校验未通过');
  const c = JSON.parse(data);
  if (
    typeof c.version !== 'string' ||
    !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(c.version) ||
    !/^[a-f0-9]{64}$/.test(c.sha256) ||
    !Array.isArray(c.features) ||
    c.features.length > 100 ||
    !c.features.every((f) => typeof f === 'string' && f.length <= 256)
  )
    throw new HttpError(400, '候选清单格式无效');
  return { version, candidate: { version: c.version, sha256: c.sha256, features: c.features } };
}
export function adminTools(ctx, root, store) {
  const inbox = join(stateRoot(dshHome(root)), 'inbox');
  async function inboxFiles(days, clean) {
    const deadline = Date.now() - days * 86400000,
      items = [];
    let removed = 0,
      bytes = 0;
    for (const day of await readdir(inbox, { withFileTypes: true }).catch((e) => {
      if (e.code === 'ENOENT') return [];
      throw e;
    })) {
      if (!day.isDirectory() || !/^\d{4}-\d{2}-\d{2}$/.test(day.name)) continue;
      const base = join(inbox, day.name);
      for (const ent of await readdir(base, { withFileTypes: true })) {
        if (!ent.isFile()) continue;
        const path = join(base, ent.name),
          st = await lstat(path).catch((e) => {
            if (e.code !== 'ENOENT') throw e;
          });
        if (!st?.isFile()) continue;
        if (clean && st.mtimeMs < deadline) {
          await unlink(path).catch((e) => {
            if (e.code !== 'ENOENT') throw e;
          });
          removed++;
          bytes += st.size;
        } else items.push({ name: ent.name, date: day.name, at: st.mtimeMs, bytes: st.size });
      }
    }
    return {
      items: items.sort((a, b) => b.at - a.at).slice(0, 150),
      total: items.length,
      removed,
      bytes,
      auto: store.setting('inbox-auto') || 0,
    };
  }
  let cleaning;
  const clean = (days) =>
    (cleaning ||= inboxFiles(days, true).finally(() => {
      cleaning = null;
    }));
  const timer = setInterval(() => {
    const days = store.setting('inbox-auto');
    if (days) void clean(days).catch(() => {});
  }, 3600000);
  timer.unref();
  ctx.on?.('dispose', () => clearInterval(timer));
  async function services() {
    const raw = JSON.parse(await optional(join(root, 'mobile-services.json'), '[]'));
    if (!Array.isArray(raw)) throw new HttpError(400, 'Mac 上的服务目录无效');
    return raw.filter((e) => {
      if (
        !['desktop', 'preview', 'computer', 'route'].includes(e.kind) ||
        !/^[a-z0-9-]{1,60}$/.test(e.id) ||
        typeof e.name !== 'string'
      )
        return false;
      try {
        const url = new URL(e.url);
        return (
          !url.username &&
          !url.password &&
          !url.search &&
          !url.hash &&
          (url.protocol === 'https:' ||
            (e.kind === 'preview' &&
              url.protocol === 'http:' &&
              ['127.0.0.1', '[::1]'].includes(url.hostname)))
        );
      } catch {
        return false;
      }
    });
  }
  return async function admin(action, d, device) {
    if (action === 'devices/list')
      return {
        items: store
          .devices()
          .map(({ id, name, paired, tier }) => ({
            id,
            name,
            paired,
            tier: tier || 'standard',
            self: id === device,
          })),
      };
    if (action === 'devices/revoke') {
      if (d.confirm !== true || d.id === device || !store.device(d.id))
        throw new HttpError(400, '请选择另一台已配对设备并确认');
      store.revoke(d.id);
      return { ok: true };
    }
    if (action.startsWith('inbox/')) {
      if (action === 'inbox/list') return inboxFiles(0, false);
      if (![0, 1, 7, 30, 90].includes(d.days) || !d.confirm) throw new HttpError(400, '请确认清理天数');
      if (action === 'inbox/retention') return { days: store.setting('inbox-auto', d.days) };
      if (!d.days) throw new HttpError(400, '至少保留一天');
      return clean(d.days);
    }
    if (action.startsWith('release/')) {
      const r = await ownRelease(root);
      if (action === 'release/status') return { ...r, decision: store.setting('release-choice') || null };
      if (!r.candidate || r.candidate.sha256 !== d.sha256 || !['defer', 'request'].includes(d.choice))
        throw new HttpError(409, '请重新查看候选版本');
      return store.setting('release-choice', {
        sha256: d.sha256,
        version: r.candidate.version,
        choice: d.choice,
        at: Date.now(),
      });
    }
    const items = await services();
    if (action === 'services/list')
      return {
        items: items.map(({ id, kind, url, name }) => ({
          id,
          kind,
          name,
          url: url.startsWith('https://') ? url : undefined,
        })),
      };
    const target = items.find((e) => e.kind === 'preview' && e.id === d.id && e.url.startsWith('http://'));
    if (!target) throw new HttpError(404, 'Mac 未登记这个本地预览');
    const response = await fetch(target.url, { redirect: 'error', signal: AbortSignal.timeout(6000) });
    const type = response.headers.get('content-type') || '';
    if (!response.ok || !/^(text\/|application\/json)/i.test(type)) {
      await response.body?.cancel();
      throw new HttpError(415, '这个服务未返回可预览的页面或文本');
    }
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > 1024 * 1024) throw new HttpError(413, '预览页面超过 1 MB');
      chunks.push(chunk);
    }
    return { type, body: Buffer.concat(chunks).toString('utf8') };
  };
}
