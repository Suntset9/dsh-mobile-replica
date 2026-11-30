import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { b64, fingerprint, newIdentity, publicText, trafficKeys } from '../public/protocol.js';

function read(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}
function save(path, data, exclusive = false) {
  const tmp = path + '.' + randomUUID() + '.tmp';
  writeFileSync(tmp, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
  try {
    if (exclusive) linkSync(tmp, path);
    else renameSync(tmp, path);
  } finally { if (existsSync(tmp)) unlinkSync(tmp); }
}
export { read as readStoredJson, save as saveStoredJson };
export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const reject = () => new HttpError(401, '配对码无效、已使用或已过期');
const digest = value => createHash('sha256').update(value).digest('hex');

export async function createStore(root, { workspace = join(root, 'workspace') } = {}) {
  for (const dir of ['devices', 'invites', 'chats', 'sends']) mkdirSync(join(root, dir), { recursive: true, mode: 0o700 });
  mkdirSync(workspace, { recursive: true, mode: 0o700 });
  const path = join(root, 'identity.json');
  if (!existsSync(path)) {
    const keys = await newIdentity(true);
    const identity = { privateKey: await crypto.subtle.exportKey('jwk', keys.privateKey),
      publicKey: await publicText(keys.publicKey) };
    try { save(path, identity, true); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  const identity = read(path);
  const privateKey = await crypto.subtle.importKey('jwk', identity.privateKey,
    { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const hostId = await fingerprint(identity.publicKey);
  const devicePath = id => {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new HttpError(401, '设备身份无效');
    return join(root, 'devices', id + '.json');
  };
  const chatPath = id => {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(id)) throw new HttpError(404, '对话不存在');
    return join(root, 'chats', id + '.json');
  };
  function rows(dir) {
    return readdirSync(join(root, dir)).filter(f => f.endsWith('.json'))
      .map(f => read(join(root, dir, f))).filter(Boolean);
  }
  return {
    publicKey: identity.publicKey,
    hostId, workspace,
    keys: deviceRaw => trafficKeys(privateKey, deviceRaw, identity.publicKey, deviceRaw),
    device: id => read(devicePath(id)),
    setTier(id, tier) {
      const path = devicePath(id), record = read(path);
      if (!record) throw new HttpError(404, '设备不存在');
      if (!['readonly','approve','standard','full'].includes(tier)) throw new HttpError(400, '未知设备权限');
      save(path, { ...record, tier });
      return { tier };
    },
    channelKey(id, ref) {
      const dst=join(root,'channel-refs.json'), refs=read(dst) || {};
      if (ref===undefined) return refs[id];
      if (ref===null) delete refs[id]; else refs[id]=ref;
      save(dst,refs);
    },
    lastTurn(id, event) {
      const path=join(root,'turn-'+digest(id)+'.json');
      if (!event) return read(path);
      save(path,event);
    },
    setting(key, value) {
      const file=join(root,'preferences.json'), next=read(file) || {};
      if (value===undefined) return next[key];
      next[key]=value; save(file,next); return value;
    },
    assertWritable(workspace) {
      const prefs=read(join(root,'preferences.json')) || {};
      for (const [key,paused] of Object.entries(prefs)) {
        if (!paused || !key.startsWith('pause:')) continue;
        const child=relative(key.slice(6),workspace);
        if (child!=='..' && !child.startsWith('..'+sep) && !isAbsolute(child)) throw new HttpError(423,'这个工作区的手机写入已暂停');
      }
    },
    taskMarks() { return read(join(root,'task-marks.json')) || {}; },
    taskMark(id, patch) {
      const marks=this.taskMarks();
      if (patch) marks[id]={ ...marks[id], ...patch }; else delete marks[id];
      save(join(root,'task-marks.json'),marks);
    },
    readWatermarks() { return read(join(root, 'reads.json')) || {}; },
    noteRead(marks) {
      const current = this.readWatermarks();
      let changed = false;
      for (const [id, at] of Object.entries(marks)) {
        if (!/^[a-zA-Z0-9_-]{1,100}$/.test(id) || !Number.isSafeInteger(at) || at <= 0 || at > Date.now() + 5000 || ['__proto__','constructor','prototype'].includes(id)) continue;
        if (at > (current[id] || 0)) { current[id] = at; changed = true; }
      }
      if (changed) save(join(root, 'reads.json'), current);
      return current;
    },
    devices: () => rows('devices'),
    revoke(id) { const path = devicePath(id); if (existsSync(path)) unlinkSync(path); },
    invite(lifetime = 5 * 60_000) {
      const secret = b64(randomBytes(32));
      const dir = join(root, 'invites');
      for (const file of readdirSync(dir).filter(f => f.endsWith('.json'))) {
        const full = join(dir, file);
        if (read(full)?.until < Date.now()) { try { unlinkSync(full); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
      }
      save(join(dir, digest(secret) + '.json'), { until: Date.now() + lifetime, tier: 'full' }, true);
      return hostId + '.' + secret;
    },
    enroll(secret, publicKey, name) {
      if (typeof secret !== 'string' || !/^[\w-]{43}$/.test(secret)) throw reject();
      const ticket = join(root, 'invites', digest(secret) + '.json');
      const invitation = read(ticket);
      if (!invitation || invitation.until < Date.now()) throw reject();
      try { unlinkSync(ticket); } catch (e) { if (e.code === 'ENOENT') throw reject(); throw e; }
      const id = digest(publicKey);
      // Tickets issued before tiers were recorded granted standard access.
      const tier = invitation.tier === 'full' ? 'full' : 'standard';
      try {
        save(devicePath(id), { id, publicKey, name: String(name || 'iPhone').slice(0, 48), paired: Date.now(), tier }, true);
      } catch (error) {
        // A known key keeps its existing grant, including any restriction set by the owner.
        if (error.code !== 'EEXIST') throw error;
      }
      return id;
    },
    sendReceipt(session, id) { return read(join(root, 'sends', digest(session + ':' + id) + '.json')); },
    confirmSend(session, id, result) {
      const path = join(root, 'sends', digest(session + ':' + id) + '.json');
      const receipt = read(path);
      if (receipt && !receipt.accepted) save(path, { ...receipt, accepted: true, ...(result ? { result } : {}) });
    },
    reserveSend(session, id, text, delivery) {
      const path = join(root, 'sends', digest(session + ':' + id) + '.json');
      const receipt = { bodyHash: digest(text), deliveryHash: digest(JSON.stringify(delivery || {})), accepted: false };
      try { save(path, receipt, true); }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const existing = read(path);
        if (existing.bodyHash !== receipt.bodyHash || (existing.deliveryHash && existing.deliveryHash !== receipt.deliveryHash)) throw new HttpError(409, '同一发送编号对应了不同的消息');
        return { existing: true, accepted: existing.accepted, result: existing.result };
      }
      return { existing: false, confirm() { save(path, { ...receipt, accepted: true }); } };
    },
    // 桌面宿主里的会话网关从没见过（用户在 Mac 上直接开的），所以「先有一条元数据」
    // 不能当成前置条件：读历史、发消息都允许按需补一条。
    ensure(id) { const chat = read(chatPath(id)); return chat || this.addChat(id); },
    /** 置顶/归档这类纯本地标记：宿主没有对应元数据，手机列表要自己记着。 */
    mark(id, patch) {
      const chat = this.ensure(id);
      const next = { ...chat, ...patch, markedAt: Date.now() };
      save(chatPath(id), next);
      return next;
    },
    chats: () => rows('chats').sort((a,b) => b.created - a.created),
    chat(id) { const chat = read(chatPath(id)); if (!chat) throw new HttpError(404, '对话不存在'); return chat; },
    addChat(id) { const chat = { id, title: '新对话', created: Date.now() }; save(chatPath(id), chat); return chat; },
    // 自动标题只在仍是默认标题时生效，避免首条消息覆盖用户手动改的名字。
    title(id, text) {
      const chat = this.chat(id);
      if (chat.title === '新对话') save(chatPath(id), { ...chat, title: Array.from(text).slice(0, 28).join('') });
    },
    // 显式改名永远写盘（P1 的 session/rename 用它，不受自动标题规则影响）。
    rename(id, text) {
      const chat = this.chat(id);
      save(chatPath(id), { ...chat, named: true, title: Array.from(text).slice(0, 200).join('') });
    },
  };
}
