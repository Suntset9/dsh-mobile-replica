import { spawn } from 'node:child_process';
import http from 'node:http';
import { openSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createHmac, randomBytes } from 'node:crypto';

export const entry = fileURLToPath(new URL('../../scripts/codex-mobile.js', import.meta.url));
export const panelUrl = (port) => 'http://127.0.0.1:' + port + '/m/settings.html';
export const proof = (key, message) => createHmac('sha256', key).update(message).digest('hex');

function lease(config, signal) {
  return new Promise((resolve, reject) => {
    const nonce = randomBytes(20).toString('hex');
    const req = http.get(
      {
        host: '127.0.0.1',
        port: config.port,
        path: '/_codex/lease',
        headers: {
          'X-Codex-Nonce': nonce,
          'X-Codex-Parent': String(process.ppid),
          'X-Codex-Proof': proof(config.key, nonce + ':' + process.ppid),
        },
        agent: false,
        signal,
      },
      (res) => {
        clearTimeout(timer);
        if (res.headers['x-codex-owner'] !== proof(config.key, 'owner:' + nonce)) {
          res.destroy();
          return reject(new Error('网关端口已被其他程序或安装占用'));
        }
        if (res.statusCode === 204) {
          res.resume();
          return resolve(null);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(
            Object.assign(new Error('网关端口由其他程序占用或正在启动'), { code: res.statusCode })
          );
        }
        res.resume();
        const closed = new Promise((done) => res.once('close', done));
        resolve({ closed, hotSwitch:res.headers['x-codex-activation'] === '1', close: () => req.destroy() });
      }
    );
    const timer = setTimeout(() => req.destroy(new Error('本地网关没有响应')), 2000);
    req.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

export async function acquire(config, signal) {
  let spawned = false;
  for (let attempt = 0; attempt < 100; attempt++) {
    signal.throwIfAborted();
    try {
      return await lease(config, signal);
    } catch (error) {
      if (!['ECONNREFUSED', 'ECONNRESET', 503].includes(error.code)) throw error;
      if (!spawned && error.code === 'ECONNREFUSED') {
        const fd = openSync(join(config.root, 'gateway.log'), 'a', 0o600);
        try {
          const child = spawn(process.execPath, [entry, 'serve', config.root], {
            detached: true,
            windowsHide: true,
            stdio: ['ignore', fd, fd],
          });
          await new Promise((resolve, reject) => {
            child.once('spawn', resolve);
            child.once('error', reject);
          });
          child.unref();
          spawned = true;
        } finally {
          closeSync(fd);
        }
      }
      await delay(120, undefined, { signal });
    }
  }
  throw new Error('本地网关没有启动，请查看 gateway.log');
}

// A desktop launch and each session keep independent leases. Closing one chat cannot stop the others.
export async function keepOnline(config, signal, ready) {
  while (!signal.aborted) {
    const owner = await acquire(config, signal);
    if (!owner) return;
    try {
      ready?.();
      ready = undefined;
      await owner.closed;
    } finally {
      owner.close();
    }
    if (!signal.aborted && owner.hotSwitch) await delay(250, undefined, { signal });
  }
}
