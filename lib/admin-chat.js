import { randomBytes } from 'node:crypto';
import { directoryPath, tokenPattern } from '../public/computer-routes.js';
import { chatOrigin, chatOwner } from '../public/admin-chat-policy.js';
import { HttpError } from './store.js';

export function localAdminChat({store, slot, writer, directory, changed, signal}) {
  function consent() {
    const saved = store.setting?.('githubAdminChat');
    return saved?.owner === chatOwner.id && tokenPattern.test(saved.generation || '') ? saved : null;
  }
  function status() { return {login:chatOwner.login, enabled:!!consent()}; }
  return {
    status,
    set(enabled) {
      if (typeof enabled !== 'boolean') throw new HttpError(400, '请选择开启或关闭后台聊天');
      if (!!consent() !== enabled) store.setting('githubAdminChat', enabled
        ? {owner:chatOwner.id, generation:randomBytes(32).toString('base64url')} : null);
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
      const {validForMs} = await response.json();
      const deadline = started + Math.min(validForMs, 30_000);
      const active = () => Number.isSafeInteger(validForMs) && performance.now() < deadline &&
        !signal.aborted && consent()?.generation === current.generation;
      if (!active()) throw new HttpError(403, '后台聊天授权已失效');
      return active;
    },
  };
}
