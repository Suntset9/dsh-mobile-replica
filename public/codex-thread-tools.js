import { ask } from './text-input.js';

export function conversationTools({ sheet, scoped, chat, refresh, notice, openSide, chooseSkill }) {
  const row = (label, run, hint) => ({ label, run, hint });
  async function terminals(call, editable) {
    const { items } = await call('codex/terminals');
    const rows = items.map((t) =>
      row(
        t.command,
        () =>
          sheet('后台终端', [
            { label: t.command, hint: t.cwd },
            ...(editable
              ? [
                  row('终止这个进程', () =>
                    sheet('终止这个后台进程？', [
                      row(
                        '确认终止',
                        async () => {
                          await call('codex/terminate', { processId: t.processId, itemId: t.itemId });
                          await terminals(call, editable);
                        },
                        t.command,
                      ),
                    ]),
                  ),
                ]
              : []),
          ]),
        [
          t.cwd,
          t.cpuPercent != null ? 'CPU ' + t.cpuPercent + '%' : '',
          t.rssKb != null ? Math.round(t.rssKb / 1024) + ' MiB' : '',
        ]
          .filter(Boolean)
          .join(' · '),
      ),
    );
    if (!rows.length) rows.push({ label: '这条会话没有后台终端' });
    rows.push(row('刷新', () => terminals(call, editable)));
    sheet('后台终端', rows);
  }
  async function sections(call, editable) {
    const { items } = await call('codex/sections');
    const write = async (kind, data) => {
      await call('codex/section', { kind, ...data });
      await refresh();
      notice('分组已更新');
    };
    const entries = items.map((s) =>
      row(s.name, () =>
        sheet(s.name, [
          row('移入当前会话', () => write('move', { sectionId: s.id })),
          row('重命名分组', async () => {
            const name = await ask('分组名称', s.name);
            if (name) await write('rename', { sectionId: s.id, name });
          }),
          row('删除分组', () =>
            sheet('删除「' + s.name + '」分组？', [
              row('删除分组', () => write('delete', { sectionId: s.id }), '会话仍保存在原项目中'),
            ]),
          ),
        ]),
      ),
    );
    if (editable)
      entries.push(
        row('新建分组', async () => {
          const name = await ask('分组名称');
          if (name) {
            await write('create', { name });
            await sections(call, true);
          }
        }),
        row('把当前会话移出分组', () => write('move', { sectionId: null })),
      );
    sheet('桌面分组', editable ? entries : items.map((s) => ({ label: s.name })));
  }
  async function children() {
    const c = chat();
    if (!c) return;
    const call = scoped(c.id),
      { items } = await call('codex/children');
    async function detail(t, cursor) {
      const page = await call('codex/child', { relation: t.relation, child: t.id, cursor });
      const rows = page.items.map((r) => ({
        label: r.text || r.name,
        hint: { user: '你', assistant: 'Codex', tool: '工具', thinking: '思考摘要' }[r.role],
      }));
      rows.push(row('刷新进度', () => detail(t)));
      if (page.next) rows.push(row('更早的记录', () => detail(t, page.next)));
      sheet(t.title, rows);
    }
    const rows = items.map((t) =>
      row(
        t.title,
        async () => {
          if (t.relation !== 'side') return detail(t);
          const access = await call('device/access');
          if (!['standard', 'full'].includes(access.tier) || c.archived) return detail(t);
          const result = await call('codex/side-open', { child: t.id });
          if (result.pending)
            return sheet('侧边聊天待继续', [
              { label: result.text || '附件消息' },
              ...(!result.uncertain
                ? [
                    row('继续转移消息', async () =>
                      openSide(
                        (await call('codex/side-open', { child: t.id, resume: true })).session,
                        t.title,
                        c,
                      ),
                    ),
                  ]
                : []),
              row('打开侧边聊天', () => openSide(result.session, t.title, c)),
            ]);
          openSide(result.session, t.title, c);
        },
        [
          t.relation === 'side' ? '侧边聊天' : '子任务',
          t.role,
          { active: '运行中', idle: '空闲', notLoaded: '已保存' }[t.status] || t.status,
        ]
          .filter(Boolean)
          .join(' · '),
      ),
    );
    if (!rows.length) rows.push({ label: '这条会话还没有侧边聊天或子任务' });
    rows.push(row('刷新', children));
    sheet('侧边聊天与子任务', rows);
  }
  async function skills(call) {
    const { items } = await call('codex/skills');
    sheet(
      '选择工作区技能',
      items.length
        ? items.map((s) => row(s.name, () => chooseSkill(s), s.description))
        : [{ label: '此工作区没有可用技能' }],
    );
  }
  return { terminals, sections, children, skills };
}
