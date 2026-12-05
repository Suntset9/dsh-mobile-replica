import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { EventEmitter, once } from 'node:events';
import WebSocket from 'ws';
import { HttpError } from '../store.js';

export const pluginId = 'codex-mobile@dsh-mobile';

export class CodexRpc extends EventEmitter {
  #transport;
  #ready;
  #pending = new Map();
  #sequence = 0;

  constructor(binary, cwd, chatgptProxy, socketPath) {
    super();
    Object.assign(this, { binary, cwd, chatgptProxy, socketPath });
  }
  get pid() { return this.#transport?.pid; }

  // Detach a version's event handlers without terminating the native Codex process or its terminals.
  scope() {
    const events = new EventEmitter(), relays = new Map();
    let closed = false;
    for (const name of ['notification', 'request', 'disconnect']) {
      const relay = (...args) => events.emit(name,...args);
      relays.set(name,relay);
      this.on(name,relay);
    }
    events.call = (method,params) => closed
      ? Promise.reject(new HttpError(503,'网关正在切换版本'))
      : this.call(method,params);
    events.close = () => {
      closed = true;
      for (const [name,relay] of relays) this.off(name,relay);
      events.removeAllListeners();
    };
    return events;
  }

  #open() {
    let transport;
    if (this.socketPath) {
      const endpoint = typeof this.socketPath === 'object' ? new URL(this.socketPath.url) : undefined;
      if(endpoint && (endpoint.protocol!=='ws:' || endpoint.hostname!=='127.0.0.1'))throw new Error('桌面 WebSocket 仅限本机回环');
      const path = !endpoint && realpathSync(this.socketPath);
      const socket = new WebSocket(endpoint?.href || 'ws://localhost/rpc', {
        ...(path ? {createConnection: () => createConnection(path)} : {}),
        handshakeTimeout: 2000,
      });
      transport = { ready:once(socket, 'open'), send:value => socket.send(value), close:() => socket.terminate() };
      socket.on('message', data => this.#receive(transport, data));
      socket.once('error', () => this.#disconnected(transport));
      socket.once('close', () => this.#disconnected(transport));
    } else {
      const env = { ...process.env, DSH_CODEX_GATEWAY_CHILD: '1' };
      const args = ['app-server', '--listen', 'stdio://', '-c', `plugins."${pluginId}".enabled=false`];
      if (this.chatgptProxy) {
        env.HTTPS_PROXY = env.https_proxy = this.chatgptProxy;
        args.push('-c', 'shell_environment_policy.set.HTTPS_PROXY=""', '-c', 'shell_environment_policy.set.https_proxy=""');
      }
      const child = spawn(this.binary, args, { cwd:this.cwd, windowsHide:true, stdio:['pipe','pipe','ignore'], env });
      const closed = new Promise(resolve => child.once('close', resolve));
      transport = {
        pid:child.pid, ready:once(child,'spawn'), send:value => child.stdin.write(value + '\n'),
        close() {
          child.stdin.end();
          const timer = setTimeout(() => child.kill(), 1500);
          timer.unref();
          return closed.finally(() => clearTimeout(timer));
        },
      };
      createInterface({input:child.stdout}).on('line', line => this.#receive(transport, line));
      child.once('error', () => this.#disconnected(transport));
      child.once('exit', () => this.#disconnected(transport));
      child.stdin.on('error', () => this.#disconnected(transport));
    }
    return transport;
  }

  #disconnected(transport) {
    if (this.#transport !== transport) return;
    this.#ready = this.#transport = undefined;
    for (const entry of this.#pending.values()) entry.reject(new HttpError(503, 'Codex App Server 已断开'));
    this.#pending.clear();
    this.emit('disconnect');
  }
  #receive(transport, line) {
    if (this.#transport !== transport) return;
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.method) {
      if (message.id == null) this.emit('notification', message.method, message.params || {});
      else {
        const answer = (result, error) => {
          if (this.#transport !== transport) throw new HttpError(409, '这道请求的连接已关闭');
          transport.send(JSON.stringify(error ? {id:message.id,error} : {id:message.id,result}));
        };
        this.emit('request', message.method, message.params || {}, answer, message.id);
      }
      return;
    }
    const entry = this.#pending.get(message.id);
    if (!entry) return;
    this.#pending.delete(message.id);
    if (message.error) {
      const error = new HttpError(502, String(message.error.message || 'Codex 请求失败').slice(0, 500));
      error.rpcCode = message.error.code;
      entry.reject(error);
    } else entry.resolve(message.result);
  }

  async connect() {
    if (this.#ready) return this.#ready;
    const transport = this.#transport = this.#open();
    this.#ready = transport.ready.then(() => this.#call('initialize', {
      clientInfo:{name:'dsh_mobile_codex',version:'1'}, capabilities:{experimentalApi:true},
    })).then(() => transport.send('{"method":"initialized"}')).catch(error => {
      this.#disconnected(transport);
      transport.close();
      throw error;
    });
    return this.#ready;
  }
  #call(method, params) {
    const id = ++this.#sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new HttpError(504, 'Codex 请求超时，请核对会话记录'));
      }, 30000);
      const settle = fn => value => { clearTimeout(timer); fn(value); };
      this.#pending.set(id, {resolve:settle(resolve), reject:settle(reject)});
      try { this.#transport.send(JSON.stringify({id,method,params})); }
      catch (error) { this.#pending.delete(id); clearTimeout(timer); reject(error); }
    });
  }
  async call(method, params) {
    await this.connect();
    if (!this.#transport) throw new HttpError(503, 'Codex 正在重新连接');
    return this.#call(method, params);
  }
  close() {
    const transport = this.#transport;
    if (transport) { this.#disconnected(transport); return transport.close(); }
  }
}
