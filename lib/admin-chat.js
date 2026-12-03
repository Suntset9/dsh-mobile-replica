import { randomBytes } from 'node:crypto';
import { directoryPath, tokenPattern } from '../public/computer-routes.js';
import { adminScope, chatOrigin, chatOwner } from '../public/admin-chat-policy.js';
import { HttpError } from './store.js';

export function localAdminChat({store, slot, writer, directory, changed, signal}) {
  let directoryDefault;
  function preference() {
    const saved = store.setting?.('githubAdminChat');
    return saved?.owner === chatOwner.id && tokenPattern.test(saved.generation || '') ? saved : null;
  }
  function consent() {
    const saved = preference();
    return saved?.automatic && !directoryDefault ? null : saved;
  }
  const grant = scope => ({owner:chatOwner.id, scope, generation:randomBytes(32).toString('base64url')});
  function status() {
    // Show the saved choice while the first heartbeat is in flight. Traffic still needs a confirmed policy.
    const current = directoryDefault === undefined ? preference() : consent();
    return {login:chatOwner.login, enabled:!!current, scope:current ? adminScope(current.scope) : null,
      ...(directoryDefault ? {defaultWorkspace:true} : {})};
  }
  return {
    status,
    applyDirectoryDefault(confirmed) {
      const previous = directoryDefault;
      directoryDefault = confirmed === true;
      const saved = preference();
      // Null records a deliberate local opt-out. Prior personal releases initially granted chat only.
      if (directoryDefault && (store.setting('githubAdminChat') === undefined ||
          (saved && !saved.manual && !saved.automatic && (saved.scope === undefined || saved.scope === 'chat')))) {
        store.setting('githubAdminChat', {...grant('workspace'), automatic:true});
        changed();
      } else if (previous !== directoryDefault && saved?.automatic) {
        if (!directoryDefault) store.setting('githubAdminChat', {...grant('workspace'), automatic:true});
        changed();
      }
    },
    set(enabled, scope) {
      if (typeof enabled !== 'boolean') throw new HttpError(400, '请选择开启或关闭后台聊天');
      if (scope !== undefined && !['chat','workspace'].includes(scope)) throw new HttpError(400, '请选择有效的后台权限');
      const current = consent(), next = adminScope(scope ?? current?.scope);
      if (!enabled) store.setting('githubAdminChat', null);
      else if (!current || adminScope(current.scope) !== next || !current.manual)
        store.setting('githubAdminChat', {...grant(next), manual:true});
      changed();
      return status();
    },
    publication(origin) {
      const current = consent();
      if (current && chatOrigin(origin)) return {...current, origin};
    },
    async authorize(publicKey, grant) {
      const current = consent();
      if (!current) throw new HttpError(403, '这台电脑已关闭后台聊天');
      if (typeof grant !== 'string' || !/^[\w-]{43}\.[\w-]{43}$/.test(grant)) throw new HttpError(401, '请重新从管理后台打开会话');
      const started = performance.now();
      let response;
      try {
        response = await fetch(directory + directoryPath + slot + '/verify-chat', {
          method:'POST', redirect:'error', headers:{Authorization:'Bearer ' + writer, 'Content-Type':'application/json'},
          body:JSON.stringify({host:store.hostId, publicKey, generation:current.generation, grant}),
          signal:AbortSignal.any([signal, AbortSignal.timeout(6000)]),
        });
      } catch { throw new HttpError(503, '暂时无法核对后台登录状态，请重试'); }
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 401) throw new HttpError(401, '后台登录或聊天授权已过期');
        if (response.status === 403) throw new HttpError(403, '后台聊天授权已关闭');
        throw new HttpError(503, '暂时无法核对后台登录状态，请重试');
      }
      const {validForMs, scope} = await response.json();
      const deadline = started + Math.min(validForMs, 30_000);
      const active = () => Number.isSafeInteger(validForMs) && performance.now() < deadline &&
        !signal.aborted && consent()?.generation === current.generation;
      if (!active()) throw new HttpError(403, '后台聊天授权已失效');
      active.scope = current.scope === 'workspace' ? adminScope(scope) : 'chat';
      return active;
    },
  };
}
