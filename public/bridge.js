// 扩展桥（宿主侧 / 父页面侧）。
//
// 传输层是 window.postMessage：扩展页在 iframe 里，父页面是配对过的 PWA，能力调用由
// 父页面用**已鉴权**的 MobileClient 兑现，扩展页永远拿不到设备私钥或会话密文。
//
// 协议刻意做得窄，且不依赖浏览器特有 API（没有 BroadcastChannel / SharedArrayBuffer），
// 以后要搬回原生 App 的 WebView，只需把 postMessage 换成 window.ReactNativeWebView。
//
//   host → page  {kind:'ready', context:{protocol, slug, version, capabilities, device}}
//   page → host  {kind:'request', id, cap, args}
//   host → page  {kind:'reply', id, ok, data?, error?{code,message}}
//   page → host  {kind:'close'}  |  {kind:'error', message}
export const bridgeProtocol = 'dsh-extension/1';

const freeCaps = new Set(['content.read', 'card.write', 'file.pick', 'file.save', 'storage']);

const fail = (code, message) => Object.assign(new Error(message), { code });

/** 能力清单交集：页面申请的必须先是 manifest 声明过的，需要同意的还要在授权里。 */
export function allowedCaps(declared, granted) {
  const list = (declared || []).filter((c) => typeof c === 'string');
  return list.filter((c) => freeCaps.has(c) || (granted || []).includes(c));
}

export function createBridge({ slug, version = '0.0.0', declared = [], granted = [], device = null,
  session = null, client, storage, pickFile, saveFile, cards }) {
  const allowed = allowedCaps(declared, granted);
  const key = (name) => `replica-ext:${slug}:${name}`;

  async function capability(cap, args = {}) {
    if (typeof cap !== 'string') throw fail('bad-request', '缺少 cap');
    if (!allowed.includes(cap)) throw fail('capability-not-granted', `没有可用的能力：${cap}`);
    switch (cap) {
      case 'host.data': case 'host.action': case 'net.fetch':
        if (!client?.call) throw fail('host-unsupported','网关没有接入此能力');
        return client.call('ext/invoke',{slug,session,cap,args});
      case 'storage': {
        const op = args.op || 'get';
        if (op === 'get') return { value: storage.get(key(args.key)) ?? null };
        if (op === 'set') {
          if (typeof args.key !== 'string' || !args.key) throw fail('bad-request', 'storage.set 需要 key');
          storage.set(key(args.key), String(args.value ?? ''));
          return { saved: true };
        }
        if (op === 'remove') { storage.delete(key(args.key)); return { removed: true }; }
        if (op === 'keys') return { keys: [...storage.keys()].filter((k) => k.startsWith(`replica-ext:${slug}:`))
          .map((k) => k.slice(`replica-ext:${slug}:`.length)) };
        throw fail('bad-request', `未知的 storage 操作：${op}`);
      }
      case 'content.read': {
        if (!client) throw fail('host-unsupported', '宿主没有会话客户端');
        if (!session) throw fail('bad-request', '当前没有打开的会话');
        const limit = Math.min(Math.max(Number(args.limit) || 40, 1), 200);
        const page = await client.messages(session, { limit });
        return { session, messages: page.messages, hasMore: page.hasMore === true, busy: page.busy === true };
      }
      case 'card.write': {
        const title = typeof args.title === 'string' ? args.title.slice(0, 120) : '';
        const text = typeof args.text === 'string' ? args.text.slice(0, 4000) : '';
        if (!title && !text) throw fail('bad-request', '卡片不能既无标题也无正文');
        const card = { id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`, title, text, at: Date.now() };
        cards?.push?.(card);
        return card;
      }
      case 'file.pick': {
        if (!pickFile) throw fail('host-unsupported', '这个客户端不支持选文件');
        const picked = await pickFile(args.accept ? String(args.accept) : '');
        return picked || { canceled: true };
      }
      case 'file.save': {
        if (!saveFile) throw fail('host-unsupported', '这个客户端不支持保存文件');
        if (typeof args.name !== 'string' || typeof args.data !== 'string') {
          throw fail('bad-request', 'file.save 需要 { name, data(base64) }');
        }
        return saveFile({ name: args.name, data: args.data });
      }
      default:
        throw fail('capability-unknown', `未知能力：${cap}`);
    }
  }

  return {
    slug, allowed, protocol: bridgeProtocol,
    context: () => ({ protocol: bridgeProtocol, slug, version, capabilities: allowed, device }),
    async dispatch(message) {
      const msg = message && typeof message === 'object' ? message : {};
      const id = msg.id ?? null;
      if (msg.kind === 'request') {
        try {
          const data = await capability(msg.cap, msg.args || {});
          return { kind: 'reply', id, ok: true, data };
        } catch (error) {
          return { kind: 'reply', id, ok: false,
            error: { code: error.code || 'internal', message: error.message || '扩展调用失败' } };
        }
      }
      if (msg.kind === 'ready') return { kind: 'ready', context: this.context() };
      if (msg.kind === 'close') return { kind: 'closed' };
      if (msg.kind === 'error') return { kind: 'logged' };
      return { kind: 'reply', id, ok: false, error: { code: 'bad-request', message: `未知消息：${msg.kind}` } };
    },
  };
}
