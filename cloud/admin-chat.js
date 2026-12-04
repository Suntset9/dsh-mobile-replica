import { b64 } from '../public/protocol.js';
import { digestToken, tokenPattern } from '../public/computer-routes.js';
import { adminScope, chatOrigin, chatOwner, chatPublicKey } from '../public/admin-chat-policy.js';

const grantMs = 5 * 60_000;
const json = (status, data = {}) => Response.json(data, {status, headers:{'Cache-Control':'no-store'}});

export const defaultWorkspace = env => String(env.DEFAULT_WORKSPACE_OWNER) === chatOwner.id &&
  String(env.ADMIN_GITHUB_USER_ID) === chatOwner.id;

export function chatPublication(value, host) {
  if (value?.owner !== chatOwner.id || !tokenPattern.test(value.generation || '') ||
      !tokenPattern.test(host || '') || !chatOrigin(value.origin)) return undefined;
  return {owner:chatOwner.id, generation:value.generation, origin:value.origin, host, scope:adminScope(value.scope),
    ...(value.automatic === true ? {automatic:true} : {})};
}

async function chatAvailability(tx, env, id, host) {
  if (String(env.ADMIN_GITHUB_USER_ID) !== chatOwner.id || await tx.get('blocked:' + id) ||
      (id !== env.OWNER_SLOT && !await tx.get('allow:' + id))) return {};
  const route = await tx.get('route:' + id);
  if (route?.meta?.fingerprint !== host) return {};
  const chat = route.adminChat;
  if (chat && (chat.owner !== chatOwner.id || chat.host !== host || (chat.automatic && !defaultWorkspace(env)))) return {};
  if (!chat || route.stoppedAt || !(route.stamp > Date.now() - 120_000)) return {waiting:true};
  return {route:chat};
}

// A grant is usable only with its browser's ECDH key. Store its digest inside
// the OAuth session so deleting the session also revokes all of its grants.
export async function issueChat(storage, env, sessionKey, id, input) {
  if (!tokenPattern.test(input?.host || '') || !chatPublicKey(input.publicKey)) return json(400);
  const bytes = b64(crypto.getRandomValues(new Uint8Array(32)));
  const hash = await digestToken(bytes);
  return storage.transaction(async tx => {
    const now = Date.now(), session = await tx.get(sessionKey);
    if (session?.id !== chatOwner.id || !(session.until > now)) return json(401);
    const {route, waiting} = await chatAvailability(tx, env, id, input.host);
    if (!route) return json(403, waiting
      ? {code:'gateway_unavailable', error:'请确认这项服务的公网隧道已连接，并已开启「允许后台聊天」。'}
      : {error:'当前登记无法授权，请返回电脑管理重新选择。'});
    const until = Math.min(session.until, now + grantMs);
    const grants = (session.chatGrants || []).filter(g => g.until > now).slice(-63);
    const scope = adminScope(route.scope);
    grants.push({hash, id, host:input.host, publicKey:input.publicKey, generation:route.generation, scope, until});
    await tx.put(sessionKey, {...session, chatGrants:grants});
    return json(200, {host:input.host, origin:route.origin, until, validForMs:until - now, scope,
      grant:sessionKey.slice('admin-session:'.length) + '.' + bytes});
  });
}

export async function verifyChat(storage, env, id, input) {
  const [sessionId, token, ...rest] = typeof input?.grant === 'string' ? input.grant.split('.') : [];
  if (rest.length || !tokenPattern.test(sessionId || '') || !tokenPattern.test(token || '') ||
      !chatPublicKey(input.publicKey) || !tokenPattern.test(input.host || '') ||
      !tokenPattern.test(input.generation || '')) return json(401);
  const hash = await digestToken(token);
  return storage.transaction(async tx => {
    const {route} = await chatAvailability(tx, env, id, input.host);
    if (!route || route.generation !== input.generation) return json(403);
    const session = await tx.get('admin-session:' + sessionId), now = Date.now();
    if (session?.id !== chatOwner.id || !(session.until > now)) return json(401);
    const grant = session.chatGrants?.find(g => g.hash === hash && g.id === id && g.host === input.host &&
      g.generation === route.generation && adminScope(g.scope) === adminScope(route.scope) && g.publicKey === input.publicKey && g.until > now);
    // Streams reconnect with fresh authorization. Ordinary operations verify every time.
    return grant ? json(200, {scope:adminScope(grant.scope), validForMs:Math.min(grant.until - now, session.until - now, 30_000)}) : json(401);
  });
}
