import { fileURLToPath } from 'node:url';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';

// 应用目录（overlay、TLS、profiles 之外的构建产物）。REPLICA_DATA 只决定这一层。
export function dataRoot() {
  if (process.env.REPLICA_DATA) return resolve(process.env.REPLICA_DATA);
  const checkout=fileURLToPath(new URL('..',import.meta.url));
  const legacy=join(checkout,'.local');
  if (existsSync(join(checkout,'.git')) || existsSync(join(legacy,'home','storages','mobile-replica','identity.json'))) return legacy;
  // A signed desktop update can move the installed package out of a Git checkout.
  // Read its data location only for the package actually mounted in this desktop profile.
  try {
    const profile=join(process.env.DSH_HOME || join(homedir(),'.dsh'),'profiles','desktop');
    if (realpathSync(join(profile,'node_modules','dsh-mobile-replica'))===realpathSync(checkout)) {
      const saved=JSON.parse(readFileSync(join(profile,'.dsh-mobile-replica-root.json'),'utf8'));
      if (isAbsolute(saved.root) && existsSync(join(saved.root,'home','storages','mobile-replica','identity.json'))) return saved.root;
    }
  } catch { /* First install or isolated checkout. */ }
  return join(homedir(),'.dsh-mobile-replica');
}

// 唯一需要整体搬迁的数据根：宿主会话库、profiles/、storages/ 全在 DSH_HOME 里。
// 搬到无头宿主时，复制这一个目录就够——前提是移动端私有状态也在里面。
// 传了 root 就以 root 为准，绝不让父进程的 DSH_HOME 抢权：否则 REPLICA_DATA 隔离失效，
// 调试/测试会把身份写进真实用户目录（踩过一次，指纹对不上就是这么来的）。
export function dshHome(root) {
  if (root !== undefined) return join(root, 'home');
  return resolve(process.env.DSH_HOME || join(dataRoot(), 'home'));
}

// 移动端私有状态：身份私钥、已配对设备、邀请票、对话元数据、发送回执。
// 与上游插件同构放在 storages/ 下；以前直接放在 REPLICA_DATA 裸层，只搬 home 就丢设备身份。
export function stateRoot(home = dshHome()) {
  return join(home, 'storages', 'mobile-replica');
}

export function workspaceRoot(home = dshHome()) {
  return join(home, 'workspace');
}

// 插件挂进桌面宿主时，「宿主的东西」不在我们的沙箱根里：
// 附件在 <宿主 home>/attachments/v1/objects，工作区登记在 <宿主 home>/storages/workspace.json。
// 显式 DSH_HOME 定位当前宿主；只有未设置它的桌面进程才使用用户默认目录。
export function hostHomes(home = dshHome()) {
  return [...new Set([process.env.DSH_HOME || join(homedir(), '.dsh'), home])];
}

function workspaceRegistry(home) {
  for (const base of hostHomes(home)) {
    try {
      return JSON.parse(readFileSync(join(base, 'storages', 'workspace.json'), 'utf8'));
    } catch { /* 换下一个候选 */ }
  }
  return null;
}

/** 宿主登记过的真实工作区目录（默认工作区排第一）。 */
export function hostWorkspaceRoots(home = dshHome()) {
  const registry = workspaceRegistry(home);
  if (!registry) return [];
  const table = registry.tables?.workspaces || {};
  const preferred = table[registry.global?.defaultWorkspaceId];
  const rows = preferred ? [preferred, ...Object.values(table)] : Object.values(table);
  return [...new Set(rows.map(row => row?.path).filter(Boolean))];
}

/** 工作区登记解成列表：手机上「在哪个项目里新建对话」就靠这个。
 *  name 是宿主的显示名（可能没有），兜底用目录名。 */
export function hostWorkspaces(home = dshHome()) {
  const registry = workspaceRegistry(home);
  if (!registry) return { items: [], defaultId: null };
  const table = registry.tables?.workspaces || {};
  const defaultId = registry.global?.defaultWorkspaceId || null;
  const order = registry.global?.workspaceIds || [];
  const items = Object.entries(table)
    .filter(([, row]) => row?.path)
    .map(([id, row]) => ({
      id,
      name: row.title || row.name || basename(row.path) || row.path,
      path: row.path, sessionIds: Array.isArray(row.sessionIds) ? row.sessionIds : [],
      default: id === defaultId,
    }))
    .sort((a, b) => (order.indexOf(a.id) < 0 ? Infinity : order.indexOf(a.id)) - (order.indexOf(b.id) < 0 ? Infinity : order.indexOf(b.id)));
  return { items, defaultId };
}

/** 置顶/归档的权威来源是宿主的 workspace 登记，不是我们自己的聊天元数据。 */
export function workspaceFlags(home = dshHome()) {
  const registry = workspaceRegistry(home);
  return {
    pinned: new Set(registry?.global?.pinnedSessionIds || []),
    archived: new Set(registry?.global?.archivedSessionIds || []),
  };
}
