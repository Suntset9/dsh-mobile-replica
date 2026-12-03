import { createHmac, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { readStoredJson, saveStoredJson } from './store.js';
import { routeList } from './routes.js';
import {
  directoryOrigin,
  directoryPath,
  directoryLanName,
  digestToken, tokenPattern,
  encodeRecord,
  quickSlug,
} from '../public/computer-routes.js';
import { openTunnelOrigin } from './tunnel-origin.js';
import { superviseQuickTunnel } from './quick-tunnel.js';
import { localAdminChat } from './admin-chat.js';
import { chatOwner } from '../public/admin-chat-policy.js';

export function computerKeys(state) {
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const file = join(state, 'computer-discovery.json');
  let keys = readStoredJson(file);
  if (!keys) {
    const token = () => randomBytes(32).toString('base64url');
    try {
      saveStoredJson(file, { writer: token(), key: token() }, true);
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    keys = readStoredJson(file);
  }
  return keys;
}

export function directoryLanDns({id, writer, publishTo = directoryOrigin, available, signal}) {
  return {
    name: directoryLanName(id),
    available,
    async update(data) {
      const timeout = AbortSignal.timeout(20000);
      const response = await fetch(publishTo + directoryPath + id + '/lan-dns', {
        method:'POST', redirect:'error', headers:{Authorization:'Bearer ' + writer,'Content-Type':'application/json'},
        body:JSON.stringify(data), signal:signal ? AbortSignal.any([signal,timeout]) : timeout,
      });
      await response.body?.cancel();
      if (!response.ok) throw new Error('线路目录 HTTP ' + response.status);
    },
  };
}

export async function computerDiscovery({
  root,
  state,
  store,
  publishTo = directoryOrigin,
  quick = superviseQuickTunnel,
  automaticLanTls = false,
  engine = 'dsh',
  version,
  label: computerName = hostname().replace(/\.local$/i, ''),
}) {
  const keys = computerKeys(state);
  const reader = { id: await digestToken(keys.writer), key: keys.key };
  const delegate = createHmac('sha256', Buffer.from(keys.writer, 'base64url'))
    .update('dsh-enroll/1')
    .digest('base64url');
  const delegateHash = await digestToken(delegate);
  const label = computerName.slice(0, 80);
  const machine = {name:hostname().replace(/\.local$/i, ''), engine, platform:process.platform, version, fingerprint:store.hostId};
  const life = new AbortController();
  let quickAddress = '',
    status = '正在启动',
    origin,
    stopTunnel,
    timer,
    scheduled,
    task,
    dirty = false,
    lastStamp = 0,
    publishedStamp = 0,
    registered = false;
  const fixed = () => routeList(root);
  const primary = () => fixed().find((e) => e.origin === directoryOrigin)?.origin || quickAddress;
  const adminChat = localAdminChat({store, slot:reader.id, writer:keys.writer, directory:publishTo, changed:schedule, signal:life.signal});
  const items = () => [
    ...fixed(),
    ...(quickAddress ? [{ name: '公网 · 自动隧道', origin: quickAddress }] : []),
  ];
  async function update() {
    dirty = true;
    if (task) return task;
    task = (async () => {
      while (dirty && !life.signal.aborted) {
        dirty = false;
        const stamp = Math.max(Date.now(), lastStamp + 1);
        lastStamp = stamp;
        const record = await encodeRecord(reader, store.hostId, items(), stamp);
        try {
          const response = await fetch(publishTo + directoryPath + reader.id, {
            method: 'PUT',
            headers: { Authorization: 'Bearer ' + keys.writer, 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...record, delegateHash, machine, adminChat:adminChat.publication(primary()) }),
            redirect: 'error',
            signal: AbortSignal.any([life.signal, AbortSignal.timeout(8000)]),
          });
          if (response.status === 200) {
            registered = true;
            publishedStamp = stamp;
            const policy = await response.json().catch(() => null);
            adminChat.applyDirectoryDefault(policy?.workspaceOwner === chatOwner.id && policy.host === store.hostId);
          } else {
            await response.body?.cancel();
            if (response.status !== 403) throw new Error('HTTP ' + response.status);
            registered = false;
            adminChat.applyDirectoryDefault(false);
          }
        } catch {
          /* The next heartbeat republishes the current address. */
        }
      }
    })().finally(() => {
      task = undefined;
    });
    return task;
  }
  function schedule() {
    clearTimeout(scheduled);
    scheduled = setTimeout(() => void update(), 0);
    scheduled.unref?.();
  }
  function admission(tier) {
    if (registered && ['full', 'standard'].includes(tier)) return { parent: reader.id, token: delegate };
  }
  return {
    adminChat,
    async admitCompanion(id) {
      const grant = admission('full');
      if (!grant || life.signal.aborted || !tokenPattern.test(id || '')) return false;
      const response = await fetch(publishTo+directoryPath+id+'/allow', {
        method:'POST',credentials:'omit',redirect:'error',
        headers:{Authorization:'Bearer '+grant.token,'X-Directory-Parent':grant.parent},
        signal:AbortSignal.any([life.signal,AbortSignal.timeout(8000)]),
      });
      await response.body?.cancel(); return response.ok;
    },
    lanDns: directoryLanDns({id:reader.id, writer:keys.writer, publishTo,
      available:() => registered && !life.signal.aborted, signal:life.signal}),
    async start(handle) {
      schedule();
      timer = setInterval(() => void update(), 60000);
      timer.unref?.();
      if (primary()) status = '已配置固定公网线路';
      else {
        origin = await openTunnelOrigin(
          handle,
          fixed().map((e) => e.origin)
        );
        if (life.signal.aborted) {
          origin.close();
          return;
        }
        stopTunnel = quick(
          root,
          origin.port,
          (address) => {
            if (address && !quickSlug(address)) return;
            quickAddress = address;
            schedule();
          },
          (value) => {
            status = value;
          }
        );
      }
      schedule();
    },
    setVersion(value) { machine.version = value; schedule(); },
    routesChanged: schedule,
    address: primary,
    status: () => ({ label, status, origin: primary(), platform: process.platform, automaticLanTls, enrolled:registered }),
    descriptor: (tier) => ({
      items: items(),
      discovery: reader,
      label,
      enrolled: registered,
      admission: admission(tier),
    }),
    publish: () => (Date.now() - lastStamp < 2000 && registered ? Promise.resolve() : update()),
    async close() {
      if (life.signal.aborted) return;
      life.abort();
      stopTunnel?.();
      clearInterval(timer);
      clearTimeout(scheduled);
      origin?.close();
      await task?.catch(() => {});
      if (registered && publishedStamp) {
        try {
          const response = await fetch(publishTo + directoryPath + reader.id + '/stopped', {
            method:'POST', redirect:'error', headers:{Authorization:'Bearer ' + keys.writer,'Content-Type':'application/json'},
            body:JSON.stringify({stamp:publishedStamp}), signal:AbortSignal.timeout(1500),
          });
          await response.body?.cancel();
        } catch { /* A lost shutdown report falls back to heartbeat expiry. */ }
      }
    },
  };
}
