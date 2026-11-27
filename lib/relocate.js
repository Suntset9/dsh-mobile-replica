// 旧布局（REPLICA_DATA 裸层）→ 新布局（DSH_HOME/storages/mobile-replica + DSH_HOME/workspace）。
// 只在新位置不存在时搬运：绝不覆盖，也绝不删除已经在用的新数据。
import { cpSync, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { dataRoot, dshHome, stateRoot, workspaceRoot } from './paths.js';

const legacyState = ['identity.json', 'devices', 'invites', 'chats', 'sends'];

function move(from, to) {
  if (from === to || !existsSync(from) || existsSync(to)) return false;
  mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
  try {
    renameSync(from, to);
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
    cpSync(from, to, { recursive: true, errorOnExist: true, force: false });
    rmSync(from, { recursive: true, force: true });
  }
  return true;
}

// 幂等：跑第二次什么都不搬。
export function relocate(root = dataRoot(), home = dshHome()) {
  const moved = [];
  const state = stateRoot(home);
  for (const name of legacyState) if (move(join(root, name), join(state, name))) moved.push(basename(name));
  if (move(join(root, 'workspace'), workspaceRoot(home))) moved.push('workspace');
  return moved;
}
