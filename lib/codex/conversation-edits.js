import { readNativeItem } from './mobile-actions.js';
import { readCodexImage } from './images.js';
import { join } from 'node:path';
import { HttpError, readStoredJson, saveStoredJson } from '../store.js';
import { pages } from './desktop-history.js';
import { nativeQueue, queueRevision } from './queue.js';
import { uuid } from '../../public/protocol.js';

const conflict = (message) => new HttpError(409, message);
async function turnInputs(client, threadId, turnId) {
  const inputs = [];
  try {
    for await (const { item } of pages(client, 'thread/items/list', {
      threadId,
      turnId,
      sortDirection: 'asc',
      limit: 80,
    }))
      if (item.type === 'userMessage') inputs.push(item);
    return inputs;
  } catch (error) {
    if (error.rpcCode !== -32601 && !/not supported|legacy/i.test(error.message)) throw error;
    const { thread } = await client.call('thread/read', { threadId, includeTurns: true });
    return (
      thread.turns.find((t) => t.id === turnId)?.items.filter((i) => i.type === 'userMessage') || []
    );
  }
}
async function delivered(client, threadId, messageId) {
  for await (const { item } of pages(client, 'thread/items/list', {
    threadId,
    sortDirection: 'desc',
    limit: 80,
  }))
    if (item.type === 'userMessage' && item.clientId === messageId) return true;
  return false;
}
async function originalInput(client, threadId, turnId, itemId) {
  if (!turnId || !itemId) throw new HttpError(400, '请选择一条历史消息');
  const users = await turnInputs(client, threadId, turnId);
  const user = users.find(i => i.id === itemId);
  if (user) return user;
  const answer = await readNativeItem(client, threadId, turnId, itemId);
  if (answer?.type !== 'agentMessage' || answer.phase === 'commentary' || answer.delivery === 'async' || answer.questions?.length)
    throw conflict('请选择这轮的原消息或最终回复');
  if (!users[0]) throw conflict('找不到这轮的原始输入');
  return users[0];
}
// Persist native ownership changes before the next mutation. Retries use the same operation
// and message IDs, even if the browser loses the response partway through a transfer.
export function conversationEdits(root, drafts) {
  const file = join(root, 'codex-conversation-edits.json');
  const records = new Map(Object.entries(readStoredJson(file) || {})),
    active = new Map();
  const save = () => saveStoredJson(file, Object.fromEntries(records));
  const run = (key, work) => {
    if (!active.has(key))
      active.set(
        key,
        Promise.resolve()
          .then(work)
          .finally(() => active.delete(key)),
      );
    return active.get(key);
  };
  function register(key, record) {
    for (const [id, r] of records) if (r.done && Date.now() - r.done > 7 * 86400000) records.delete(id);
    records.set(key, record);
    save();
    return record;
  }
  async function edit(client, threadId, cwd, d, reset) {
    const { turnId, itemId, kind, device, requestId } = d;
    if (!uuid.test(requestId || '') || !['fork', 'revert'].includes(kind) || !turnId || !itemId)
      throw new HttpError(400, '请选择要编辑的消息');
    const key = JSON.stringify([device, requestId]);
    return run(key, async () => {
      let op = records.get(key);
      if (
        op &&
        (op.threadId !== threadId || op.turnId !== turnId || op.itemId !== itemId || op.kind !== kind)
      )
        throw conflict('编辑请求已变更');
      if (op?.done && d.targetOnly === true) return {threadId:op.target};
      if (!op) {
        const user = await originalInput(client, threadId, turnId, itemId);
        const snapshot = await drafts.capture(
          threadId,
          { device, draftId: requestId, revision: turnId },
          itemId,
          { clientUserMessageId: user.clientId, input: user.content },
          cwd,
          (index) =>
            readCodexImage(client, threadId, { turnId, itemId: user.id, index }, cwd).catch((error) => {
              if (error.status !== 404) throw error;
            }),
        );
        op = register(key, { threadId, turnId, itemId, kind, snapshot });
      }
      if (!op.target) {
        if (kind === 'fork') {
          if (op.forking) throw conflict('分支创建结果待核对，请查看最近会话后再编辑');
          op.forking = true;
          save();
          try {
            const { thread } = await client.call('thread/fork', {
              threadId,
              beforeTurnId: turnId,
              excludeTurns: true,
            });
            op.target = thread.id;
          } catch (e) {
            if (e.rpcCode !== undefined) {
              delete op.forking;
              save();
            }
            throw e;
          }
          save();
        } else {
          const { thread } = await client.call('thread/resume', { threadId, excludeTurns: true });
          if (thread.historyMode === 'legacy')
            throw conflict('这条旧格式会话支持在新分支中编辑。原地回退需要分页历史。');
          if (thread.status?.type !== 'idle' || (await nativeQueue(client, threadId)).length)
            throw conflict('请等当前轮次和队列结束后再回退');
          if (op.changing) {
            const turns = await client.call('thread/turns/list', {
              threadId,
              limit: 1,
              sortDirection: 'desc',
              itemsView: 'notLoaded',
            });
            if ((turns.data[0]?.id || null) !== op.previous)
              throw conflict('回退结果待核对，请重新打开会话');
          } else {
            if (d.expectedLastTurnId) {
              const latest = await client.call('thread/turns/list', {threadId,limit:1,sortDirection:'desc',itemsView:'notLoaded'});
              if (latest.data[0]?.id !== d.expectedLastTurnId) throw conflict('会话已有新消息，请重新选择要回退的位置');
            }
            let previous = null,
              found = false;
            for await (const t of pages(client, 'thread/turns/list', {
              threadId,
              limit: 64,
              sortDirection: 'asc',
              itemsView: 'notLoaded',
            })) {
              if (t.id === turnId) {
                found = true;
                break;
              }
              previous = t.id;
            }
            if (!found) throw conflict('这轮会话已改变');
            op.previous = previous;
            op.changing = true;
            save();
            try {
              await client.call('thread/revert', { threadId, beforeTurnId: turnId });
            } catch (e) {
              if (e.rpcCode !== undefined) {
                delete op.changing;
                save();
              }
              throw e;
            }
          }
          op.target = threadId;
          save();
          reset?.();
        }
      }
      let ready = drafts.find(op.target, device, requestId);
      if (!ready?.ready) {
        if (!op.snapshot) throw conflict('编辑草稿已结束');
        drafts.confirm(op.target, { device, draftId: requestId }, op.snapshot);
        if (threadId !== op.target) drafts.discard(threadId, device, requestId);
        ready = op.snapshot;
      }
      delete op.snapshot;
      op.done = Date.now();
      save();
      return d.targetOnly === true ? {threadId:op.target} : { threadId: op.target, id: requestId, row: itemId, ...drafts.view(ready) };
    });
  }
  async function transfer(client, threadId, id, revision) {
    const key = JSON.stringify(['side', threadId, id]);
    return run(key, async () => {
      let op = records.get(key);
      if (op && op.revision !== revision) throw conflict('排队消息已改变');
      if (!op) {
        const row = (await nativeQueue(client, threadId)).find((r) => r.id === id);
        if (!row || queueRevision(row) !== revision) throw conflict('排队消息已被处理或修改');
        const last = (
          await client.call('thread/turns/list', {
            threadId,
            sortDirection: 'desc',
            limit: 2,
            itemsView: 'notLoaded',
          })
        ).data;
        const finished = last.find((t) => t.status !== 'inProgress');
        op = register(key, {
          threadId,
          id,
          revision,
          row,
          stage: 'forking',
          anchor: finished ? { lastTurnId: finished.id } : last[0] ? { beforeTurnId: last[0].id } : {},
        });
        try {
          const { thread } = await client.call('thread/fork', {
            threadId,
            attachToSource: true,
            excludeTurns: true,
            ...op.anchor,
          });
          op.target = thread.id;
          op.stage = 'queued';
          save();
        } catch (error) {
          if (error.rpcCode !== undefined) {
            records.delete(key);
            save();
          }
          if (/paginated parent/i.test(error.message))
            throw conflict(
              '原生侧边聊天需要分页历史。这条旧会话可从消息菜单复制出分支，排队消息仍在原处。',
            );
          throw error;
        }
      } else if (op.stage === 'forking') throw conflict('侧边聊天的创建结果待确认，原消息仍在队列中');
      if (op.stage === 'queued') {
        const row = (await nativeQueue(client, threadId)).find((r) => r.id === id);
        if (!row || queueRevision(row) !== revision) throw conflict('排队消息已在主会话处理或修改');
        op.stage = 'removing';
        save();
        try {
          const { deleted } = await client.call('thread/queue/delete', {
            threadId,
            queuedSubmissionId: id,
          });
          if (!deleted) {
            op.stage = 'queued';
            save();
            throw conflict('主会话已取走这条排队消息');
          }
        } catch (e) {
          if (e.rpcCode !== undefined) {
            op.stage = 'queued';
            save();
          }
          throw e;
        }
        op.stage = 'removed';
        save();
      } else if (op.stage === 'removing') {
        if ((await nativeQueue(client, threadId)).some((r) => r.id === id)) {
          op.stage = 'queued';
          save();
          throw conflict('移出队列未完成，请重试');
        }
        // No affirmative delete receipt. Never replay in the child with an uncertain parent.
        throw conflict('原队列取走结果待核对。可在侧边聊天查看原消息后手动继续');
      }
      if (!op.done) {
        const target = op.target,
          row = op.row;
        await client.call('thread/resume', { threadId: target, excludeTurns: true });
        if (op.stage === 'starting') {
          if (!(await delivered(client, target, row.clientUserMessageId)))
            throw conflict('侧边聊天正在核对投递，请稍后刷新');
        } else {
          op.stage = 'starting';
          save();
          try {
            await client.call('turn/start', {
              threadId: target,
              input: row.input,
              clientUserMessageId: row.clientUserMessageId,
              ...(row.responsesapiClientMetadata
                ? { responsesapiClientMetadata: row.responsesapiClientMetadata }
                : {}),
            });
          } catch (error) {
            if (error.rpcCode !== undefined) {
              op.stage = 'removed';
              save();
            }
            throw error;
          }
        }
        op.done = Date.now();
        delete op.row;
        save();
      }
      return { threadId: op.target };
    });
  }
  return {
    async preview(client, threadId, {turnId,itemId}) {
      const user = await originalInput(client, threadId, turnId, itemId);
      const {thread} = await client.call('thread/read', {threadId,includeTurns:false});
      let lastTurn;
      if (thread.historyMode === 'paginated' && thread.status?.type === 'idle' && !(await nativeQueue(client,threadId)).length)
        lastTurn = (await client.call('thread/turns/list',{threadId,limit:1,sortDirection:'desc',itemsView:'notLoaded'})).data[0]?.id;
      return { ...drafts.view({row:{input:user.content}}), ...(lastTurn ? {lastTurn} : {}) };
    },
    edit,
    transfer,
    pending(threadId, target) {
      return [...records.values()].find(
        (op) => op.threadId === threadId && op.target === target && op.stage && !op.done,
      );
    },
  };
}
