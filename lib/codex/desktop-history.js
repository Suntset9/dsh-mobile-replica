import { uuid } from '../../public/protocol.js';
import { HttpError } from '../store.js';
import { lstat, readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { activityRow, recordTurnActivity } from './activity.js';

const prefix = 'session-codex-';
export const isDesktopChat = (id) => typeof id === 'string' && id.startsWith(prefix) && uuid.test(id.slice(prefix.length));
const scope = { currentAccountOnly: true, sourceKinds: ['cli', 'vscode', 'appServer'], modelProviders: [] };

export async function* pages(rpc, method, params, onPage) {
  const cursors = new Set();
  let cursor;
  do {
    const result = await rpc.call(method, { ...params, ...(cursor ? { cursor } : {}) });
    onPage?.(result);
    yield* result.data;
    cursor = result.nextCursor;
    if (cursor && cursors.has(cursor)) throw new HttpError(502, 'Codex 返回了重复的历史分页位置');
    cursors.add(cursor);
  } while (cursor);
}

function contains(root, path) {
  const rel = relative(root, path);
  return !rel || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
}

// A Codex worktree's cwd may be outside all three roots of its desktop project.
// Compare its gitfile to registered roots without running Git or following a path from that file.
function singleProject(roots) {
  const primary = roots.filter(root => root.primary);
  const candidates = new Set((primary.length ? primary : roots).map(root => root.project));
  if (candidates.size === 1) return candidates.values().next().value;
}

export async function projectFor(chat, projects, membership) {
  const threadId = chat.threadId || (isDesktopChat(chat.id) ? chat.id.slice(prefix.length) : undefined);
  if (threadId && membership) {
    const assigned = membership(threadId, projects);
    if (assigned !== undefined) return assigned || undefined;
  }
  if (chat.projectId) return projects.find(p => p.id === chat.projectId);
  if (!chat.cwd || !isAbsolute(chat.cwd)) return;
  const roots = projects.flatMap(project => project.roots.map(({path}, i) => ({path:resolve(path), project, primary:i === 0})))
    .sort((a,b) => b.path.length - a.path.length);
  const direct = roots.filter(root => contains(root.path, chat.cwd));
  if (direct.length) return singleProject(direct.filter(root => relative(direct[0].path, root.path) === ''));
  for (let dir = chat.cwd; dir !== dirname(dir); dir = dirname(dir)) {
    const path = join(dir, '.git');
    const stat = await lstat(path).catch(() => null);
    if (!stat) continue;
    if (!stat.isFile() || stat.size > 4096) return;
    const data = await readFile(path, 'utf8').catch(() => '');
    const link = /^gitdir: (.+)$/m.exec(data);
    if (link) {
      const parent = dirname(resolve(dir, link[1].trim()));
      return singleProject(roots.filter(root => relative(join(root.path, '.git', 'worktrees'), parent) === ''));
    }
    return;
  }
}

export function desktopHistory(rpc, ownedNativeIds, parents=new Map()) {
  // Cursors locate older pages without replaying a long chat on every scroll.
  // Remember only opaque positions, never native item payloads.
  const cursors = new Map();
  let supportsTimeline = true;
  async function timeline(record, {limit = 80, beforeSeq, throughSeq} = {}) {
    if (!supportsTimeline) return;
    const key = position => record.id + '/' + position;
    let cursor = cursors.get(key(beforeSeq));
    const seen = new Set(), messages = [], turns = new Map();
    let newest = throughSeq, running, latestTurn;
    try {
      do {
        if (seen.has(cursor)) throw new HttpError(502, 'Codex 返回了重复的时间线位置');
        seen.add(cursor);
        const result = await rpc.call('thread/timeline/list', {
          threadId: record.id.slice(prefix.length), limit: Math.min(100, Math.max(16, limit + 1)), ...(cursor ? {cursor} : {}),
        });
        for (let i = result.data.length - 1; i >= 0; i--) {
          const entry = result.data[i];
          newest ??= entry.position;
          if (beforeSeq !== undefined && entry.position >= beforeSeq) continue;
          if (entry.position > newest) continue;
          if (running === undefined && !beforeSeq && entry.type !== 'realtime') {
            running = entry.type !== 'turnCompleted' && entry.item?.phase !== 'final_answer';
            latestTurn = entry.turnId;
          }
          if (entry.type === 'turnStarted' || entry.type === 'turnCompleted')
            recordTurnActivity(turns, entry, entry.type === 'turnStarted' ? 'inProgress' : entry.status || 'completed');
          if (entry.type !== 'item') continue;
          const row = activityRow(entry.item, false, record.id.slice(prefix.length), entry.turnId);
          if (!row) continue;
          if (messages.length === limit) {
            // Restart this native page if it also contains older visible rows.
            if (cursors.size >= 256) cursors.delete(cursors.keys().next().value);
            cursors.set(key(messages.at(-1).seq), cursor);
            return finish(true);
          }
          messages.push({seq:entry.position, part:0, turnId:entry.turnId, itemId:entry.item.id, ...row, at:entry.item.completedAtMs || entry.item.startedAtMs || 0});
        }
        cursor = result.nextCursor;
      } while (cursor);
      return finish(false);
    } catch (error) {
      if (error.rpcCode === -32601) supportsTimeline = false;
      else if (!/timeline.*not supported|not supported.*timeline/i.test(error.message)) throw error;
    }
    function finish(hasMore) {
      messages.reverse();
      const busy = !!running && !record.archived;
      return {messages, beforeSeq:messages[0]?.seq ?? 0, cursor:newest ?? -1, hasMore, busy,
        activeTurnId:busy ? latestTurn : null, turnActivity:[...turns.values()]};
    }
  }
  async function list(includedId,ownedMeta) {
    const owned = ownedNativeIds();
    const found = new Map();
    for (const archived of [false, true]) {
      const params = { ...scope, archived, sortKey: 'updated_at', limit: 100 };
      if (includedId) params.includedThreadIds = [includedId];
      let states;
      for await (const t of pages(rpc, 'thread/list', params,page=>{ states=page.readStates; })) {
        if (!uuid.test(t.id) || (includedId && t.id !== includedId) ||
            t.ephemeral || t.parentThreadId || t.attachedToThreadId || !scope.sourceKinds.includes(t.source)) continue;
        if (owned.has(t.id)) {
          ownedMeta?.set(owned.get(t.id), {
            projectId:t.projectId,
            ...(states?.[t.id] ? {nativeUnread:!!states[t.id].firstUnread} : {}),
            ...(t.section ? {section:t.section, pinned:t.section.name === 'Pinned'} : {}),
          });
          continue;
        }
        const name = t.name?.trim() || t.preview?.trim();
        if (!name) continue;
        const id = prefix + t.id;
        const updatedAt = t.updatedAt * 1000;
        if (found.has(id) && found.get(id).updatedAt >= updatedAt) continue;
        found.set(id, {
          id, title: Array.from(name.replace(/\s+/g, ' ')).slice(0, 160).join(''), cwd: t.cwd,
          createdAt: t.createdAt * 1000, updatedAt, running: t.status?.type === 'active', archived,
          projectId: t.projectId, ...(states?.[t.id] ? {nativeUnread:!!states[t.id].firstUnread} : {}),
          ...(t.section && t.section.name!=='Pinned' ? {section:t.section} : {}), pinned: t.section?.name === 'Pinned', desktop: true, readOnly: archived,
          model: t.model, effort: t.reasoningEffort, historyMode: t.historyMode,
        });
      }
      if (includedId && found.size) break;
    }
    return found;
  }
  return {
    timeline,
    async recent() {
      const {data}=await rpc.call('thread/list',{...scope,archived:false,sortKey:'updated_at',limit:50});
      const owned=ownedNativeIds();
      return data
        .filter(t=>uuid.test(t.id) && !t.ephemeral && !t.parentThreadId && !t.attachedToThreadId && scope.sourceKinds.includes(t.source))
        .map(t=>({...t, mobileAlias:owned.get?.(t.id)}));
    },
    async list(ownedMeta) { return [...(await list(undefined,ownedMeta)).values()]; },
    async projects() {
      const result = [];
      for await (const p of pages(rpc, 'project/list', { limit: 100, sortKey: 'position' })) {
        const roots = p.roots.filter(r => typeof r.path === 'string' && isAbsolute(r.path));
        if (roots.length) result.push({id:p.id, name:p.name, roots, desktopId:p.metadata?.['codex.localProjectId']});
      }
      return result;
    },
    async get(id) {
      // Recheck account visibility even on a cold deep link or after an account switch.
      const row = (await list(id.slice(prefix.length))).get(id);
      if(!row && parents.has(id)) {
        const parent=parents.get(id), child=id.slice(prefix.length);
        const owned=ownedNativeIds();
        const parentVisible=owned.has(parent) || (await list(parent)).has(prefix+parent);
        if(parentVisible) {
          for await(const t of pages(rpc,'thread/list',{attachedToThreadId:parent,currentAccountOnly:true,limit:100})) {
            if(t.id===child && t.attachedToThreadId===parent) return {id,title:t.name || t.preview || '侧边聊天',cwd:t.cwd,desktop:true,
              updatedAt:t.updatedAt*1000,projectId:t.projectId,running:t.status?.type==='active',historyMode:t.historyMode,model:t.model,effort:t.reasoningEffort};
          }
        }
      }
      if (!row) throw new HttpError(404, '当前 Codex 账号中没有这条桌面会话');
      return row;
    },
    async *turns(record, itemsView = 'summary') {
      const threadId = record.id.slice(prefix.length);
      if (record.historyMode !== 'legacy') {
        try {
          yield* pages(rpc, 'thread/turns/list', { threadId, limit: 24, sortDirection: 'asc', itemsView });
          return;
        } catch (error) {
          if (error.rpcCode !== -32601 && !/list_turns is not supported/i.test(error.message)) throw error;
        }
      }
      const { thread } = await rpc.call('thread/read', { threadId, includeTurns: true });
      yield* thread.turns;
    },
  };
}
