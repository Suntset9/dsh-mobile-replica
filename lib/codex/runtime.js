import http from 'node:http';
import { once } from 'node:events';
import { hostname } from 'node:os';
import { join, relative, isAbsolute, sep } from 'node:path';
import { realpathSync } from 'node:fs';
import { createStore } from '../store.js';
import { createGateway } from '../gateway.js';
import { createFiles } from '../files.js';
import { HttpError } from '../store.js';
import { createApprovals } from '../approvals.js';
import { createPanel } from '../panel.js';
import { createPush } from '../push.js';
import { routeList } from '../routes.js';
import { startWindowsLan } from '../windows-lan.js';
import { computerDiscovery } from '../computer-discovery.js';
import { controlSocket } from './desktop-live.js';
import { sharedWindowsDesktop } from './windows-bridge.js';
import { CodexRpc } from './rpc.js';
import { startChatgptDns } from './chatgpt-dns.js';
import { codexHost } from './host.js';
import { proof } from './lifecycle.js';
import { engineSwitcher } from './activation.js';
import { codexMobileVersion as version } from './version.js';
import { codexReleaseCheck, codexUpdater } from './update.js';
import { scheduleReleaseChecks } from '../github-release.js';

export { version };

export async function serve(config) {
  const { root, port, key } = config;
  let controller, network, lan, bridge, native, chatgptDns, idle, updates, closing = false;
  let ready = false;
  const leases = new Set();
  const adminHost = '127.0.0.1:' + port;
  const server = http.createServer((req, res) => {
    if (req.headers.host !== adminHost) return res.writeHead(403).end();
    if (req.url === '/_codex/lease') {
      const nonce = req.headers['x-codex-nonce'],
        parent = req.headers['x-codex-parent'];
      if (
        req.method !== 'GET' ||
        req.headers.origin ||
        !/^[a-f0-9]{40}$/.test(nonce) ||
        !/^\d+$/.test(parent) ||
        req.headers['x-codex-proof'] !== proof(key, nonce + ':' + parent)
      )
        return res.writeHead(403).end();
      res.setHeader('X-Codex-Owner', proof(key, 'owner:' + nonce));
      if (!ready || closing) return res.writeHead(503).end();
      res.setHeader('X-Codex-Activation', '1');
      // Some desktop versions preload the plugin's MCP even when disabled for this thread.
      // Our own App Server is a dependent of the gateway, never an owner of it.
      if ((native?.pid != null && String(native.pid) === parent) || bridge?.ownsParent(parent))
        return res.writeHead(204).end();
      clearTimeout(idle);
      leases.add(res);
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
      res.write('ready\n');
      res.once('close', () => {
        leases.delete(res);
        scheduleExit();
      });
    } else if (controller && !closing) void controller.handle(req, res);
    else res.writeHead(503).end();
  });
  // Ownership is acquired before opening a tunnel, touching the store or starting Codex.
  server.listen({ host: '127.0.0.1', port, exclusive: true });
  try {
    await once(server, 'listening');
  } catch (error) {
    if (error.code === 'EADDRINUSE') return;
    throw error;
  }

  function scheduleExit() {
    if (leases.size || closing) return;
    clearTimeout(idle);
    idle = setTimeout(() => controller?.busy() ? scheduleExit() : void close(), 10000);
  }
  async function close() {
    if (closing) return;
    closing = true;
    clearTimeout(idle);
    for (const res of leases) res.end();
    clearInterval(updates);
    await controller?.close();
    native?.close();
    chatgptDns?.close();
    bridge?.close();
    server.close();
    server.closeAllConnections();
    await Promise.all([network?.close(), lan?.close()]);
    process.off('SIGTERM', close);
    process.off('SIGINT', close);
  }
  try {
    const state = join(root, 'state');
    const store = await createStore(state, { workspace: config.workspaces[0] });
    const label = hostname().replace(/\.local$/i, '') + ' · Codex';
    if ((process.platform === 'win32' || config.desktopTransport === 'websocket') && config.history === 'desktop')
      bridge = sharedWindowsDesktop(server,config);
    if (config.network)
      network = await computerDiscovery({ root, state, store, label, engine:'codex', version, automaticLanTls:true });
    const hasProxy = ['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'HTTP_PROXY', 'http_proxy']
      .some((name) => process.env[name]);
    if (config.chatgptDns === 'cloudflare' && !hasProxy) chatgptDns = await startChatgptDns();
    native = new CodexRpc(config.binary, store.workspace, chatgptDns?.url);
    const activeTurns = new Map();
    native.on('notification', (method, p) => {
      if (method === 'turn/started') activeTurns.set(p.threadId, p.turn.id);
      if (method === 'turn/completed' && activeTurns.get(p.threadId) === p.turn.id) activeTurns.delete(p.threadId);
      if (method === 'thread/closed') activeTurns.delete(p.threadId);
    });
    native.on('disconnect', () => activeTurns.clear());
    controller = engineSwitcher(config, { state, bridge, native, activeTurns, network, label }, {version, startEngine});
    await controller.start();
    ready = true;
    if (network) {
      lan = startWindowsLan({root, hostId:store.hostId, handle:controller.handle,
        changed:network.routesChanged, lanDns:network.lanDns, log:console.error});
      await network.start(controller.handle);
    }
    const check = () => { void controller.check()?.catch(e => console.error('Codex 服务切换失败', e.message)); };
    updates = setInterval(check, 1500);
    updates.unref();
    check();
    process.once('SIGTERM', close);
    process.once('SIGINT', close);
    scheduleExit();
  } catch (error) {
    await close();
    throw error;
  }
}

export async function startEngine(config, {state, bridge, native, activeTurns, network, label, activation}) {
  const { root } = config;
  const rpc = native.scope();
  let gateway, host, approvals, files, stopChecks, updater;
  function close() {
    gateway?.close();
    stopChecks?.();
    files?.close();
    host?.close();
    rpc.close();
    approvals?.close();
  }
  try {
    const store = await createStore(state,{workspace:config.workspaces[0]});
    const push = createPush({
      stateRoot: state,
      hostId: store.hostId,
      eligible: (id) => !!id && !!store.device(id),
    });
    const notify = (event) => {
      if (push.count()) void push.notify(event).catch((e) => console.error(e.message));
    };
    approvals = createApprovals(null, { notify, subscribed: () => push.count() > 0 });
    host = codexHost({
      codexHome:config.codexHome,
      rpc,
      openSettingsClient:() => new CodexRpc(config.binary,store.workspace,native.chatgptProxy),
      root: state,
      workspaces: config.workspaces,
      sandbox: config.sandbox,
      showDesktopHistory: config.history === 'desktop',
      isArchived: id => store.chat(id).archived === true,
      sharedSocket:bridge || (process.platform !== 'win32' && config.codexHome ? controlSocket(config.codexHome) : undefined),
      approvals,
      notify,
      subscribed: () => push.count() > 0,
    });
    files = createFiles({stateRoot:state,workspaceRoot:store.workspace,resolveWorkspace:host.fileScope,
      assertWritable(path) {
        if (config.sandbox === 'read-only') throw new HttpError(403,'此网关配置为只读');
        const dest=realpathSync(path);
        if(!config.workspaces.some(root=>{
          const suffix=relative(root,dest);
          return suffix!=='..' && !suffix.startsWith('..'+sep) && !isAbsolute(suffix);
        })) throw new HttpError(403,'此目录不在网关配置的可写工作区中');
      },
    });
    if (network) {
      host.capabilities.lanCertificate = true;
      host.capabilities.automaticLanTls = true;
    }
    const release = codexReleaseCheck(version);
    updater = codexUpdater({root,version,check:release,activation});
    stopChecks=scheduleReleaseChecks(release);
    const panel = createPanel({
      store,
      root,
      service: 'codex-mobile',
      version,
      network,
      localUrls: [],
      check:release,updater,
    });
    const manage = async (action,data) => {
      if (action === 'session/step') return host.step(data.session,data.callId);
      if (action === 'routes/list') return { items: routeList(root), label };
      return host.manage(action,data);
    };
    gateway = createGateway(
      store,
      host,
      files,
      null,
      { titleOf: () => '' },
      approvals,
      panel,
      push,
      host.questions,
      manage,
      network
    );
    return {handle:gateway.handle, close,
      busy:() => activeTurns.size > 0 || host.busy() || !!updater.settled()};
  } catch (error) {
    close();
    throw error;
  }
}
