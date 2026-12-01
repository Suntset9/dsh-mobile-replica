import { createHash } from 'node:crypto';
import { HttpError } from '../store.js';
import { pages } from './desktop-history.js';
import { activityRow } from './activity.js';

export const threadAccess = {
  'codex/terminals': 'readonly',
  'codex/terminate': 'standard',
  'codex/children': 'readonly',
  'codex/side-open': 'standard',
  'codex/side-transfer': 'standard',
  'codex/child': 'readonly',
  'codex/sections': 'readonly',
  'codex/section': 'standard',
  'codex/read-state': 'readonly',
  'codex/skills': 'readonly',
  'codex/history-edit': 'standard',
  'codex/history-draft': 'standard',
};

export async function skillCatalog(client, cwd) {
  const { data } = await client.call('skills/list', { cwds: [cwd] });
  return (data.find((entry) => entry.cwd === cwd)?.skills || [])
    .filter((s) => s.enabled)
    .map((s) => ({
      key: createHash('sha256').update(s.path).digest('hex'),
      path: s.path,
      name: s.name,
      description: String(s.shortDescription || s.description || '').slice(0, 400),
    }));
}
export async function selectedSkills(client, cwd, keys) {
  if (!keys?.length) return [];
  const catalog = await skillCatalog(client, cwd);
  return keys.map((key) => {
    const s = catalog.find((s) => s.key === key);
    if (!s) throw new HttpError(409, '这个工作区的技能已改变，请重新选择');
    return { type: 'skill', name: s.name, path: s.path };
  });
}

export async function nativeReadState(client, threadId, archived = false) {
  const { readState } = await client.call('thread/read', { threadId, includeTurns: false });
  return readState;
}
export async function markNativeRead(client, threadId, read, archived) {
  const state = await nativeReadState(client, threadId, archived);
  if (!state) return { supported: false };
  if (!!state.firstUnread === read) {
    return client.call('thread/readState/update', {
      threadId,
      expectedRevision: state.revision,
      operation: { type: read ? 'read' : 'unread' },
    });
  }
  return { readState: state };
}

async function sections(client) {
  const items = [];
  for await (const s of pages(client, 'threadSection/list', { limit: 100 }))
    if (s.name !== 'Pinned') items.push({ id: s.id, name: s.name });
  return items;
}
async function children(client, threadId, relation) {
  const query =
    relation === 'side'
      ? { attachedToThreadId: threadId }
      : {
          ancestorThreadId: threadId,
          sourceKinds: [
            'cli',
            'vscode',
            'appServer',
            'subAgent',
            'subAgentThreadSpawn',
            'subAgentReview',
            'subAgentCompact',
            'subAgentOther',
          ],
        };
  const result = [];
  for await (const t of pages(client, 'thread/list', {
    ...query,
    archived: false,
    currentAccountOnly: true,
    limit: 100,
  })) {
    if (relation === 'side' ? t.attachedToThreadId !== threadId : !t.parentThreadId) continue;
    result.push({
      id: t.id,
      title: t.name || t.agentNickname || t.preview?.slice(0, 100) || '侧边聊天',
      role: t.agentRole,
      status: t.status?.type,
      relation,
    });
  }
  return result;
}
export async function threadTool(action, d, { rpc, threadId, cwd, archived, owner, readOwner }) {
  if (action === 'codex/skills')
    return { items: (await skillCatalog(rpc, cwd)).map(({ path, ...s }) => s) };
  if (action === 'codex/read-state') {
    if (typeof d.read !== 'boolean') throw new HttpError(400, '请选择已读或未读');
    return markNativeRead(rpc, threadId, d.read, archived);
  }
  if (action === 'codex/sections') return { items: await sections(rpc) };
  if (action === 'codex/section') {
    const list = await sections(rpc),
      s = list.find((s) => s.id === d.sectionId);
    if (d.kind === 'create' || d.kind === 'rename') {
      if (
        typeof d.name !== 'string' ||
        !d.name.trim() ||
        d.name.trim().length > 120 ||
        d.name.trim() === 'Pinned'
      )
        throw new HttpError(400, '分组名无效');
      if (d.kind === 'create') return rpc.call('threadSection/create', { name: d.name.trim() });
      if (s) return rpc.call('threadSection/update', { sectionId: s.id, name: d.name.trim() });
    }
    if (d.kind === 'delete' && s) return rpc.call('threadSection/delete', { sectionId: s.id });
    if (d.kind === 'move' && (s || d.sectionId === null))
      return rpc.call('thread/section/move', { threadId, sectionId: s?.id || null });
    throw new HttpError(409, '分组已改变');
  }
  if (action === 'codex/terminals' || action === 'codex/terminate') {
    const list = async (client) => {
      const result = [];
      for await (const t of pages(client, 'thread/backgroundTerminals/list', { threadId, limit: 100 })) {
        result.push({
          itemId: t.itemId,
          processId: t.processId,
          command: t.command,
          cwd: t.cwd,
          cpuPercent: t.cpuPercent,
          rssKb: t.rssKb === null ? null : Number(t.rssKb),
        });
      }
      return result;
    };
    if (action === 'codex/terminals')
      return { items: readOwner ? await readOwner(list) : await list(rpc) };
    return owner(async (client) => {
      if (!(await list(client)).some((t) => t.processId === d.processId && t.itemId === d.itemId))
        throw new HttpError(409, '这个后台终端已结束');
      return client.call('thread/backgroundTerminals/terminate', { threadId, processId: d.processId });
    });
  }
  if (action === 'codex/children') {
    const [side, agents] = await Promise.all([
      children(rpc, threadId, 'side'),
      children(rpc, threadId, 'agent'),
    ]);
    return { items: [...side, ...agents] };
  }
  if (action === 'codex/child') {
    const relation = d.relation === 'side' ? 'side' : 'agent';
    if (!(await children(rpc, threadId, relation)).some((t) => t.id === d.child))
      throw new HttpError(404, '此子会话不属于当前会话');
    const turns = await rpc.call('thread/turns/list', {
      threadId: d.child,
      sortDirection: 'desc',
      itemsView: 'full',
      limit: 8,
      ...(d.cursor ? { cursor: d.cursor } : {}),
    });
    return {
      items: turns.data
        .slice()
        .reverse()
        .flatMap((t) =>
          t.items
            .map((i) => activityRow(i))
            .filter(Boolean)
            .map(({ role, text, name, phase }) => ({ role, text: text?.slice(0, 16000), name, phase })),
        ),
      next: turns.nextCursor,
    };
  }
}
