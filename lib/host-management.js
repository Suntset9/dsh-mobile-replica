import { hostService } from './host-service.js';
import { extraAccess, extraTools } from './extra-tools.js';
import { sessionModes, setDefaultPermission, setSessionPermission } from './session-modes.js';
import { turnActions } from './turn-actions.js';
import { projectSkills } from './project-skills.js';
import { channelSettings } from './channels.js';
import { join } from 'node:path';
import { inspectSession } from './insights.js';
import { ownMarket } from './own-market.js';
import { marketJobs } from './market-jobs.js';
import { reviewOperations } from './pull-review.js';
import { projectGit } from './project-git.js';
import { createProjectDirectory, projectDirectories, projectDirectory, selectedWorkspace } from './workspace.js';
import { HttpError } from './store.js';

export const managementRoutes = [
  ...Object.keys(extraAccess),
  'workspace/register',
  'workspace/directories',
  'workspace/create-directory',
  'workspace/rename',
  'workspace/remove',
  'workspace/reorder',
  'workspace/session-order',
  'plugins/list',
  'session/insights',
  'session/step',
  'session/changes',
  'session/artifacts',
  'session/sources',
  'session/stats',
  'session/monitor',
  'session/turns', 'session/turn-context', 'session/feedback',
  'command/list',
  'skill/list',
  'skill/read',
  'skill/project',
  'skill/document',
  'skill/save',
  'skill/remove',
  'session/modes',
  'permission/select',
  'permission/default',
  'preset/list',
  'preset/read',
  'preset/select',
  'preset/default',
  'preset/copy',
  'preset/remove',
  'channels/list',
  'channels/config',
  'channels/save',
  'channels/remove',
  'goal/get',
  'goal/create',
  'goal/edit',
  'goal/pause',
  'goal/resume',
  'goal/complete',
  'goal/clear',
  'subagent/list',
  'subagent/prompt',
  'subagent/interrupt',
  'task/list',
  'task/history',
  'task/create',
  'task/update',
  'task/remove',
  'task/pause',
  'task/resume',
  'task/run',
  'market/list',
  'market/search',
  'market/status',
  'market/install', 'market/start', 'market/progress', 'market/cancel', 'market/source',
  'market/enable',
  'market/remove',
  ...[
    'status', 'repositories', 'history', 'commit-detail',
    'diff',
    'stage',
    'unstage',
    'commit',
    'push',
    'branch',
    'switch',
    'worktree',
    'prs',
    'pr-diff',
    'pr-checks',
    'pr-create', ...reviewOperations,
    'review',
  ].map((op) => 'git/' + op),
];
const required = (value, max = 256) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max)
    throw new HttpError(400, '缺少有效的名称或内容');
  return value.trim();
};
function supported(value, member, label) {
  if (typeof value?.[member] !== 'function') throw new HttpError(501, '当前宿主未提供' + label);
  return value;
}
const subset = (value, keys) =>
  Object.fromEntries(keys.filter((key) => value?.[key] !== undefined).map((key) => [key, value[key]]));
