import { b64, unb64, seal, openBox } from './protocol.js';
import { digestToken, directoryOrigin, directoryPath, tokenPattern, validAdmission, validReader } from './computer-routes.js';
import { hostOf, listComputers } from './paired-computers.js';

export const managerPath = '/m/computers.html';
const endpoint = directoryOrigin + directoryPath + 'fleets/';
const ownerKey = 'computer-fleet:owner', viewerKey = 'computer-fleet:viewer';
const randomToken = () => b64(crypto.getRandomValues(new Uint8Array(32)));
const token = value => typeof value === 'string' && tokenPattern.test(value);
const context = (id, stamp) => new TextEncoder().encode(JSON.stringify(['dsh-fleet/1', id, stamp]));
const aes = key => crypto.subtle.importKey('raw', unb64(key), 'AES-GCM', false, ['encrypt','decrypt']);

// Only this allowlist leaves the phone, including when a legacy pairing has extra fields.
export function fleetMembers(devices) {
  return devices.map(device => ({
    host:hostOf(device), label:String(device.label || '').slice(0,80),
    engine:device.engine === 'codex' ? 'codex' : 'dsh',
    slot:validReader(device.discovery) ? device.discovery.id : '',
  })).sort((a,b) => a.host.localeCompare(b.host));
}

function setting(db, key, change) {
  return new Promise((resolve,reject) => {
    const tx = db.transaction('device', change ? 'readwrite' : 'readonly');
    const store = tx.objectStore('device'), get = store.get(key);
    let value;
    get.onsuccess = () => {
      value = get.result;
      if (change) {
        value = change(value);
        if (value === undefined) store.delete(key); else store.put(value,key);
      }
    };
    tx.oncomplete = () => resolve(value);
    tx.onabort = tx.onerror = () => reject(tx.error || new Error('无法读取此浏览器保存的电脑清单'));
  });
}
export const fleetOwner = db => setting(db,ownerKey);
export const fleetViewer = db => setting(db,viewerKey);
export const forgetViewer = (db, viewer) => setting(db,viewerKey,old =>
  old?.id === viewer.id && old.reader === viewer.reader ? undefined : old);
export const rememberViewerList = (db, viewer, members) => setting(db,viewerKey,old =>
  old?.id === viewer.id && old.reader === viewer.reader ? {...old,members} : old);

async function request(id, secret, action = '', {method='GET', data, headers, signal} = {}) {
  const response = await fetch(endpoint + id + action, {
    method, credentials:'omit', redirect:'error', cache:'no-store',
    headers:{Authorization:'Bearer ' + secret, ...(data ? {'Content-Type':'application/json'} : {}), ...headers},
    body:data && JSON.stringify(data), signal:signal || AbortSignal.timeout(8000),
  });
  if (!response.ok) {
    const messages = {403:'查看或管理授权无效', 404:'还没有已同步的清单', 410:'链接已使用或过期，请在原手机生成新链接',
      429:'已达查看浏览器数量上限，请先收回旧授权'};
    throw Object.assign(new Error(messages[response.status] || '同步电脑清单失败，请重试'), {status:response.status});
  }
  return response.json();
}

export async function syncOwnedFleet(db, create = false) {
  async function sync() {
    let owner = await fleetOwner(db);
    if (!owner) {
      if (!create) return;
      const writer = randomToken(), candidate = {id:await digestToken(writer),writer,key:randomToken()};
      owner = await setting(db,ownerKey,current => current || candidate);
    }
    const stamp = Math.max(Date.now(), (owner.stamp || 0) + 1);
    const members = fleetMembers(await listComputers(db));
    const listing = JSON.stringify(members);
    if (listing === owner.listing) return owner;
    let headers;
    if (!owner.stamp) {
      const grant = await setting(db,'directory-admission');
      if (!validAdmission(grant)) throw new Error('请先连接一台已登记公网线路、具备日常会话或完整管理权限的电脑，再授权其他浏览器。');
      headers = {'X-Directory-Parent':grant.parent, 'X-Directory-Grant':grant.token};
    }
    const box = await seal(await aes(owner.key),context(owner.id,stamp),members);
    await request(owner.id,owner.writer,'',{method:'PUT',headers,data:{stamp,box,slots:members.map(m=>m.slot).filter(Boolean)}});
    return setting(db,ownerKey,old => old?.id === owner.id && (old.stamp || 0) < stamp ? {...old,stamp,listing} : old);
  }
  return navigator.locks ? navigator.locks.request('dsh-sync-computer-fleet',sync) : sync();
}

export async function inviteViewer(db) {
  const owner = await syncOwnedFleet(db,true), ticket = randomToken();
  const {until} = await request(owner.id,owner.writer,'/invite',{method:'POST',data:{hash:await digestToken(ticket)}});
  return {url:directoryOrigin + managerPath + '#view=' + [owner.id,ticket,owner.key].join('.'),until};
}
export async function revokeViewers(db, owner) {
  async function revoke() {
    await request(owner.id,owner.writer,'/readers',{method:'DELETE'});
    return setting(db,ownerKey,old=>old?.id === owner.id ? undefined : old);
  }
  return navigator.locks ? navigator.locks.request('dsh-sync-computer-fleet',revoke) : revoke();
}

const pendingKey = 'computer-fleet:claim';
export function takeInvitation() {
  const link = new URL(location.href);
  const invite = new URLSearchParams(link.hash.slice(1)).get('view');
  if (invite !== null) {
    link.hash = '';
    history.replaceState(history.state,'',link);
    const parts = invite.split('.');
    if (parts.length !== 3 || !parts.every(token)) throw new Error('查看链接不完整，请重新复制整条链接。');
    const [id,ticket,key] = parts;
    const old = JSON.parse(sessionStorage.getItem(pendingKey) || 'null');
    if (old?.ticket !== ticket) sessionStorage.setItem(pendingKey,JSON.stringify({id,ticket,key,reader:randomToken()}));
  }
  return JSON.parse(sessionStorage.getItem(pendingKey) || 'null');
}
export async function claimViewer(db, claim) {
  try {
    await request(claim.id,claim.ticket,'/claim',{method:'POST',data:{reader:await digestToken(claim.reader)}});
  } catch (error) {
    if ([400,403,410,429].includes(error.status)) sessionStorage.removeItem(pendingKey);
    throw error;
  }
  const viewer = {id:claim.id,reader:claim.reader,key:claim.key};
  await setting(db,viewerKey,() => viewer);
  sessionStorage.removeItem(pendingKey);
  return viewer;
}
export async function readFleet(identity, signal) {
  const result = await request(identity.id,identity.writer || identity.reader,'',{signal});
  const members = await openBox(await aes(identity.key),context(identity.id,result.stamp),result.box);
  if (!Array.isArray(members) || !members.every(m => token(m.host) && typeof m.label === 'string' &&
      ['codex','dsh'].includes(m.engine) && (m.slot === '' || token(m.slot)))) throw new Error('共享清单格式无效');
  return {members,presence:result.presence,now:result.now};
}
