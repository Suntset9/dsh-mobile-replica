import { b64 } from '../public/protocol.js';
import { digestToken, directoryOrigin, tokenPattern } from '../public/computer-routes.js';
import { adminRegistryList, registryAction } from './computer-registry.js';
import { issueChat } from './admin-chat.js';

const base = '/directory/v1/admin';
const callback = directoryOrigin + base + '/github/callback';
const flowCookie = '__Host-dsh-github-flow', sessionCookie = '__Host-dsh-admin';
const sessionSeconds = 7 * 86400;
const token = () => b64(crypto.getRandomValues(new Uint8Array(32)));
const sha = async value => b64(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
const json = (status, data = {}) => Response.json(data, {status, headers:{'Cache-Control':'no-store'}});
const cookie = (name, value, seconds) => name + '=' + value + '; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=' + seconds;
function getCookie(request, name) {
  const matches = (request.headers.get('Cookie') || '').split(/;\s*/).filter(part => part.startsWith(name + '='));
  if (matches.length !== 1) return;
  const value = matches[0].slice(name.length + 1);
  return tokenPattern.test(value) ? value : undefined;
}
function redirect(location, cookies = []) {
  const headers = new Headers({Location:location, 'Cache-Control':'no-store', 'Referrer-Policy':'no-referrer'});
  for (const value of cookies) headers.append('Set-Cookie', value);
  return new Response(null, {status:303, headers});
}
function endFlow(reason, session) {
  const cookies = [cookie(flowCookie, '', 0)];
  if (session) cookies.push(cookie(sessionCookie, session, sessionSeconds));
  return redirect(directoryOrigin + '/admin' + (reason ? '#signin=' + reason : ''), cookies);
}
async function begin(env) {
  if (!env.ADMIN_GITHUB_CLIENT_ID || !env.ADMIN_GITHUB_SECRET || !env.ADMIN_GITHUB_USER_ID)
    return endFlow('setup');
  const verifier = token();
  const url = new URL('https://github.com/login/oauth/authorize');
  url.search = new URLSearchParams({
    client_id:env.ADMIN_GITHUB_CLIENT_ID, redirect_uri:callback, allow_signup:'false',
    state:await sha('dsh-admin-state/' + verifier), code_challenge:await sha(verifier), code_challenge_method:'S256',
  });
  return redirect(url.href, [cookie(flowCookie, verifier, 600)]);
}
async function newSession(storage, user) {
  const secret = token(), key = 'admin-session:' + await digestToken(secret), now = Date.now();
  await storage.transaction(async tx => {
    const sessions = [...await tx.list({prefix:'admin-session:'})];
    const live = sessions.filter(([,s]) => s.until > now).sort((a,b) => b[1].until - a[1].until);
    const keep = new Set(live.slice(0, 63).map(([key]) => key));
    for (const [old] of sessions) if (!keep.has(old)) await tx.delete(old);
    await tx.put(key, {id:String(user.id), login:user.login, until:now + sessionSeconds * 1000});
  });
  return secret;
}
async function finish(request, storage, env, githubFetch) {
  const query = new URL(request.url).searchParams, verifier = getCookie(request, flowCookie);
  if (!verifier || await sha('dsh-admin-state/' + verifier) !== query.get('state')) return endFlow('expired');
  if (query.has('error')) return endFlow('cancelled');
  const code = query.get('code');
  if (!code || code.length > 256) return endFlow('expired');
  let step = 'exchange';
  try {
    // workerd accepts manual redirect handling. Check the status before reading
    // the body so the GitHub credentials are never forwarded to another URL.
    const access = await githubFetch('https://github.com/login/oauth/access_token', {
      method:'POST', redirect:'manual', signal:AbortSignal.timeout(10000),
      headers:{Accept:'application/json', 'Content-Type':'application/x-www-form-urlencoded', 'User-Agent':'sunsetfield-computer-console'},
      body:new URLSearchParams({client_id:env.ADMIN_GITHUB_CLIENT_ID, client_secret:env.ADMIN_GITHUB_SECRET,
        code, redirect_uri:callback, code_verifier:verifier}),
    });
    if (!access.ok) return endFlow(step);
    const {access_token:accessToken} = await access.json();
    if (!accessToken) return endFlow('expired');
    step = 'profile';
    const me = await githubFetch('https://api.github.com/user', {redirect:'manual', signal:AbortSignal.timeout(10000),
      headers:{Authorization:'Bearer ' + accessToken, Accept:'application/vnd.github+json', 'User-Agent':'sunsetfield-computer-console'}});
    if (!me.ok) return endFlow(step);
    const user = await me.json();
    if (!Number.isSafeInteger(user.id) || String(user.id) !== String(env.ADMIN_GITHUB_USER_ID) || !user.login) return endFlow('denied');
    step = 'session';
    return endFlow('', await newSession(storage, user));
  } catch { return endFlow(step); }
}

export async function githubAdmin({request, env, storage, readJson, githubFetch = fetch}) {
  const url = new URL(request.url), path = url.pathname.slice(base.length);
  if (url.origin !== directoryOrigin) return json(403);
  if (path === '/github/start' && request.method === 'GET') return begin(env);
  if (path === '/github/callback' && request.method === 'GET') return finish(request, storage, env, githubFetch);
  if (request.headers.has('Origin') && request.headers.get('Origin') !== directoryOrigin) return json(403);
  const secret = getCookie(request, sessionCookie);
  const key = secret && 'admin-session:' + await digestToken(secret);
  const session = key && await storage.get(key);
  if (!session || session.id !== String(env.ADMIN_GITHUB_USER_ID) || session.until <= Date.now()) return json(401);
  if (!path && request.method === 'GET')
    return json(200, {login:session.login, userId:session.id, now:Date.now(), services:await adminRegistryList(storage, env.OWNER_SLOT)});
  // Require both a browser origin and JSON for every cookie-authenticated mutation.
  if (request.method !== 'POST') return json(405);
  if (request.headers.get('Origin') !== directoryOrigin || !/^application\/json\b/i.test(request.headers.get('Content-Type') || '')) return json(403);
  if (path === '/logout') {
    await storage.delete(key);
    const result = json(200);
    result.headers.set('Set-Cookie', cookie(sessionCookie, '', 0));
    return result;
  }
  const match = /^\/([\w-]{43})\/(approve|disable|restore|remove|rename|identify|chat)$/.exec(path);
  if (!match) return json(404);
  let input;
  try { input = await readJson(); } catch { return json(400); }
  if (match[2] === 'chat') return issueChat(storage, env, key, match[1], input);
  return json(await registryAction(storage, env.OWNER_SLOT, match[1], match[2], input));
}
