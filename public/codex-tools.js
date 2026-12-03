import { conversationTools } from './codex-thread-tools.js';
import { ask } from './text-input.js';

const statusLabel = {
  pending: '待处理',
  inProgress: '进行中',
  completed: '已完成',
  active: '进行中',
  paused: '已暂停',
  complete: '已完成',
};
const count = (n) => Number(n || 0).toLocaleString();
const row = (label, run, hint) => ({ label, run, hint });

export function codexTools({ client, chat, sheet, onSheet, refresh, projects, notice, findItem,openSide,chooseSkill,queueMode }) {
  const supported = (action) => client.allows?.(action) !== false && client.info?.capabilities?.codexActions?.includes(action);
  function scoped(session) {
    const host = client.device;
    return async (action, data = {}) => {
      if (client.device !== host || chat()?.id !== session) throw new Error('会话已切换');
      const result = await onSheet(client.call(action, { session, ...data }));
      if (client.device !== host || chat()?.id !== session) throw new Error('会话已切换');
      return result;
    };
  }
  function display(title, body) {
    sheet(title, []);
    const pre = document.createElement('pre');
    pre.className = 'codex-detail';
    pre.textContent = body;
    document.getElementById('sheet-list').replaceChildren(pre);
  }
  async function progress(call) {
    const result = await call('codex/progress');
    const items = [];
    if (result.usage) {
      const { last, total, modelContextWindow } = result.usage;
      if (total)
        items.push({
          label: '累计用量',
          hint: count(total.totalTokens) + ' tokens · 缓存输入 ' + count(total.cachedInputTokens),
        });
      if (last)
        items.push({
          label: '本轮上下文',
          hint:
            count(last.totalTokens) +
            (modelContextWindow ? ' / ' + count(modelContextWindow) : '') +
            ' tokens',
        });
    }
    const patch = async (turnId, path) => {
      const result = await call('codex/progress', { turnId, path });
      display(
        path || '整轮改动',
        (result.diff || '此轮没有保存的补丁') + (result.truncated ? '\n… 已达到预览上限' : '')
      );
    };
    for (const turn of result.turns) {
      const group = '轮次 ' + turn.id.slice(-8);
      for (const step of turn.steps)
        items.push({ group, label: step.step, hint: statusLabel[step.status] || step.status });
      if (turn.hasDiff) items.push({ group, ...row('查看整轮改动', () => patch(turn.id)) });
      for (const f of turn.files) {
        const kind = { add: '新增', delete: '删除', update: '修改' }[f.kind] || '改动';
        items.push({
          group,
          ...row(f.path, () => patch(turn.id, f.path), kind + ' · +' + f.added + ' −' + f.removed),
        });
      }
    }
    sheet('进度与改动', items.length ? items : [{ label: '此会话还没有可显示的计划、改动或用量' }]);
  }
  async function matches(session, query, cursor) {
    const call = scoped(session);
    query ??= await ask('搜索这条会话');
    if (!query) return;
    const page = await call('codex/occurrences', { query, cursor });
    const items = page.items.map((hit) =>
      row(hit.snippet, async () => {
        if (await findItem(hit.itemId)) return;
        const item = await call('codex/item', hit);
        sheet('会话中的匹配消息', [
          row('在会话中定位', async () => {
            if (!(await findItem(hit.itemId, true))) notice('这条消息已离开当前会话历史');
          }),
        ]);
        const pre = document.createElement('pre');
        pre.className = 'codex-detail';
        pre.textContent = item.text || hit.snippet;
        document.getElementById('sheet-list').prepend(pre);
      })
    );
    if (page.next) items.push(row('更多匹配', () => matches(session, query, page.next)));
    sheet('搜索「' + query + '」', items.length ? items : [{ label: '没有匹配的消息' }]);
  }
  async function showGoal(call, editable) {
    const { goal } = await call('goal/get');
    async function write(action, data) {
      await call(action, data);
      await showGoal(call, editable);
    }
    async function edit() {
      const objective = await ask('会话目标', goal?.objective, true);
      if (!objective) return;
      const budget = await ask('Token 预算（留空为不限）', goal?.tokenBudget ?? '');
      if (budget === undefined) return;
      if (budget && (!Number.isSafeInteger(Number(budget)) || Number(budget) < 1))
        throw new Error('请输入正整数');
      await write(goal ? 'goal/edit' : 'goal/create', {
        objective,
        tokenBudget: budget ? Number(budget) : null,
      });
    }
    const items = editable ? [row(goal ? '编辑目标' : '设定目标', edit)] : [];
    if (goal) {
      items.unshift({
        label: goal.objective,
        hint: [statusLabel[goal.status] || goal.status, count(goal.tokensUsed) + ' tokens'].join(' · '),
      });
      if (editable) {
        if (goal.status === 'active') items.push(row('暂停目标', () => write('goal/pause')));
        else items.push(row('继续目标', () => write('goal/resume')));
        if (goal.status !== 'complete') items.push(row('标记完成', () => write('goal/complete')));
        items.push(
          row('清除目标', () => sheet('清除这条会话的目标？', [row('确认清除', () => write('goal/clear'))]))
        );
      }
    }
    sheet('会话目标', items.length ? items : [{ label: '这条会话还没有目标' }]);
  }
  const extra=conversationTools({sheet,scoped,chat,refresh,notice,openSide,chooseSkill});
  async function menu() {
    const c = chat();
    if (!c || c.newChat) {
      notice('请先选择一条会话');
      return;
    }
    const call = scoped(c.id);
    const { tier } = await call('device/access');
    const items = [
      row('进度、文件改动与用量', () => progress(call)),
      row('搜索这条会话', () => matches(c.id)),
      row('会话目标', () => showGoal(call, tier === 'full' && !c.readOnly)),
    ];
    const editable=['standard','full'].includes(tier) && !c.readOnly;
    if(supported('codex/children')) items.push(row('侧边聊天与子任务',extra.children));
    if(supported('codex/terminals')) items.push(row('后台终端',()=>extra.terminals(call,editable)));
    if(supported('codex/sections')) items.push(row('桌面分组',()=>extra.sections(call,editable)));
    if(editable && supported('codex/skills')) items.push(row('添加技能',()=>extra.skills(call)));
    if(editable && supported('codex/side-transfer')) items.push(row('回复时发送消息',queueMode));
    if (!c.readOnly && (tier === 'full' || tier === 'standard'))
      items.push(
        row('协作模式', () =>
          sheet(
            '协作模式',
            [
              ['plan', '计划'],
              ['default', '执行'],
            ].map(([mode, label]) =>
              row(label, async () => {
                await call('codex/mode', { mode });
                notice('已切换到' + label + '模式');
              })
            )
          )
        ),
        row('压缩上下文', () =>
          sheet('压缩这条会话的上下文？', [
            row('开始压缩', async () => {
              await call('codex/compact');
              notice('Codex 已接收压缩请求');
            }),
          ])
        ),
        row('代码审查', () =>
          sheet('审查范围', [
            row('未提交的改动', async () => {
              await call('codex/review');
              notice('审查已开始');
            }),
            ...(supported('codex/skills') ? [row('指定提交',async()=>{
              const commit=await ask('提交 SHA');if(commit){await call('codex/review',{commit});notice('审查已开始');}
            }),row('自定义审查要求',async()=>{
              const instructions=await ask('审查要求','',true);if(instructions){await call('codex/review',{instructions});notice('审查已开始');}
            })]:[]),
            row('与基准分支比较', async () => {
              const branch = await ask('基准分支');
              if (branch) {
                await call('codex/review', { branch });
                notice('审查已开始');
              }
            }),
          ])
        )
      );
    sheet('Codex 会话工具', items);
  }
  function project(p) {
    const device = client.device;
    const change = async (action, data) => {
      if (device !== client.device) throw new Error('电脑已切换');
      await onSheet(client.call(action, { workspaceId: p.id, ...data }));
      if (device === client.device) {
        await refresh();
        notice('项目已更新');
      }
    };
    sheet(p.name, [
      row('重命名项目', async () => {
        const title = await ask('项目名称', p.name);
        if (title) await change('workspace/rename', { title });
      }),
      row(
        '编辑项目目录',
        async () => {
          const value = await ask('每行一个现有目录', p.roots.join('\n'), true);
          if (value)
            await change('codex/project-roots', {
              roots: value
                .split(/\r?\n/)
                .map((s) => s.trim())
                .filter(Boolean),
            });
        },
        p.roots.join(' · ')
      ),
      row('调整项目顺序', () =>
        sheet('移到哪个项目前面', [
          ...projects()
            .filter((q) => q.nativeProject && q.id !== p.id)
            .map((q) => row(q.name, () => change('workspace/reorder', { before: q.id }))),
          row('移到最后', () => change('workspace/reorder', {})),
        ])
      ),
    ]);
  }
  return { supported, menu, matches, project,children:extra.children,skills:()=>extra.skills((action)=>scoped(chat().id)(action,{draft:!!chat().newChat,workspace:chat().cwd})) };
}
