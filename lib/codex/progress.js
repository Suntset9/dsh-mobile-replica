import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { readStoredJson, saveStoredJson } from '../store.js';

const maxDiff = 64 * 1024;
const bounded = (text) => String(text || '').slice(0, maxDiff);

function lineChanges(diff, kind) {
  const lines = String(diff || '').split('\n');
  if (lines.at(-1) === '') lines.pop();
  let added = 0,
    removed = 0;
  if ((kind === 'add' || kind === 'delete') && !lines.some((s) => s.startsWith('@@ '))) {
    return { added: kind === 'add' ? lines.length : 0, removed: kind === 'delete' ? lines.length : 0 };
  }
  let hunk = false;
  for (const line of lines) {
    if (line.startsWith('@@ ')) hunk = true;
    else if (line.startsWith('+') && (hunk || !line.startsWith('+++ '))) added++;
    else if (line.startsWith('-') && (hunk || !line.startsWith('--- '))) removed++;
  }
  return { added, removed };
}

// Persist desktop notifications which the history protocol does not replay (plan updates,
// context usage and aggregate diffs). Native fileChange items can also restore older patches.
export function codexProgress(root, rpc) {
  const dir = join(root, 'codex-progress');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const files = new Map(),
    dirty = new Set();
  const path = (id) => join(dir, createHash('sha256').update(id).digest('hex') + '.json');
  const entry = (id) => {
    if (!files.has(id)) files.set(id, readStoredJson(path(id)) || { turns: [] });
    return files.get(id);
  };
  function flush() {
    for (const id of dirty) {
      saveStoredJson(path(id), files.get(id));
      dirty.delete(id);
    }
    if (files.size > 24)
      for (const id of files.keys()) {
        if (files.size <= 16) break;
        files.delete(id);
      }
  }
  let timer;
  function observe(method, p) {
    if (
      !p.threadId ||
      !p.turnId ||
      ![
        'thread/tokenUsage/updated',
        'turn/diff/updated',
        'turn/plan/updated',
        'item/fileChange/patchUpdated',
        'item/completed',
      ].includes(method)
    )
      return;
    if (method === 'item/completed' && p.item?.type !== 'fileChange') return;
    const data = entry(p.threadId);
    let turn = data.turns.find((t) => t.id === p.turnId);
    if (!turn) {
      turn = { id: p.turnId, files: [] };
      data.turns.push(turn);
      if (data.turns.length > 12) data.turns.shift();
    }
    if (method === 'thread/tokenUsage/updated') data.usage = p.tokenUsage;
    else if (method === 'turn/plan/updated') turn.steps = p.plan;
    else if (method === 'turn/diff/updated') {
      turn.diff = bounded(p.diff);
      turn.truncated = turn.diff.length < (p.diff || '').length;
    } else mergeChanges(turn, p.item?.changes || p.changes || []);
    dirty.add(p.threadId);
    if (!timer) {
      timer = setTimeout(() => {
        timer = null;
        flush();
      }, 400);
      timer.unref();
    }
  }
  function mergeChanges(turn, changes) {
    for (const change of changes) {
      if (typeof change.path !== 'string') continue;
      const at = turn.files.findIndex((f) => f.path === change.path);
      const remaining = 256 * 1024 - turn.files.reduce((n, f, i) => n + (i === at ? 0 : f.diff.length), 0);
      const diff = bounded(change.diff).slice(0, Math.max(0, remaining));
      const file = {
        path: change.path,
        kind: change.kind?.type,
        ...lineChanges(change.diff, change.kind?.type),
        diff,
        truncated: diff.length < (change.diff || '').length,
      };
      if (at >= 0) turn.files[at] = file;
      else if (turn.files.length < 64) turn.files.push(file);
    }
  }
  async function read(threadId, history = false, detail = {}) {
    const data = entry(threadId);
    const turns = structuredClone(data.turns);
    if (history) {
      let recent = [];
      try {
        recent = (
          await rpc.call('thread/turns/list', {
            threadId,
            sortDirection: 'desc',
            limit: 12,
            itemsView: 'full',
          })
        ).data;
      } catch (e) {
        if (e.rpcCode !== -32601 && !/legacy|not supported/i.test(e.message)) throw e;
        recent = (await rpc.call('thread/read', { threadId, includeTurns: true })).thread.turns
          .slice(-12)
          .reverse();
      }
      for (const native of recent) {
        let turn = turns.find((t) => t.id === native.id);
        if (!turn) {
          turn = { id: native.id, files: [] };
          turns.unshift(turn);
        }
        for (const item of native.items || [])
          if (item.type === 'fileChange') mergeChanges(turn, item.changes);
      }
    }
    if (detail.turnId) {
      const turn = turns.find((t) => t.id === detail.turnId);
      const file = detail.path && turn?.files.find((f) => f.path === detail.path);
      const diff = detail.path
        ? file?.diff
        : turn?.diff || turn?.files.map((f) => f.path + '\n' + f.diff).join('\n');
      const truncated = detail.path
        ? file?.truncated
        : turn?.diff
          ? turn.truncated
          : turn?.files.some((f) => f.truncated);
      return { diff: bounded(diff), truncated: !!truncated || (diff || '').length > maxDiff };
    }
    const u = data.usage,
      last = u?.last,
      total = u?.total;
    return {
      usage: u,
      turns: history
        ? turns
            .filter((t) => t.files.length || t.diff || t.steps?.length)
            .slice(-12)
            .reverse()
            .map((t) => ({
              id: t.id,
              steps: t.steps || [],
              hasDiff: !!(t.diff || t.files.length),
              files: t.files.map(({ path, kind, added, removed, diff }) => ({
                path,
                kind,
                ...(added == null ? lineChanges(diff, kind) : { added, removed }),
              })),
            }))
        : [],
      todos: turns.at(-1)?.steps || [],
      tokenUsage: total && {
        uncachedInputTokens: Math.max(0, total.inputTokens - total.cachedInputTokens),
        cacheReadTokens: total.cachedInputTokens,
        outputTokens: total.outputTokens,
      },
      contextPressure: last && { pressureTokens: last.totalTokens, contextWindow: u.modelContextWindow },
    };
  }
  return {
    observe,
    read,
    close() {
      clearTimeout(timer);
      flush();
    },
  };
}
