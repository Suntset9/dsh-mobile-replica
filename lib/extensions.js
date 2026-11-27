// 扩展页托管：目录扫描、manifest 校验、静态文件解析、能力授权落盘。
//
// 与上游（App + 插件 extension/* 十条）的关系：那十条服务的是原生 App 的「管理面」
// （安装/卸载/启停/授权/清单）。PWA 里管理面就是本地目录加一个设置页，所以这里只做
// 三件真必要的事 —— 列清单、读 manifest、写授权，剩下的交给桥（public/bridge.js）。
import { readFile, readdir, stat, writeFile, mkdir, realpath } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';
import { HttpError } from './store.js';

const slugRe = /^[a-z0-9][a-z0-9-]{0,63}$/;

// 装完即有的能力 + 需要用户同意的能力。`host.action`/`host.data`/`net.fetch` 在 PWA 里
// 还没有兑现路径（没有宿主服务注册表、也没有原生动作面），先只做「记录授权」不假装能跑。
const freeCaps = new Set(['content.read', 'card.write', 'file.pick', 'file.save', 'storage']);
const consentCaps = new Set(['host.action', 'host.data', 'net.fetch']);
const knownCaps = new Set([...freeCaps, ...consentCaps]);

const types = new Map(Object.entries({
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8', json: 'application/json; charset=utf-8',
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  gif: 'image/gif', webp: 'image/webp', ico: 'image/x-icon', txt: 'text/plain; charset=utf-8',
  woff2: 'font/woff2', woff: 'font/woff', wasm: 'application/wasm',
}));

function badManifest(reason) { return new HttpError(400, `manifest.json 不合规：${reason}`); }

