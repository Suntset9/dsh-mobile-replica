import { packagePages } from './package-pages.js';
import { hostManagement } from './host-management.js';
import { join } from 'node:path';
import { dataRoot, dshHome, hostHomes, hostWorkspaceRoots, stateRoot, workspaceRoot } from './paths.js';
import { relocate } from './relocate.js';
import { createStore } from './store.js';
import { dshAdapter } from './dsh.js';
import { createGateway } from './gateway.js';
import { createFiles } from './files.js';
import { createExtensions } from './extensions.js';
import { createQuestions } from './questions.js';
import { createApprovals } from './approvals.js';
import { turnNotifications } from './turn-notifications.js';
import { createPush } from './push.js';
import { createPanel } from './panel.js';
import { readFileSync } from 'node:fs';

export const name = 'dsh-mobile-replica';
export const inject = ['webServer', 'typertGateway', 'connection'];
export async function apply(ctx) {
  const root = dataRoot();
  const home = dshHome(root);
  const moved = relocate(root, home);
  if (moved.length) ctx.logger?.info?.('[replica] 已迁移旧数据布局: ' + moved.join(', '));
  // 工作区：优先用宿主登记的真实目录（插件挂在桌面宿主里时，手机上传的文件要落在
  // agent 真正在看的那棵树里，否则「上传成功」但 agent 找不到）。
  const hostWorkspaces = hostWorkspaceRoots(home);
  const workspace = hostWorkspaces[0] || workspaceRoot(home);
  const store = await createStore(stateRoot(home), { workspace });
  if (workspace !== workspaceRoot(home)) ctx.logger?.info?.('[replica] 工作区：' + workspace);
  const files = createFiles({
    stateRoot: stateRoot(home),
    workspaceRoot: workspace,
    assertWritable: path => store.assertWritable(path),
    home,
    // 附件候选：我们的沙箱、宿主 home；谁有这个对象就用谁。
    attachmentRoots: [...new Set([
      ...hostHomes(home).map(base => join(base, 'attachments', 'v1', 'objects')),
      join(home, 'attachments', 'v1', 'objects'),
    ])],
  });
  // 扩展目录：DSH_HOME/extensions 是正式位置；REPLICA_EXT_DIRS 用 ':' 分隔可再加开发目录
  // （例如 ~/.dsh/extension-dev），方便改完刷新即见。
  const extDirs = [join(home, 'extensions'),
    ...String(process.env.REPLICA_EXT_DIRS || '').split(':').filter(Boolean)];
  const profile = process.env.DSH_PROFILE || (process.env.DSH_HOME ? 'replica' : 'desktop');
  const packages = packagePages(join(hostHomes(home)[0], 'profiles', profile, 'node_modules'));
  const extensions = createExtensions({ dirs: extDirs, stateRoot: stateRoot(home), packages });
  const push = createPush({ stateRoot: stateRoot(home), eligible: device => !!device && !!store.device(device) });
  const notifications = {
    subscribed: () => push.count() > 0,
    notify: event => { void push.notify(event).catch(error => ctx.logger?.warn?.('移动通知发送失败 ' + error.message)); },
  };
  const approvals = createApprovals(ctx, notifications);
  // 设置页：状态 + 一次性配对码 + 二维码。只在本机（回环）可读。
  const version = (() => { try { return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version; } catch { return '0.0.0'; } })();
  const panel = createPanel({ store, version });
  const questions = createQuestions(ctx, notifications);
  const gw = createGateway(store, dshAdapter(ctx, store.workspace), files, extensions, undefined, approvals, panel, push, questions, hostManagement(ctx, root, workspace, store, id=>questions.waiting(id)||approvals.waiting(id)));
  const announce=turnNotifications(notifications.notify,notifications.subscribed);
  ctx.on('session/event',(session,event)=>{
    if (event.type==='turn/end') store.lastTurn(session.id || session.header?.id,{reason:event.data.reason?.kind,at:event.time});
    announce(session,event);
  },{global:true});
  ctx.on('user-questions/request', (request, next) => questions.hold(request, next), { prepend: true, global: true });
  // prepend 是前提：桌面窗口开着时宿主自己的转发器会一直等桌面答，排在后面等于手机永远收不到。
  try {
    ctx.effect?.(() => ctx.on('approval/request', (request, next) => approvals.hold(request, next), { prepend: true, global: true }));
  } catch (error) {
    ctx.logger?.warn?.('[replica] 审批钩子没装上：' + (error?.message || error));
  }
  ctx.effect(() => () => { questions.close(); approvals.close(); gw.close(); files.close(); });
  for (const [kind, path] of [['exact', '/m'], ['prefix', '/m'], ['prefix', '/api/m/v1'], ['prefix', '/ext']]) {
    // Mobile endpoints authenticate the paired device inside the encrypted request.
    ctx.effect(() => ctx.webServer.register({ kind, path, auth: 'anonymous', handler: gw.handle }));
  }
}
