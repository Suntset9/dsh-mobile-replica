import { basename } from 'node:path';
import { createHash } from 'node:crypto';
import { activityRow } from './activity.js';
import { HttpError } from '../store.js';
import { createProjectDirectory, projectDirectories, projectDirectory } from '../workspace.js';
import { draftFiles } from '../conversation-tools.js';

import { threadAccess, threadTool } from './thread-tools.js';

export const codexAccess = {
  ...threadAccess,
  'codex/occurrences': 'readonly',
  'codex/item': 'readonly',
  'codex/image': 'readonly',
  'codex/progress': 'readonly',
  'codex/compact': 'standard',
  'codex/review': 'standard',
  'codex/mode': 'standard',
  'codex/project-roots': 'full',
};

export const projectActions = [
  'workspace/directories',
  'workspace/create-directory',
  'workspace/register',
  'workspace/rename',
  'workspace/reorder',
  'codex/project-roots',
];

function field(value, size, error) {
  if (typeof value !== 'string' || !value.trim() || value.length > size) throw new HttpError(400, error);
  return value.trim();
}

export function projectActionsFor(rpc, list) {
  let pendingRoots = Promise.resolve();
  async function saveRoots(d) {
    if (!Array.isArray(d.roots) || !d.roots.length || d.roots.length > 32)
      throw new HttpError(400, '请选择 1 至 32 个项目目录');
    const paths = [...new Set(await Promise.all(d.roots.map(projectDirectory)))];
    const project = (await list()).find(item => item.id === d.workspaceId);
    if (!project) throw new HttpError(404, '此 Codex 项目已移除');
    const matches = roots => Array.isArray(roots) && project.roots.length === roots.length &&
      project.roots.every((root, i) => root.path === roots[i]);
    if (matches(paths)) return {ok:true};
    if (d.expectedRoots !== undefined && !matches(d.expectedRoots))
      throw new HttpError(409, '另一端修改了项目目录，请重新载入后保存');
    await rpc.call('project/update', {projectId:project.id, roots:paths.map(path => ({path}))});
    return {ok:true};
  }
  return async function projectAction(action, d) {
    if (action === 'workspace/directories') return projectDirectories(d.path, d.after, d.showHidden);
    if (action === 'workspace/create-directory') return createProjectDirectory(d.path, d.name);
    if (action === 'codex/project-roots') {
      const write = pendingRoots.then(() => saveRoots(d));
      pendingRoots = write.catch(() => {});
      return write;
    }
    const projects = await list();
    if (action === 'workspace/register') {
      const path = await projectDirectory(d.path);
      const existing = projects.find((p) => p.roots.some((r) => r.path === path));
      const project =
        existing ||
        (
          await rpc.call('project/create', {
            name: basename(path) || path,
            roots: [{ path }],
            idempotencyKey:
              d.requestId ||
              createHash('sha256')
                .update('codex-mobile/project/' + path)
                .digest('hex'),
          })
        ).project;
      return { created: !existing, workspace: { workspaceId: project.id, title: project.name, path } };
    }
    const project = projects.find((p) => p.id === d.workspaceId);
    if (!project) throw new HttpError(404, '请选择已登记的 Codex 项目');
    if (action === 'workspace/rename') {
      await rpc.call('project/update', { projectId: project.id, name: field(d.title, 160, '项目名无效') });
    } else if (action === 'workspace/reorder') {
      if (d.before && !projects.some((p) => p.id === d.before && p.id !== project.id))
        throw new HttpError(409, '目标项目已改变');
      await rpc.call('project/move', { projectId: project.id, beforeProjectId: d.before || null });
    }
    return { ok: true };
  };
}

export async function projectReferences(data, workspace) {
  if (typeof data.query !== 'string' || data.query.length > 200) throw new HttpError(400, '引用关键词无效');
  return { files: await draftFiles(workspace.path, data.query), sessions: [] };
}

export function nativeMessage(text, images = []) {
  return [
    ...(text ? [{ type: 'text', text }] : []),
    ...images.map(({ mediaType, data }) => ({
      type: 'image',
      url: 'data:' + mediaType + ';base64,' + data,
    })),
  ];
}

