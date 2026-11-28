import { spawn, execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { access, chmod, mkdir, mkdtemp, readFile, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline';
import { quickSlug } from '../public/computer-routes.js';

const release = '2026.11.2';
const packages = {
  'win32-x64': ['windows-amd64.exe', '555b46c85582461d189cac30d14ad05480d612613801be9f110b8ce08c5b2113'],
  'win32-ia32': ['windows-386.exe', '272154d4b8a83a2a9bd55502ab27e721838c42772396751eb5a5fc4739c9f23a'],
  'darwin-x64': ['darwin-amd64.tgz', '6153d9ec629174882a3adbff2f7dc5a24b4f3bdd7ccc38eaa84fba26eb890311'],
  'darwin-arm64': ['darwin-arm64.tgz', 'f6d58eeec91ad1ec5fd1f7e4a587303772929b2625be5d24068033851c36ff55'],
  'linux-x64': ['linux-amd64', '56f13335143ec0e22772963290683a84a04114a35ec64cbc794a4d39ff9bb8cf'],
  'linux-arm64': ['linux-arm64', '04a7b7f08bce85d56b26ffe1fdbfbb21a074495a363d16f0783c40e25b5c5281'],
};
export function cloudPackage(platform, arch) {
  const pkg = packages[platform + '-' + arch];
  if (!pkg) throw new Error('此系统架构没有已验证的 cloudflared 安装包：' + platform + '/' + arch);
  return pkg;
}
async function executable(root, signal) {
  if (process.env.REPLICA_CLOUDFLARED) return process.env.REPLICA_CLOUDFLARED;
  const [asset, sha] = cloudPackage(process.platform, process.arch);
  const dir = join(root, 'tunnel-bin', release);
  const name = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
  const target = join(dir, name);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    await access(target);
    return target;
  } catch {}
  const work = await mkdtemp(join(dir, 'install-'));
  try {
    const response = await fetch(
      'https://github.com/cloudflare/cloudflared/releases/download/' + release + '/cloudflared-' + asset,
      { signal: AbortSignal.any([signal, AbortSignal.timeout(120000)]) }
    );
    if (!response.ok || !response.body) throw new Error('cloudflared 下载失败 HTTP ' + response.status);
    const file = join(work, asset);
    await pipeline(response.body, createWriteStream(file, { flags: 'wx', mode: 0o700 }), { signal });
    if (
      createHash('sha256')
        .update(await readFile(file))
        .digest('hex') !== sha
    )
      throw new Error('cloudflared 安装包校验失败');
    let bin = file;
    if (asset.endsWith('.tgz')) {
      await promisify(execFile)('tar', ['-xzf', file, '-C', work], { signal });
      if (!(await readdir(work)).includes('cloudflared')) throw new Error('cloudflared 安装包格式异常');
      bin = join(work, 'cloudflared');
    }
    await chmod(bin, 0o700);
    await rename(bin, target).catch(async (e) => {
      if (!['EEXIST', 'EPERM'].includes(e.code)) throw e;
      await access(target);
    });
    return target;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
export function superviseQuickTunnel(root, port, onAddress, onStatus) {
  const life = new AbortController();
  let child,
    timer,
    delay = 1000;
  async function run() {
    let announced = '',
      candidate = '',
      registered = false;
    function publish() {
      const next = registered ? candidate : '';
      if (announced !== next) {
        announced = next;
        onAddress(next);
      }
    }
    try {
      onStatus('正在准备公网隧道');
      const binary = await executable(root, life.signal);
      life.signal.throwIfAborted();
      child = spawn(binary, ['tunnel', '--no-autoupdate', '--url', 'http://127.0.0.1:' + port], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const proc = child;
      const inspect = (line) => {
        const found = line.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com\b/);
        if (found && quickSlug(found[0])) {
          candidate = found[0];
          onStatus('已分配公网地址，正在连接 Cloudflare');
        }
        if (/Registered tunnel connection/i.test(line)) {
          registered = true;
          delay = 1000;
          onStatus('公网隧道已连接');
        }
        if (/Unregistered tunnel connection|Connection terminated|Lost connection with the edge/i.test(line))
          registered = false;
        publish();
      };
      for (const stream of [proc.stdout, proc.stderr]) createInterface({ input: stream }).on('line', inspect);
      await new Promise((resolve, reject) => {
        proc.once('error', reject);
        proc.once('exit', resolve);
      });
      if (!life.signal.aborted) onStatus('隧道已断开，正在重连');
    } catch (e) {
      if (!life.signal.aborted) onStatus(String(e.message).slice(0, 200));
    } finally {
      child = undefined;
      registered = false;
      publish();
      if (!life.signal.aborted) {
        timer = setTimeout(run, delay);
        timer.unref?.();
        delay = Math.min(delay * 2, 60000);
      }
    }
  }
  const stop = () => {
    life.abort();
    clearTimeout(timer);
    child?.kill();
  };
  process.once('exit', stop);
  void run();
  return () => {
    process.removeListener('exit', stop);
    stop();
  };
}
