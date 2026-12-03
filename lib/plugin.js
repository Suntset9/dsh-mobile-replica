import { packagePages } from './package-pages.js';
import { hostManagement } from './host-management.js';
import { delimiter, join } from 'node:path';
import { existsSync } from 'node:fs';
import { computerDiscovery } from './computer-discovery.js';
import { startCodexCompanion } from './codex-companion.js';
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
import { cachedDesktopRelease, desktopUpdater, installManagedBundle } from './plugin-update.js';
import { releaseChecker, scheduleReleaseChecks } from './github-release.js';
import { createPanel } from './panel.js';
import { mobileVersion } from './assets.js';
import { hasStandaloneLan } from './routes.js';
import { lanPorts } from '../public/computer-routes.js';

export const name = 'dsh-mobile-replica';
export const inject = ['webServer'];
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
    ...String(process.env.REPLICA_EXT_DIRS || '').split(delimiter).filter(Boolean)];
  const profile = process.env.DSH_PROFILE || (process.env.REPLICA_DATA && process.env.DSH_HOME ? 'replica' : 'desktop');
  const packages = packagePages(join(hostHomes(home)[0], 'profiles', profile, 'node_modules'));
  const extensions = createExtensions({ dirs: extDirs, stateRoot: stateRoot(home), packages });
  const push = createPush({ stateRoot: stateRoot(home), hostId:store.hostId, eligible: device => !!device && !!store.device(device) });
  const notifications = {
    subscribed: () => push.count() > 0,
    notify: event => { void push.notify(event).catch(error => ctx.logger?.warn?.('移动通知发送失败 ' + error.message)); },
  };
  const approvals = createApprovals(ctx, notifications);
  // 设置页：状态 + 一次性配对码 + 二维码。只在本机（回环）可读。
  const automatic = process.env.REPLICA_DISCOVERY === 'on' ||
    (!process.env.REPLICA_DISCOVERY && (existsSync(join(root,'discovery-enabled')) ||
      (!process.env.REPLICA_DATA && (process.env.DSH_PROFILE || 'desktop') === 'desktop')));
  const mac = process.platform === 'darwin';
  const desktopLan = mac || process.platform === 'win32';
  const version=mobileVersion();
  const network = automatic ? await computerDiscovery({root,state:stateRoot(home),store,version,automaticLanTls:desktopLan}) : null;
  const manager=ctx.get('pluginManager');
  const host=dshAdapter(ctx,store.workspace);
  const check=releaseChecker(()=>version,fetch,Date.now,profile==='desktop' && manager
    ? (installed,latest)=>cachedDesktopRelease(root,installed,latest) : undefined);
  const updater=profile==='desktop' && manager ? desktopUpdater({
    root,home:hostHomes(home)[0],version,check,busy:async ()=>(await host.list()).some(chat=>chat.running),
    install:typeof manager.installBundle==='function' ? spec=>installManagedBundle(manager,spec) : undefined,
    async activate(expected,port,installation) {
      let responds=false;
      for (let attempt=0;attempt<10;attempt++) {
        try {
          const api='http://127.0.0.1:'+port+'/api/m/v1/';
          const [info,health]=await Promise.all(['info','health'].map(async path=>{
            const res=await fetch(api+path,{redirect:'error',signal:AbortSignal.timeout(1000)});
            if (!res.ok) throw new Error('网关暂不可用');
            return res.json();
          }));
          if (info.hostId!==store.hostId) throw new Error('运行中的网关配对身份发生变化');
          responds=true;
          if (health.version===expected) return true;
          if (installation?.application==='restart-required') return false;
        } catch(e) { if (e.message.includes('配对身份')) throw e; }
        await new Promise(resolve=>setTimeout(resolve,400));
      }
      if (responds || installation?.application==='restart-required') return false;
      throw new Error('更新后网关健康检查失败');
    }
  }) : null;
  let companion;
  if (profile === 'desktop') {
    ctx.effect(() => scheduleReleaseChecks(check));
    ctx.effect(() => {
      companion = startCodexCompanion({network, profilePackage:join(hostHomes(home)[0],'profiles',profile,'node_modules','dsh-mobile-replica'),
        adminPreference:()=>store.setting('githubAdminChat'), warn:message=>ctx.logger?.warn?.(message)});
      return companion;
    });
  }
  const panel = createPanel({ store, version, network, root, check, updater, companion:() => companion });
  const questions = createQuestions(ctx, notifications);
  const gw = createGateway(store, host, files, extensions, undefined, approvals, panel, push, questions, hostManagement(ctx, root, workspace, store, id=>questions.waiting(id)||approvals.waiting(id)), network);
  if (network && desktopLan && !(mac && hasStandaloneLan(root))) {
    const {startWindowsLan} = await import('./windows-lan.js');
    ctx.effect(() => {
      const lan = startWindowsLan({root,hostId:store.hostId,handle:gw.handle,changed:network.routesChanged,lanDns:network.lanDns,
        service:'dsh', ...(mac ? {stateFile:join(root,'desktop-lan-listener.json'),ports:lanPorts.filter(port => port !== 3443)} : {}),
        log:m=>ctx.logger?.warn?.(m)});
      return () => lan.close();
    });
  }
  if (network) {
    ctx.effect(() => { void network.start(gw.handle).catch(e=>ctx.logger?.warn?.('自动线路启动失败 '+e.message)); return ()=>network.close(); });
  }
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
