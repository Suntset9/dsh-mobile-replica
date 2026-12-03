import { digestToken, tokenPattern } from '../public/computer-routes.js';

const ticketLifetime = 5 * 60_000;
const json = (status, value = {}) => Response.json(value, { status });
const isToken = value => typeof value === 'string' && tokenPattern.test(value);
const validBox = box => /^[\w-]{16}$/.test(box?.iv || '') && /^[\w-]{22,65536}$/.test(box?.data || '');

// The directory can join opaque slots to their heartbeats. Names and gateway
// fingerprints are encrypted by the owner. No pairing keys accompany this list.
export async function serveFleet({storage, env, request, id, action, token, readJson}) {
  if (!token) return json(403);
  const proof = await digestToken(token);
  const key = 'fleet:' + id;
  const memberKey = key + ':readers', ticketKey = key + ':ticket';
  if (!action && request.method === 'GET') {
    if (proof !== id && !(await storage.get(memberKey) || []).includes(proof)) return json(403);
    const fleet = await storage.get(key);
    if (!fleet) return json(404);
    const presence = {};
    if (fleet.slots.length) {
      const routes = await storage.get(fleet.slots.map(slot => 'route:' + slot));
      for (const [key, route] of routes) presence[key.slice(6)] = {seen:route.seenAt || route.stamp, stopped:route.stoppedAt || 0};
    }
    return json(200, {stamp:fleet.stamp, box:fleet.box, now:Date.now(), presence});
  }
  if (action === 'claim' && request.method === 'POST') {
    const {reader} = await readJson();
    if (!isToken(reader)) return json(400);
    const status = await storage.transaction(async tx => {
      const ticket = await tx.get(ticketKey);
      if (!ticket || ticket.hash !== proof || ticket.until <= Date.now() || (ticket.used && ticket.used !== reader)) return 410;
      const readers = await tx.get(memberKey) || [];
      if (!readers.includes(reader)) {
        if (readers.length >= 64) return 429;
        await tx.put(memberKey, [...readers,reader]);
      }
      await tx.put(ticketKey, {...ticket,used:reader});
      return 200;
    });
    return json(status);
  }
  if (id !== proof) return json(403);
  if (!action && request.method === 'PUT') {
    const {slots, stamp, box} = await readJson();
    if (!Number.isSafeInteger(stamp) || Math.abs(Date.now() - stamp) > 300_000 || !validBox(box) ||
        !Array.isArray(slots) || slots.length > 100 || !slots.every(isToken)) return json(400);
    if (!await storage.get(key)) {
      const parent = request.headers.get('X-Directory-Parent'), grant = request.headers.get('X-Directory-Grant');
      if (!isToken(parent) || !isToken(grant) || (parent !== env.OWNER_SLOT && !await storage.get('allow:' + parent)) ||
          await storage.get('delegate:' + parent) !== await digestToken(grant)) return json(403);
    }
    const status = await storage.transaction(async tx => {
      const previous = await tx.get(key);
      if (previous && previous.stamp >= stamp) return 409;
      await tx.put(key, {slots:[...new Set(slots)],stamp,box:{iv:box.iv,data:box.data}});
      return 200;
    });
    return json(status);
  }
  if (action === 'readers' && request.method === 'DELETE') {
    await storage.transaction(async tx => {
      await tx.delete(memberKey);
      await tx.delete(ticketKey);
      await tx.delete(key);
    });
    return json(200);
  }
  if (!await storage.get(key)) return json(404);
  if (action === 'invite' && request.method === 'POST') {
    const {hash} = await readJson();
    if (!isToken(hash)) return json(400);
    const until = Date.now() + ticketLifetime;
    await storage.put(ticketKey, {hash,until});
    return json(200, {until});
  }
  return json(405);
}
