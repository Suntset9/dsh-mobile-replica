import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket, { WebSocketServer } from 'ws';
import { proof } from './lifecycle.js';

export function desktopEndpoint(config) {
  return 'ws://127.0.0.1:' + config.port + '/_codex/desktop/' + proof(config.key, 'desktop-websocket-v1');
}

// Windows Desktop accepts a WebSocket URL but cannot pass the native server's bearer
// credential. Both sides stay on loopback. The native server still authenticates every client.
export function sharedWindowsDesktop(server, config) {
  const url = new URL(desktopEndpoint(config)),
    path = Buffer.from(url.pathname);
  const sockets = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: 64 * 1024 * 1024,
  });
  const peers = new Set();
  let upstream,
    starting,
    stopped = false;
  async function start() {
    if (upstream) return upstream;
    if (starting) return starting;
    starting = (async () => {
      const probe = createServer().listen(0, '127.0.0.1');
      await once(probe, 'listening');
      const port = probe.address().port;
      await new Promise((resolve) => probe.close(resolve));
      if (stopped) throw new Error('桌面连接已关闭');
      const token = randomBytes(32).toString('base64url'),
        digest = createHash('sha256').update(token).digest('hex');
      const address = 'ws://127.0.0.1:' + port;
      const child = spawn(
        config.binary,
        ['app-server', '--listen', address, '--ws-auth', 'capability-token', '--ws-token-sha256', digest],
        {
          cwd: config.workspaces[0],
          windowsHide: true,
          stdio: 'ignore',
          env: { ...process.env, CODEX_HOME: config.codexHome, DSH_CODEX_GATEWAY_CHILD: '1' },
        }
      );
      const state = { address, token, child, ended: false };
      const clear = () => {
        state.ended = true;
        if (upstream === state) upstream = undefined;
      };
      child.once('error', clear);
      child.once('exit', clear);
      upstream = state;
      return state;
    })().finally(() => {
      starting = undefined;
    });
    return starting;
  }
  async function connect() {
    const state = await start();
    for (let attempt = 0; attempt < 45 && !stopped && !state.ended; attempt++) {
      const socket = new WebSocket(state.address, {
        headers: { Authorization: 'Bearer ' + state.token },
        handshakeTimeout: 1200,
        perMessageDeflate: false,
      });
      try {
        await once(socket, 'open');
        return socket;
      } catch (error) {
        socket.terminate();
        if (error.code !== 'ECONNREFUSED') throw error;
        await delay(100);
      }
    }
    throw new Error('本机 Codex 共享服务未启动');
  }
  async function upgrade(req, socket, head) {
    const target = Buffer.from(req.url || '');
    if (
      stopped ||
      req.headers.host !== url.host ||
      req.headers.origin ||
      target.length !== path.length ||
      !timingSafeEqual(target, path) ||
      socket.remoteAddress !== '127.0.0.1'
    ) {
      socket.destroy();
      return;
    }
    socket.on('error', () => {});
    let back;
    try {
      back = await connect();
      if (socket.destroyed || stopped) {
        back.terminate();
        return;
      }
      sockets.handleUpgrade(req, socket, head, (front) => {
        const close = () => {
          peers.delete(close);
          front.terminate();
          back.terminate();
        };
        peers.add(close);
        for (const [from, to] of [
          [front, back],
          [back, front],
        ]) {
          from.on('error', close);
          from.once('close', close);
          from.on('message', (data, binary) => {
            if (to.readyState !== WebSocket.OPEN || to.bufferedAmount > 64 * 1024 * 1024) return close();
            to.send(data, { binary }, (err) => {
              if (err) close();
            });
          });
        }
      });
    } catch {
      socket.destroy();
      back?.terminate();
    }
  }
  server.on('upgrade', upgrade);
  return {
    url: url.href,
    ownsParent(pid) {
      return upstream?.child.pid != null && String(upstream.child.pid) === pid;
    },
    close() {
      stopped = true;
      server.off('upgrade', upgrade);
      for (const close of peers) close();
      sockets.close();
      upstream?.child.kill();
    },
  };
}
