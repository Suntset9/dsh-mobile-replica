import { readdir, readFile, realpath } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
const inside = (base, path) => {
  const rel = relative(base, path);
  return !!rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
};
export function packagePages(modules) {
  let until = 0,
    pending;
  async function scan() {
    const pages = new Map(),
      packages = [];
    for (const name of await readdir(modules).catch(() => [])) {
      if (name.startsWith('.')) continue;
      if (name.startsWith('@')) {
        for (const p of await readdir(join(modules, name)).catch(() => [])) packages.push(name + '/' + p);
      } else packages.push(name);
    }
    for (const name of packages) {
      if (name === 'dsh-mobile-plugin' || name === 'dsh-mobile-replica') continue;
      const base = await realpath(join(modules, name)).catch(() => null);
      if (!base) continue;
      let meta;
      try {
        meta = JSON.parse(await readFile(join(base, 'package.json'), 'utf8'));
      } catch {
        continue;
      }
      const decl = meta.dshMobileExtensions === true ? 'extensions' : meta.dshMobileExtensions;
      if (typeof decl !== 'string' || isAbsolute(decl)) continue;
      const path = await realpath(resolve(base, decl)).catch(() => null);
      if (!path || !inside(base, path)) continue;
      for (const e of await readdir(path, { withFileTypes: true }).catch(() => [])) {
        if (!e.isDirectory() || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(e.name)) continue;
        const slug = name.replace(/^@/, '').replace(/[^a-z0-9-]/g, '-') + '-' + e.name;
        if (slug.length <= 64) pages.set(slug, { dir: join(path, e.name), packageName: name });
      }
    }
    return pages;
  }
  return () => {
    if (!pending || Date.now() >= until) {
      until = Date.now() + 15000;
      pending = scan().catch((error) => {
        until = 0;
        throw error;
      });
    }
    return pending;
  };
}