export function createExtensions({ dirs, stateRoot, packages = async () => new Map() }) {
  const roots = (Array.isArray(dirs) ? dirs : [dirs]).filter(Boolean).map((d) => resolve(d));
  const grantRoot = join(stateRoot, 'extensions');

  async function liveRoots() {
    const found = [];
    for (const root of roots) if (await stat(root).then((s) => s.isDirectory(), () => false)) found.push(root);
    return found;
  }

  async function dirOf(slug) {
    if (typeof slug !== 'string' || !slugRe.test(slug)) throw new HttpError(400, '扩展名不合法（小写字母、数字、连字符）');
    for (const root of await liveRoots()) {
      const dir = join(root, slug);
      if (await stat(join(dir, 'manifest.json')).then((s) => s.isFile(), () => false)) return dir;
    }
    const declared=(await packages()).get(slug); if(declared) return declared.dir;
    throw new HttpError(404, '没有这个扩展');
  }

  async function readManifest(dir, slug) {
    let raw;
    try { raw = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8')); }
    catch (error) { throw badManifest(error.code === 'ENOENT' ? '缺少 manifest.json' : '不是合法 JSON'); }
    if (raw.apiVersion !== undefined && raw.apiVersion !== 1) throw badManifest('apiVersion 只支持 1');
    const capabilities = Array.isArray(raw.capabilities) ? raw.capabilities.filter((c) => typeof c === 'string') : [];
    const unknown = capabilities.filter((c) => !knownCaps.has(c));
    if (unknown.length) throw badManifest(`未知能力 ${unknown.join(', ')}`);
    if (raw.entry !== undefined && typeof raw.entry !== 'string') throw badManifest('entry 必须是字符串');
    return {
      slug,
      name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 80) : slug,
      version: typeof raw.version === 'string' && raw.version.trim() ? raw.version.trim().slice(0, 40) : '0.0.0',
      apiVersion: 1,
      entry: 'index.html',
      capabilities,
      ...(Array.isArray(raw.origins) ? { origins:raw.origins.filter(v=>{try{const u=new URL(v);return u.protocol==='https:'&&u.origin===v;}catch{return false;}}).slice(0,16) } : {}),
      consent: capabilities.filter((c) => consentCaps.has(c)),
      chrome: raw.chrome === 'bare' ? 'bare' : 'shell',
      placement: raw.placement === 'sidebar' ? 'sidebar' : 'panel',
    };
  }

  async function grants(slug) {
    const file = join(grantRoot, slug, 'grants.json');
    try {
      const raw = JSON.parse(await readFile(file, 'utf8'));
      return Array.isArray(raw.capabilities) ? raw.capabilities.filter((c) => knownCaps.has(c)) : [];
    } catch { return []; }
  }

  return {
    roots,

    async list() {
      const seen = new Map();
      for (const root of await liveRoots()) {
        const names = await readdir(root, { withFileTypes: true }).catch(() => []);
        for (const entry of names) {
          if (!entry.isDirectory() || !slugRe.test(entry.name) || seen.has(entry.name)) continue;
          const manifest = await readManifest(join(root, entry.name), entry.name).catch(() => null);
          if (manifest) seen.set(entry.name, { ...manifest, granted: await grants(entry.name), source: root });
        }
      }
      for (const [slug, declaration] of await packages()) {
        if (seen.has(slug)) continue;
        const meta=await readManifest(declaration.dir,slug).catch(()=>null);
        if (meta) seen.set(slug,{...meta,packageName:declaration.packageName,granted:await grants(slug)});
      }
      return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
    },

    async meta(slug) {
      const dir = await dirOf(slug);
      return { ...(await readManifest(dir, slug)), granted: await grants(slug), dir };
    },

    /** 静态文件：只允许扩展目录内部，越界一律 403；返回 { path, type }。 */
    async file(slug, relPath) {
      const dir = await dirOf(slug);
      // macOS 的 /var 是 /private/var 的软链：两侧都取 realpath 再比，否则合法文件会被判越界。
      const realDir = await realpath(dir);
      const raw = String(relPath || 'index.html');
      // 绝对路径一律当越界：扩展页只该用相对自己目录的路径。
      if (raw.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(raw)) throw new HttpError(403, '不能读取扩展目录之外的文件');
      const clean = raw;
      if (clean.includes('\0')) throw new HttpError(400, '路径不合法');
      const target = resolve(realDir, clean || 'index.html');
      const rel = relative(realDir, target);
      if (rel.startsWith('..') || isAbsolute(rel)) throw new HttpError(403, '不能读取扩展目录之外的文件');
      const real = await realpath(target).catch(() => null);
      if (!real) throw new HttpError(404, '文件不存在');
      const relReal = relative(realDir, real);
      if (relReal.startsWith('..') || isAbsolute(relReal)) throw new HttpError(403, '符号链接指向扩展目录之外');
      const info = await stat(real);
      if (!info.isFile()) throw new HttpError(400, '不是文件');
      const type = types.get(extname(real).toLowerCase().replace('.', '')) || 'application/octet-stream';
      return { path: real, type, size: info.size };
    },

    async bundle(slug) {
      const dir=await dirOf(slug),files=[];let bytes=0;
      const scan=async prefix=>{
        for(const e of await readdir(join(dir,prefix),{withFileTypes:true})){
          if(e.name.startsWith('.') || e.name==='node_modules')continue;
          const name=prefix+e.name;
          if(e.isDirectory()){await scan(name+'/');continue;}
          if(!e.isFile() || !types.has(extname(name).slice(1).toLowerCase()))continue;
          const f=await this.file(slug,name);
          bytes+=f.size;
          if(bytes>8*1024*1024 || files.length>=300)throw new HttpError(413,'扩展包超过手机分发限额');
          files.push({name,data:(await readFile(f.path)).toString('base64')});
        }
      };
      await scan('');return {files,slug};
    },
    async grant(slug, capabilities) {
      const manifest = await this.meta(slug);
      if (!Array.isArray(capabilities)) throw new HttpError(400, 'capabilities 必须是数组');
      const asked = new Set(capabilities.filter((c) => typeof c === 'string'));
      const illegal = [...asked].filter((c) => !manifest.capabilities.includes(c));
      if (illegal.length) throw new HttpError(400, `扩展没有声明这些能力：${illegal.join(', ')}`);
      // 按 manifest 的声明顺序落盘，避免授权顺序不同导致同样的集合看起来不一样。
      const merged = new Set([...manifest.granted, ...asked]);
      const granted = manifest.capabilities.filter((c) => merged.has(c));
      await mkdir(join(grantRoot, slug), { recursive: true });
      await writeFile(join(grantRoot, slug, 'grants.json'), `${JSON.stringify({ capabilities: granted, at: Date.now() }, null, 2)}\n`);
      return { slug, granted };
    },

    async revoke(slug) {
      await this.meta(slug);
      await mkdir(join(grantRoot, slug), { recursive: true });
      await writeFile(join(grantRoot, slug, 'grants.json'), `${JSON.stringify({ capabilities: [], at: Date.now() }, null, 2)}\n`);
      return { slug, granted: [] };
    },
  };
}

export const caps = { free: [...freeCaps], consent: [...consentCaps], known: [...knownCaps] };