const viewEntry = (e) => ({
  ...subset(e, ['entryId', 'moduleName', 'enabled', 'fiberPhase']),
  ...subset(e.meta, ['name', 'description', 'version']),
});
const protectedBundle = (name) => ['dsh-mobile-plugin', 'dsh-mobile-replica'].includes(name);
export function hostManagement(ctx, root, workspace, store, waiting = () => false) {
  const turns = turnActions(ctx);
  const installs = marketJobs(ctx,store);
  const privateMarket = ownMarket(store,()=>ctx.get('pluginManager'));
  const service = (name) => ctx.get(name);
  const invoke = (namespace, method, args) =>
    hostService(ctx, 'typertGateway').invoke({ namespace, method, args, peer: hostService(ctx, 'connection').browserPeer });
  const projections = (id) =>
    invoke('session', 'projections', { request: { sessionId: id } }).then((r) => r.values || {});
  const extras=extraTools(ctx,root,workspace,store,invoke,projections);
  async function agent(id) {
    const resolved = await service('sessionController').resolveAgent(required(id));
    if (!resolved.agent) throw new HttpError(404, '会话不存在');
    return resolved.agent;
  }
  async function tasks(op, d, session) {
    const s = supported(service('schedule'), 'catalog', '定时任务'),
      signal = AbortSignal.timeout(20000);
    const all = await s.catalog();
    const marks = store.taskMarks();
    const rows = all
      .filter((t) => !session || t.sessionId === session)
      .map((t) => ({
        ...t,
        paused:
          t.status === 'inactive' && marks[t.id]?.stamp === JSON.stringify([t.scheduledAt, t.lastDelivery]),
      }));
    if (op === 'list') return { items: rows };
    if (op === 'create') {
      await agent(session);
      const title = required(d.title, 120),
        prompt = required(d.prompt, 8000);
      const timing = d.timing || {};
      const keys = Object.keys(timing);
      if (
        keys.length !== 1 ||
        !['after_seconds', 'every_seconds', 'at', 'daily', 'weekly', 'cron'].includes(keys[0])
      )
        throw new HttpError(400, '请选择一种时间规则');
      return s.create(session, { title, prompt, ...timing }, signal);
    }
    const row = rows.find((t) => t.id === d.id && t.sessionId === session);
    if (!row) throw new HttpError(404, '当前会话没有这条任务');
    const id = row.id;
    if (op === 'history') {
      const result = await s.history({
        sessionId: session,
        id,
        limit: 40,
        ...(d.before ? { before: d.before } : {}),
      });
      return { ...result, manual: marks[id]?.manual || [] };
    }
    if (op === 'remove') {
      const result = await s.delete({ sessionId: session, id }, signal);
      if (result.deleted) store.taskMark(id, null);
      return result;
    }
    if (op === 'run') {
      if (typeof d.requestId !== 'string' || !/^[a-f\d-]{36}$/.test(d.requestId))
        throw new HttpError(400, '任务投递编号无效');
      await invoke('session', 'prompt', {
        request: {
          sessionId: session,
          requestId: d.requestId,
          mode: 'queue',
          content: [{ type: 'text', text: row.prompt }],
        },
      });
      const manual = store.taskMarks()[id]?.manual || [];
      if (!manual.some((m) => m.id === d.requestId))
        store.taskMark(id, { manual: [{ id: d.requestId, at: Date.now() }, ...manual].slice(0, 40) });
      return { accepted: true };
    }
    if (op === 'update') {
      const change = subset(d.change, [
        'title',
        'prompt',
        'at',
        'after_seconds',
        'every_seconds',
        'daily',
        'weekly',
        'cron',
      ]);
      if (!d.expected || !Object.keys(change).length) throw new HttpError(400, '需要原任务与修改内容');
      const timing = Object.entries(change).find(([k]) => !['title', 'prompt'].includes(k));
      const kind =
        timing &&
        { every_seconds: 'every', at: 'at', daily: 'daily', weekly: 'weekly', cron: 'cron' }[timing[0]];
      if (timing && !kind) throw new HttpError(400, '宿主不支持这次时间修改');
      const result = await s.update(
        {
          sessionId: session,
          id,
          expected: d.expected,
          ...subset(change, ['title', 'prompt']),
          ...(timing ? { change: { kind, [timing[0]]: timing[1] } } : {}),
        },
        signal
      );
      if (result.code) throw new HttpError(409, '任务状态已变化：' + result.code);
      return result;
    }
    // This DSH generation stores active/inactive in its schedule domain. Serialize with
    // the scheduler itself and only resume an inactive row this gateway actually paused.
    supported(s, 'serialize', '定时任务暂停');
    supported(s, 'getDomain', '定时任务状态');
    return s.serialize(async () => {
      const table = (await s.getDomain()).table('tasks'),
        task = table.get(id);
      if (!task || task.sessionId !== session) throw new HttpError(404, '任务不存在');
      const stamp = JSON.stringify([task.record.scheduledAt, task.lastDelivery]);
      if (op === 'pause') {
        if (task.status !== 'active') throw new HttpError(409, '任务已经停止');
        store.taskMark(id, { stamp });
        await table.put(id, { ...task, status: 'inactive' });
      } else {
        if (task.status !== 'inactive' || store.taskMarks()[id]?.stamp !== stamp)
          throw new HttpError(409, '任务已经结束或发生变化');
        await table.put(id, { ...task, status: 'active' });
        store.taskMark(id, { stamp: null });
      }
      s.emitChanged();
      s.runtime?.requestDrive();
      return { paused: op === 'pause' };
    });
  }
  return async function manage(action, d, device, cancelled = () => false) {
    const [group, op] = action.split('/');
    const session = d.session;
    if ((Object.hasOwn(extraAccess,action) && !['git','channels','skill'].includes(group)) || action==='git/commit-draft') return extras(action,d,device);
    if (action === 'session/modes') return sessionModes(ctx, invoke, session, store.device(device)?.tier === 'full');
    if (action === 'permission/select') return setSessionPermission(ctx, await agent(session), d);
    if (action === 'permission/default') return setDefaultPermission(ctx, d);
    if (group === 'workspace') {
      if (op === 'directories') return projectDirectories(d.path, d.after, d.showHidden);
      if (op === 'create-directory') return createProjectDirectory(d.path, d.name);
      if (op === 'register') return invoke('workspace', 'create', { request: { path: await projectDirectory(d.path) } });
      const request = { workspaceId: required(d.workspaceId) };
      const method = {
        rename: 'rename',
        remove: 'delete',
        reorder: 'insertBefore',
        'session-order': 'insertSessionBefore',
      }[op];
      if (op === 'rename') request.title = required(d.title, 160);
      if (op === 'reorder' && d.before) request.beforeWorkspaceId = required(d.before);
      if (op === 'session-order') {
        request.sessionId = required(session);
        if (d.before) request.beforeSessionId = required(d.before);
      }
      return invoke('workspace', method, { request });
    }
    if (group === 'git')
      return projectGit(
        (await selectedWorkspace(d.workspace, workspace)).path,
        op,
        d,
        join(root, 'worktrees')
      );
    if (group === 'task') return tasks(op, d, session);
    if (group === 'plugins') {
      const result = await invoke('pluginInventory', 'list', {});
      const bundles = (await service('pluginManager')?.listBundles?.()) || [];
      const versions = new Map(bundles.map((b) => [b.name, b.version]));
      const entry = (e) => {
        const v = viewEntry(e),
          id = e.moduleName || '',
          name = id.startsWith('@') ? id.split('/').slice(0, 2).join('/') : id.split('/')[0];
        return { ...v, version: v.version || versions.get(id) || versions.get(name) };
      };
      return {
        entries: result.entries.map(entry),
        presets: (result.agentPresets || []).map((p) => ({
          id: p.id || p.agentPreset,
          rows: (p.rows || []).map(entry),
        })),
      };
    }
    if (group === 'session') {
      if (['turns', 'turn-context', 'feedback'].includes(op)) return turns(op, required(session), d);
      if (op === 'monitor') {
        const rows = await invoke('session', 'list', { _request: {} });
        const items = [];
        for (const row of (rows.items || rows).filter((r) => r.origin !== 'subagent' && !r.blank)) {
          const p = row.projections?.values || {};
          let failed = false;
          const last = store.lastTurn(row.sessionId);
          if (last) failed = last.reason === 'error';
          items.push({
            session: row.sessionId,
            title: p.title || row.title || row.sessionId,
            running: !!row.running,
            updated: row.updatedAt,
            waiting: waiting(row.sessionId),
            failed,
            outcomeKnown: !!last,
            goal: p.goal?.objective,
          });
        }
        return { items };
      }
      if (op === 'stats')
        return subset(await projections(required(session)), [
          'sessionStats',
          'tokenUsage',
          'contextPressure',
          'goal',
          'plan',
          'todos',
          'modelSelection',
        ]);
      return inspectSession(ctx, required(session), op, d);
    }
    if (group === 'command')
      return {
        items: service('commands')
          .list(await agent(session))
          .map((row) => subset(row, ['name', 'description', 'usage'])),
      };
    if (group === 'skill') {
      if (['project', 'document', 'save', 'remove','trash','restore'].includes(op)) {
        const cwd = (await selectedWorkspace(d.workspace, workspace)).path;
        if(['save','remove','restore'].includes(op)) store.assertWritable(cwd);
        return projectSkills(cwd, op, d);
      }
      const s = supported(service('skills'), 'list', '技能目录');
      const a = await agent(session),
        options = { cwd: a.session.header.cwd, scope: a, signal: AbortSignal.timeout(10000) };
      if (op === 'list')
        return {
          items: (await s.list(options)).map((v) => subset(v, ['name', 'description', 'invocation'])),
        };
      const skill = await s.get(required(d.name), options);
      if (!skill) throw new HttpError(404, '技能不存在');
      return subset(skill, ['name', 'description', 'body', 'content', 'invocation']);
    }
    if (group === 'preset') {
      const s = supported(service('agentPresets'), 'list', '代理预设');
      if (op === 'list')
        return {
          ...(await s.remoteExportList()),
          authorable: typeof s.copy === 'function' && typeof s.remove === 'function',
        };
      if (op === 'read') return s.readDocument(required(d.id));
      if (op === 'default') {
        const id = required(d.id);
        if (!(await s.list()).some((p) => p.id === id)) throw new HttpError(404, '预设不存在');
        await service('settingsController').mutate('agent-preset-registry', [
          { op: 'set', path: ['selectedDefault'], value: id },
        ]);
        return { selected: id };
      }
      if (op === 'copy' || op === 'remove') {
        supported(s, op, '自定义预设编辑');
        return op === 'copy' ? s.copy(required(d.id), required(d.name)) : s.remove(required(d.id));
      }
      try { return { selected: await s.select(await agent(session), required(d.id)) }; }
      catch (error) {
        if (error.code === 'agent-preset/locked') throw new HttpError(409, '首轮已经开始，此会话的 Agent 预设已锁定');
        if (/^agent-preset\/(not-found|invalid)$/.test(error.code || '')) throw new HttpError(400, '该 Agent 预设不可用');
        throw error;
      }
    }
    if (group === 'channels') {
      if (op !== 'list') return channelSettings(ctx, op, d, store);
      const c = await invoke('session', 'modelCatalog', {});
      return {
        items: (c.groups || []).map((g) => ({
          id: g.id,
          name: g.name,
          models: g.models.map((m) => ({ id: m.id, name: m.name })),
          routable: c.routableProviders?.includes(g.id),
        })),
      };
    }
    if (group === 'goal') {
      const s = supported(service('goals'), op, '会话目标'),
        a = await agent(session);
      if (op === 'get') return { goal: s.get(a) || null };
      if (op === 'create') return s.create(a, { objective: required(d.objective, 8000) });
      if (!d.ref?.id || !Number.isSafeInteger(d.ref.revision)) throw new HttpError(400, '目标版本无效');
      return (
        (op === 'edit' ? s.edit(a, d.ref, { objective: required(d.objective, 8000) }) : s[op](a, d.ref)) || {
          ok: true,
        }
      );
    }
    if (group === 'subagent') {
      const s = supported(service('subagents'), 'listChildren', '子代理');
      const children = await s.listChildren(required(session), AbortSignal.timeout(10000));
      if (op === 'list') {
        const sessions = service('sessions');
        return {
          items: children.map((c) => ({ ...c, activity: sessions?.get(c.id) ? 'running' : 'inactive' })),
        };
      }
      const child = children.find((c) => (c.childSessionId || c.sessionId || c.id) === d.child);
      if (!child) throw new HttpError(404, '这条会话没有该子代理');
      if (child.mode !== 'continuable') throw new HttpError(409, '这个子代理只支持查看');
      if (op === 'interrupt') return s.interruptByParent(d.child, session, 'continuable');
      return s.prompt(
        {
          parentSessionId: session,
          childSessionId: d.child,
          mode: 'continuable',
          delivery: 'queue',
          requestId: required(d.requestId),
          content: [{ type: 'text', text: required(d.text, 12000) }],
        },
        AbortSignal.timeout(20000)
      );
    }
    if (group === 'market') {
      const native = service('pluginMarket'), manager = service('pluginManager');
      const own = privateMarket.listIndexes(), nativeIndexes = native?.listIndexes() || [];
      const m = own.some(i => i.url===d.index) ? privateMarket : native;
      if (op === 'source') {
        if(d.confirm!==true)throw new HttpError(400,'请确认自有市场来源');
        return privateMarket.configure(d.url);
      }
      if (op === 'progress') return d.requestId ? installs.get(d.requestId,device) : {items:installs.list(device)};
      if (op === 'cancel') return installs.cancel(d.requestId,device);
      if (op === 'start') return installs.start(d,device,(requestId,check)=>manage('market/install',{...d,requestId},device,check));
      if (op === 'list')
        return {
          jobs: true, canSetSource:store?.device?.(device)?.tier==='full', ownIndex:own[0]?.url || '', indexes:[...own,...nativeIndexes.filter(i=>!own.some(v=>v.url===i.url))],
          available: !!native || own.length>0,
          manageable: !!manager,
          canUpdate: !!manager && (typeof manager.updateBundle === 'function' || !service('hmr')),
        };
      if (op === 'search') {
        if (!m?.listIndexes().some((i) => i.url === d.index))
          throw new HttpError(400, '请选择 Mac 已配置的市场');
        return m.search(d.index, {
          sort: { kind: d.query ? 'relevance' : 'index' },
          text: String(d.query || '').slice(0, 200),
          limit: 40,
          offset: Math.max(0, Number(d.offset) || 0),
        });
      }
      if (op === 'status')
        return {
          bundles: (await supported(manager, 'listBundles', '插件管理').listBundles()).map((b) =>
            subset(b, ['name', 'version', 'enabled', 'installed', 'description', 'removable', 'problem'])
          ),
        };
      supported(manager, 'installBundle', '插件管理');
      const name = required(d.name, 160);
      if (protectedBundle(name) || !/^(?:@[a-z\d._-]+\/)?[a-z\d][a-z\d._-]*$/.test(name))
        throw new HttpError(403, '请在桌面上管理这个包');
      if (op === 'enable') return manager.setBundleEnabled(name, d.enabled === true);
      if (op === 'remove') return manager.removeBundle(name);
      if (!m?.listIndexes().some((i) => i.url === d.index)) throw new HttpError(400, '请选择已配置的市场');
      const listing = await m.entry(d.index, name);
      const version = required(d.version, 64);
      if (!/^\d+\.\d+\.\d+(?:[-+][.\w-]+)?$/.test(version)) throw new HttpError(400, '请指定发布版本');
      const selected = listing?.versions?.find(
        (v) => v.version === version && v.compatibility?.compatible !== false
      );
      if (!selected) throw new HttpError(400, '所选市场没有兼容的这个版本');
      const existing = (await manager.listBundles()).find((b) => b.name === name);
      const options = {
        requestId: required(d.requestId),
        ...(selected.install?.registry ? { registry: selected.install.registry } : {}),
      };
      if (cancelled()) return { application:'cancelled' };
      if (existing?.installed) {
        if (existing.version === version) return { application: 'already-current', version };
        if (typeof manager.updateBundle === 'function') {
          return manager.updateBundle(name, version, {
            ...options,
            ...(selected.source?.type === 'git' ? { spec: selected.install.spec } : {}),
          });
        }
        if (service('hmr'))
          throw new HttpError(501, '当前宿主缺少运行中替换已安装版本的接口。原版本仍可使用');
      }
      return manager.installBundle(selected.install?.spec || name + '@' + version, {
        ...options,
        enabled: existing?.enabled === true,
        saveExact: true,
      });
    }
    throw new HttpError(404, '接口不存在');
  };
}