export async function readNativeItem(client, threadId, turnId, itemId) {
  for (const id of [turnId, itemId]) field(id, 160, '无效的会话条目');
  try {
    const page = await client.call('thread/items/read', { threadId, turnId, itemIds: [itemId] });
    return page.data.find((e) => e.turnId === turnId && e.item.id === itemId)?.item;
  } catch (error) {
    if (error.rpcCode !== -32601 && !/legacy|not supported/i.test(error.message)) throw error;
    const { thread } = await client.call('thread/read', { threadId, includeTurns: true });
    return thread.turns.find((t) => t.id === turnId)?.items.find((i) => i.id === itemId);
  }
}

export async function sessionAction(action, d, context) {
  const {rpc,threadId,owner,progress,readImage}=context;
  if(Object.hasOwn(threadAccess,action)) return threadTool(action,d,context);
  if (action === 'codex/occurrences') {
    const searchTerm = field(d.query, 200, '请输入搜索内容');
    const page = await rpc.call('thread/searchOccurrences', {
      threadId,
      searchTerm,
      limit: 40,
      cursor: d.cursor,
    });
    return {
      items: page.data.map(({ turnId, itemId, snippet }) => ({ turnId, itemId, snippet })),
      next: page.nextCursor,
    };
  }
  if (action === 'codex/image') return readImage(rpc, threadId, d);
  if (action === 'codex/item') {
    const item = await readNativeItem(rpc, threadId, d.turnId, d.itemId);
    if (!item) throw new HttpError(404, '未找到此消息');
    const view = activityRow(item);
    return { text: String(view?.text || '').slice(0, 128 * 1024), type: view?.role };
  }
  if (action === 'codex/progress' || action === 'session/stats')
    return progress.read(threadId, action === 'codex/progress', d);
  if (action === 'goal/get') return rpc.call('thread/goal/get', { threadId });
  return owner(async (client) => {
    if (action === 'codex/compact') return client.call('thread/compact/start', { threadId });
    if (action === 'codex/mode') {
      if (!['plan', 'default'].includes(d.mode)) throw new HttpError(400, '无效的会话模式');
      const { collaborationMode, model, reasoningEffort } = await client.call('thread/resume', {
        threadId,
        excludeTurns: true,
      });
      await client.call('thread/settings/update', {
        threadId,
        collaborationMode: {
          mode: d.mode,
          settings: {
            model,
            reasoning_effort: reasoningEffort,
            ...collaborationMode?.settings,
            developer_instructions: null,
          },
        },
      });
      return { mode: d.mode };
    }
    if (action === 'codex/review') {
      let target = { type: 'uncommittedChanges' };
      if (d.branch) target = { type: 'baseBranch', branch: field(d.branch, 255, '请输入分支名') };
      if (d.commit) {
        if(!/^[a-f0-9]{7,64}$/i.test(d.commit)) throw new HttpError(400,'请输入提交 SHA');
        target={type:'commit',sha:d.commit,title:null};
      } else if(d.instructions) target={type:'custom',instructions:field(d.instructions,8000,'请输入审查要求')};
      return client.call('review/start', { threadId, target, delivery: 'inline' });
    }
    if (action === 'goal/clear') return client.call('thread/goal/clear', { threadId });
    const status = { 'goal/pause': 'paused', 'goal/resume': 'active', 'goal/complete': 'complete' }[action];
    if (status) return client.call('thread/goal/set', { threadId, status, origin: 'user' });
    if (action === 'goal/create' || action === 'goal/edit') {
      const objective = field(d.objective, 10000, '请输入目标');
      if (d.tokenBudget != null && !(Number.isSafeInteger(d.tokenBudget) && d.tokenBudget > 0))
        throw new HttpError(400, 'Token 预算无效');
      return client.call('thread/goal/set', {
        threadId,
        objective,
        tokenBudget: d.tokenBudget,
        origin: 'user',
      });
    }
    throw new HttpError(501, 'Codex 未提供此操作');
  });
}
