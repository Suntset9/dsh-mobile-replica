import { mkdir, opendir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { hostWorkspaces } from './paths.js';
import { HttpError } from './store.js';

function within(root, path) {
  const suffix = relative(root, path);
  return suffix !== '..' && !suffix.startsWith('..' + sep) && !isAbsolute(suffix);
}

// Both paths must exist. Return the physical target so a selected project's symlinks
// cannot silently direct file operations into another workspace.
export async function workspacePath(root, input) {
  const target = resolve(root, input);
  const base = await realpath(root).catch(() => null);
  if (!base) throw new HttpError(404, '工作区目录不存在');
  if (!within(resolve(root), target) && !within(base, target)) throw new HttpError(403, '这个路径不在允许区内');
  const physical = await realpath(target).catch(() => null);
  if (!physical) throw new HttpError(404, '文件或目录不存在');
  if (!within(base, physical)) throw new HttpError(403, '这个路径不在允许区内');
  return physical;
}

export async function selectedWorkspace(input, fallback, home) {
  if (input === undefined) return { path: fallback };
  if (typeof input !== 'string' || !isAbsolute(input)) throw new HttpError(400, '请选择有效的工作区目录');
  const roots = hostWorkspaces(home).items;
  const target = resolve(input);
  const exact = roots.find(root => resolve(root.path) === target);
  const root = exact || roots.filter(root => within(resolve(root.path), target))
    .sort((a, b) => b.path.length - a.path.length)[0];
  if (!root) throw new HttpError(403, '这个目录不在登记过的工作区里');
  const physical = await workspacePath(root.path, target);
  if (!(await stat(physical)).isDirectory()) throw new HttpError(400, '工作区必须是目录');
  return exact ? { path: exact.path, id: exact.id } : { path: target };
}

// Directory picking runs on the paired Mac, including when its desktop uses an OS-native chooser.
export async function projectDirectory(input) {
  if (typeof input !== 'string' || !input || input.length > 4096 || input.includes('\0')) {
    throw new HttpError(400, '请输入 Mac 文件夹的完整路径');
  }
  const path = input === '~' ? homedir() : input.startsWith('~/') ? join(homedir(), input.slice(2)) : input;
  if (!isAbsolute(path)) throw new HttpError(400, '路径需要以 / 或 ~/ 开头');
  try {
    const canonical = await realpath(path);
    if (!(await stat(canonical)).isDirectory()) throw new HttpError(400, '所选路径是文件，请选择文件夹');
    return canonical;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw new HttpError(404, 'Mac 上找不到这个文件夹');
    if (error.code === 'EACCES' || error.code === 'EPERM') throw new HttpError(403, 'Mac 没有访问这个文件夹的权限');
    throw error;
  }
}

export async function projectDirectories(path = '~', after = '', showHidden = false) {
  if (typeof after !== 'string' || after.includes('/') || after.length > 1024) throw new HttpError(400, '目录分页位置无效');
  if (typeof showHidden !== 'boolean') throw new HttpError(400, '显示隐藏文件夹的选项无效');
  const current = await projectDirectory(path);
  const names = [];
  try {
    for await (const entry of await opendir(current)) {
      if ((!showHidden && entry.name.startsWith('.')) || entry.name <= after) continue;
      if (entry.isDirectory() || (entry.isSymbolicLink() && await stat(join(current, entry.name)).then(s => s.isDirectory(), () => false))) {
        names.push(entry.name);
      }
    }
  } catch (error) {
    if (error.code === 'EACCES' || error.code === 'EPERM') throw new HttpError(403, 'Mac 没有读取这个文件夹的权限');
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw new HttpError(404, 'Mac 上找不到这个文件夹');
    throw error;
  }
  const page = names.sort().slice(0, 80);
  const parent = dirname(current);
  return {
    path: current, parent: parent === current ? null : parent, home: homedir(),
    folders: page.map(name => ({ name, path: join(current, name) })),
    next: names.length > page.length ? page.at(-1) : null,
  };
}

export async function createProjectDirectory(path, name) {
  if (typeof name !== 'string' || !name.trim() || name === '.' || name === '..' ||
      /[/\\\u0000-\u001f\u007f]/u.test(name) || Buffer.byteLength(name) > 255)
    throw new HttpError(400, '请输入单个文件夹名称，不含路径分隔符，最长 255 字节');
  const target = join(await projectDirectory(path), name);
  try {
    await mkdir(target);
  } catch (error) {
    if (error.code === 'EEXIST') throw new HttpError(409, '这个位置已有同名文件或文件夹');
    if (['EACCES', 'EPERM', 'EROFS'].includes(error.code)) throw new HttpError(403, 'Mac 无法在这个位置新建文件夹');
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw new HttpError(404, '上一级文件夹已不存在');
    throw error;
  }
  return { path: target };
}
