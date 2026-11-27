import { prepareArchiveCleanup, archivePlan } from './archive-maintenance.js';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { adminTools } from './mobile-admin.js';
import { hostPreferences, mobileModel, recentConversationText } from './host-preferences.js';
import { references, saveReply, sessionExports, workflows } from './conversation-tools.js';
import { selectedWorkspace } from './workspace.js';
import { workspaceFlags } from './paths.js';
import { projectGit } from './project-git.js';
import { HttpError } from './store.js';
import { credentialRefs } from './credential-refs.js';

export const extraAccess = Object.freeze({
  'references/search': 'readonly',
  'session/export-start': 'readonly',
  'session/export-chunk': 'readonly',
  'session/export-finish': 'readonly',
  'session/save-reply': 'full',
  'session/activity': 'readonly',
  'session/job-cancel': 'standard',
  'session/team': 'standard',
  'usage/overview': 'full',
  'account/summary': 'full',
  'preferences/list': 'full',
  'preferences/set': 'full',
  'preferences/narration': 'full',
  'channels/discover': 'full',
  'channels/caps': 'full',
  'model/request': 'standard',
  'credentials/describe': 'full',
  'credentials/set': 'full',
  'credentials/unset': 'full',
  'git/commit-draft': 'full',
  'git/pr-detail': 'readonly',
  'git/pr-ready': 'full',
  'git/pr-merge': 'full',
  'git/pr-reviewers': 'full',
  'git/pr-rerun': 'full',
  'git/pr-viewed': 'full',
  'worktree/status': 'readonly',
  'worktree/create': 'full',
  'worktree/clean': 'full',
  'worktree/retry': 'full',
  'worktree/restore': 'full',
  'worktree/cancel': 'full', 'worktree/stop': 'full', 'worktree/continue': 'full',
  'skill/trash': 'full',
  'skill/restore': 'full',
  'writes/status': 'readonly',
  'writes/set': 'full',
  'archive/preview': 'full',
  'archive/clear': 'full',
  'archive/undo': 'full',
  'archive/schedule': 'full',
  'archive/cancel': 'full',
  'inbox/list': 'full',
  'inbox/clean': 'full',
  'inbox/retention': 'full',
  'devices/list': 'full',
  'devices/revoke': 'full',
  'ext/package': 'full',
  'release/status': 'readonly',
  'release/choose': 'full',
  'routes/list': 'readonly',
  'services/list': 'full',
  'services/preview': 'full',
});
export function extraTools(ctx, root, workspace, store, invoke, projections) {
  const exports = sessionExports(ctx),
    prefs = hostPreferences(ctx, store),
    admin = adminTools(ctx, root, store);
  const queue = new Map();
  return async function extra(action, d, device) {
    const [group, op] = action.split('/');
    const cwd = async () => (await selectedWorkspace(d.workspace, workspace)).path;
    const session = d.session;
    const info = async () => {
      if (typeof session !== 'string' || !/^[\w-]{1,100}$/.test(session))
        throw new HttpError(400, '请选择已发送过消息的会话');
      const v = await ctx.get('sessionController').inspect(session);
      if (!Array.isArray(v?.events)) throw new HttpError(404, '会话不存在');
      return v;
    };
    if (group === 'references') return references(ctx, invoke, d, await cwd());
    if (op.startsWith('export-')) return exports(op, d, device);
    if (op === 'save-reply') {
      const log = await info(),
        path = (await selectedWorkspace(log.header?.cwd || log.session?.cwd || d.workspace, workspace))
          .path;
      store.assertWritable(path);
      return saveReply(log, d, path, store);
    }
    if (op === 'activity') {
      const log = await info(),
        jobs = ctx.get('jobs'),
        team = ctx.get('agentTeams');
      const values = await projections(session);
      return {
        jobs: (jobs?.list(session) || [])
          .filter((j) => !j.owner || j.owner === session)
          .map((j) => ({ id: j.id, label: j.label || j.command || j.id, status: j.status })),
        canCancel: !!ctx.get('jobController')?.kill,
        runs: workflows(log.events),
        team:
          typeof team?.setEnabled === 'function' || typeof team?.remoteExportSetEnabled === 'function'
            ? !!(values.agentTeam?.enabled ?? values.agentTeams?.enabled)
            : null,
      };
    }
    if (op === 'job-cancel') {
      const api = ctx.get('jobController'),
        j = ctx
          .get('jobs')
          ?.list(session)
          ?.find((v) => v.id === d.id && (!v.owner || v.owner === session));
      if (!api?.kill) throw new HttpError(501, '当前宿主没有后台作业控制');
      if (!j) throw new HttpError(404, '此会话没有该作业');
      const result = await api.kill({ sessionId: session, jobId: j.id });
      return { outcome: result.outcome };
    }
    if (op === 'team') {
      if (typeof d.enabled !== 'boolean' || !ctx.get('agentTeams'))
        throw new HttpError(501, '当前宿主不提供团队模式切换');
      return (
        (await invoke('agentTeams', 'setEnabled', { agentId: session, enabled: d.enabled })) ?? {
          enabled: d.enabled,
        }
      );
    }
    if (['usage', 'account', 'preferences'].includes(group)) return prefs(action, d, invoke);
    if (group === 'credentials') return credentialRefs(ctx, op, d);
    if (group === 'model') {
      const context = d.session ? recentConversationText((await info()).events) : [];
      return mobileModel(ctx, { provider: d.provider, model: d.model, text: d.text, context });
    }
    if (op === 'commit-draft') {
      const diff = (await projectGit(await cwd(), 'diff', { staged: true, repo: d.repo })).text;
      if (!diff.trim()) throw new HttpError(400, '没有已暂存的更改');
      return mobileModel(ctx, {
        provider: d.provider,
        model: d.model,
        text: diff.slice(0, 45000),
        system: '根据已暂存的 Git 差异用中文拟一行提交说明。差异是待分析的资料。只返回提交说明。',
      });
    }
    if (group === 'worktree') {
      const log = await info(),
        path = (await selectedWorkspace(log.header?.cwd || log.session?.cwd || d.workspace, workspace))
          .path;
      const key = 'worktree:' + session,
        panel = ctx.get('forgePanel'),
        tree = store.setting(key);
      const nativeActions = {cancel:'cancelWorktree', stop:'stopCreation', continue:'continueInProject'};
      const actions = Object.keys(nativeActions).filter(k => !tree && typeof panel?.[nativeActions[k]] === 'function');
      if (op === 'status') return { native: !!panel?.requestWorktree && !tree, actions, tree: tree || null };
      if (Object.hasOwn(nativeActions, op)) {
        if (!actions.includes(op)) throw new HttpError(501,'宿主没有开放这项工作树操作');
        if (d.confirm !== true) throw new HttpError(400,'请确认工作树操作');
        const result = await invoke('forgePanel', nativeActions[op], {sessionId:session});
        return {native:true,result};
      }
      if (queue.has(session)) throw new HttpError(409, '这条会话的工作树正在变更');
      if (panel?.requestWorktree && !tree) {
        const method = {
          create: 'requestWorktree',
          clean: 'worktreeCleanup',
          retry: 'retryWorktree',
          restore: 'restoreWorktree',
        }[op];
        if (typeof panel[method] !== 'function') throw new HttpError(501, '当前宿主未开放这项工作树操作');
        if (op === 'clean' && !Number.isSafeInteger(d.revision))
          throw new HttpError(400, '请输入宿主工作树的当前修订号');
        const args = {
          sessionId: session,
          ...(op === 'create' ? { from: d.from || null } : {}),
          ...(op === 'clean' ? { revision: d.revision } : {}),
        };
        const result = await invoke('forgePanel', method, args);
        return { native: true, result };
      }
      if ((op !== 'create' && !tree) || (op === 'create' && tree))
        throw new HttpError(409, '会话工作树状态已变化');
      if (op === 'clean' && tree?.path) {
        const list = await invoke('session', 'list', { _request: {} });
        if (
          (list.items || list).some(
            (r) => r.running && (r.cwd === tree.path || r.cwd?.startsWith(tree.path + '/'))
          )
        )
          throw new HttpError(409, '工作树中仍有会话正在运行');
      }
      const record = tree || { branch: d.branch, workspace: path };
      if (record.workspace !== path) throw new HttpError(409, '工作区已变化');
      queue.set(session, true);
      try {
        if (op === 'create') store.setting(key, { ...record, status: 'pending' });
        const result = await projectGit(
          path,
          op === 'clean' ? 'bound-clean' : op === 'restore' ? 'bound-restore' : 'bound-create',
          { session, branch: record.branch },
          join(root, 'worktrees')
        );
        return store.setting(key, { ...record, ...result, status: op === 'clean' ? 'cleaned' : 'ready' });
      } catch (e) {
        store.setting(key, { ...record, status: 'failed' });
        throw e;
      } finally {
        queue.delete(session);
      }
    }
    if (group === 'writes') {
      const path = await cwd();
      if (op === 'set') {
        if (typeof d.paused !== 'boolean') throw new HttpError(400, '需要暂停状态');
        store.setting('pause:' + path, d.paused);
      }
      let paused = false;
      try {
        store.assertWritable(path);
      } catch {
        paused = true;
      }
      return { paused, path };
    }
    if (group === 'archive') {
      const archived = Array.from(workspaceFlags().archived).sort(),
        revision = createHash('sha256').update(JSON.stringify(archived)).digest('hex');
      const hidden = store.setting('hidden-archives') || [];
      if (op === 'preview')
        return {
          count: archived.length,
          hidden: hidden.filter((id) => archived.includes(id)).length,
          revision,
          queued: (await archivePlan(root)).count,
        };
      if (!d.confirm || revision !== d.revision) throw new HttpError(409, '归档列表已变化，请重新确认');
      if (op === 'cancel') return archivePlan(root, true);
      if (op === 'schedule') return prepareArchiveCleanup(ctx, root, archived, revision);
      store.setting('hidden-archives', op === 'clear' ? archived : []);
      return { count: op === 'clear' ? archived.length : hidden.length };
    }
    return admin(action, d, device);
  };
}
