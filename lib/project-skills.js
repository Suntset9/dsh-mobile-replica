import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, readdir, rename, unlink, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { workspacePath } from './workspace.js';
import { HttpError } from './store.js';

const hash = (value) => createHash('sha256').update(value).digest('hex');
const namePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const writers = new Map();
async function directory(workspace, name, create) {
  let parent = await workspacePath(workspace, '.');
  for (const part of ['.dsh', 'skills', ...(name ? [name] : [])]) {
    const dir = join(parent, part);
    if (create)
      await mkdir(dir, { mode: 0o700 }).catch((e) => {
        if (e.code !== 'EEXIST') throw e;
      });
    const stat = await lstat(dir).catch(() => null);
    if (!stat) return null;
    if (!stat.isDirectory()) throw new HttpError(400, '技能路径不是项目内的目录');
    parent = await workspacePath(workspace, dir);
  }
  return parent;
}
export async function projectSkills(workspace, op, data) {
  if (op === 'project') {
    const root = await directory(workspace, null, false);
    return {
      items: root
        ? (await readdir(root, { withFileTypes: true }))
            .filter((e) => e.isDirectory() && namePattern.test(e.name))
            .map((e) => e.name)
        : [],
    };
  }
  if (op==='trash' || op==='restore') {
    const root=await directory(workspace,null,op==='restore');
    if (!root) return {items:[]};
    const bin=join(root,'.mobile-trash');
    const st=await lstat(bin).catch(e=>{if(e.code!=='ENOENT')throw e;});
    if (!st && op==='trash') return {items:[]};
    if (!st?.isDirectory()) throw new HttpError(404,'回收站不存在');
    const entries=(await readdir(bin,{withFileTypes:true})).filter(e=>e.isDirectory() && /^[a-z0-9-]+--[0-9a-f-]{36}$/.test(e.name));
    if(op==='trash') return {items:entries.map(e=>({id:e.name,name:e.name.split('--')[0]}))};
    const entry=entries.find(e=>e.name===data.id);
    if(!entry) throw new HttpError(404,'回收站条目不存在');
    const name=entry.name.split('--')[0],target=join(root,name);
    if(await lstat(target).catch(e=>{if(e.code!=='ENOENT')throw e;})) throw new HttpError(409,'已有同名技能');
    await rename(join(bin,entry.name),target);
    return {name};
  }
  const name = data.name;
  if (typeof name !== 'string' || name.length > 64 || !namePattern.test(name))
    throw new HttpError(400, '技能名请用小写字母、数字和连字符');
  const dir = await directory(workspace, name, op === 'save');
  if (!dir) throw new HttpError(404, '项目技能不存在');
  const file = join(dir, 'SKILL.md');
  const perform = async () => {
    const st = await lstat(file).catch((e) => {
      if (e.code === 'ENOENT') return null;
      throw e;
    });
    if (st && (!st.isFile() || st.size > 128000)) throw new HttpError(400, '该技能文件不能在手机编辑');
    const prior = st ? await readFile(file, 'utf8') : null;
    const revision = prior === null ? null : hash(prior);
    if (op === 'document') return { name, markdown: prior, revision };
    if (data.revision !== revision) throw new HttpError(409, '技能已被修改，请重新读取');
    if (op === 'remove') {
      if (prior === null) throw new HttpError(404, '技能不存在');
      const root=await directory(workspace,null,false),bin=join(root,'.mobile-trash');
      await mkdir(bin,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e;});
      if(!(await lstat(bin)).isDirectory()) throw new HttpError(400,'项目技能回收站路径无效');
      await rename(dir,join(bin,name+'--'+randomUUID()));
      return { removed: true };
    }
    const md = data.markdown;
    if (
      typeof md !== 'string' ||
      Buffer.byteLength(md) > 128000 ||
      !md.startsWith('---\n') ||
      !md.includes('\n---\n')
    )
      throw new HttpError(400, '需要带名称与描述的 SKILL.md');
    const header = md.slice(4, md.indexOf('\n---\n'));
    if (!header.split('\n').some((s) => s.trim() === 'name: ' + name) || !/^description:\s*\S/m.test(header))
      throw new HttpError(400, '技能头部的 name 和 description 无效');
    const path = prior === null ? file : join(dir, '.mobile-' + randomUUID());
    const fd = await open(path, 'wx', 0o600);
    try {
      await fd.writeFile(md);
    } finally {
      await fd.close();
    }
    if (path !== file) {
      try {
        await rename(path, file);
      } finally {
        await unlink(path).catch(() => {});
      }
    }
    return { name, revision: hash(md) };
  };
  const task = (writers.get(file) || Promise.resolve()).catch(() => {}).then(perform);
  writers.set(file, task);
  try {
    return await task;
  } finally {
    if (writers.get(file) === task) writers.delete(file);
  }
}
