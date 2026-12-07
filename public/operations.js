import { textInput, ask } from './text-input.js';
import { showChild } from './child-view.js';
import { moreTools } from './more-tools.js';
import { zipFiles } from './archive.js';

const row = (label, run, hint) => ({ label, run, hint });
const localized = (v) => (typeof v === 'string' ? v : v?.zh || v?.['zh-CN'] || v?.en || '');
const showTime = (v) => (v ? new Date(v).toLocaleString() : '');
const leaf = (p) => p?.split('/').filter(Boolean).at(-1) || '文件';
const requiredSession = (c) => {
  if (!c?.id || c.newChat) throw new Error('请先打开一个已连接的会话');
  return c.id;
};
const blobType = (name) =>
  ({
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    pdf: 'application/pdf',
  })[name.split('.').at(-1)?.toLowerCase()] || 'application/octet-stream';
function download(blob, name) {
  const a = document.createElement('a'),
    href = URL.createObjectURL(blob);
  a.href = href;
  a.download = leaf(name);
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 60000);
}
import { reviewTools } from './review-tools.js';

export function operations({
  client,
  viewImage,
  chat,
  workspace,
  workspaces,
  sheet,
  onSheet,
  refresh,
  openChat,
  addWorkspace,
  openExtension,
  startWorktreeChat,
  openModes,
  canPickAgent,
  compose,
  notice,
  failed,
}) {
  const call = (name, data = {}) => onSheet(client.call(name, data));
  const forChat = (name, data = {}) => call(name, { session: requiredSession(chat()), ...data });
  let inspectionRevision = 0;
  const show = (title, body) => {
    inspectionRevision++;
    const dialog = document.getElementById('inspection'),
      pre = document.getElementById('inspection-text');
    document.getElementById('inspection-title').textContent = title;
    pre.textContent = typeof body === 'string' ? body : JSON.stringify(body, null, 2);
    if (!dialog.open) dialog.showModal();
  };
  document.getElementById('inspection-close').onclick = () => document.getElementById('inspection').close();
  const extra=moreTools({client,call,chat,workspace,sheet,show,notice,download,refresh,startWorktreeChat});
  const localImages = new Map();
  const inlineReads = new Map();
  const clearImages = () => {
    inlineReads.clear();
    for (const url of localImages.values()) URL.revokeObjectURL(url);
    localImages.clear();
  };
  async function fileBytes(path, cwd, budget = 32 * 1024 * 1024, session) {
    const owner = client.device;
    const chunks = [];
    let offset = 0,
      total;
    for (;;) {
      if (client.device !== owner || (session && chat()?.id !== session))
        throw new DOMException('会话已切换', 'AbortError');
      const page = await client.readFile(path, { workspace: cwd, offset, session });
      if (
        !Number.isSafeInteger(page.total) ||
        page.total > budget ||
        (total !== undefined && total !== page.total)
      )
        throw new Error('文件过大或在读取期间已改变');
      total = page.total;
      const chunk = Uint8Array.from(atob(page.data), (c) => c.charCodeAt(0));
      if (chunk.length !== page.bytes || (!chunk.length && !page.eof)) throw new Error('文件分片不完整');
      chunks.push(chunk);
      offset += chunk.length;
      if (page.eof) break;
    }
    if (offset !== total) throw new Error('文件未读完');
    const bytes = new Uint8Array(offset);
    let position = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, position);
      position += chunk.length;
    }
    return bytes;
  }
  async function preview(path, cwd) {
    const bytes = await fileBytes(path, cwd),
      name = leaf(path),
      type = blobType(name);
    if (type.startsWith('image/')) {
      const key = cwd + '/' + path;
      if (!localImages.has(key)) localImages.set(key, URL.createObjectURL(new Blob([bytes], { type })));
      viewImage(localImages.get(key), document.activeElement);
    } else if (/\.(?:md|txt|json|csv|js|mjs|ts|css|html|xml|ya?ml|py|log|diff|sh)$/i.test(path)) {
      show(
        name,
        new TextDecoder().decode(bytes.subarray(0, 200000)) +
          (bytes.length > 200000 ? '\n… 预览到此为止' : '')
      );
    } else download(new Blob([bytes], { type }), name);
  }
  async function inlineImage(path, cwd, session) {
    const key = JSON.stringify([session,cwd,path]);
    if (localImages.has(key)) return localImages.get(key);
    if (inlineReads.has(key)) return inlineReads.get(key);
    const task = fileBytes(path, cwd, 12 * 1024 * 1024, session).then(bytes => {
      if (inlineReads.get(key) !== task) throw new DOMException('会话已切换','AbortError');
      const url = URL.createObjectURL(new Blob([bytes], {type:blobType(path)}));
      localImages.set(key,url);
      return url;
    }).finally(() => {
      if (inlineReads.get(key) === task) inlineReads.delete(key);
    });
    inlineReads.set(key,task);
    return task;
  }
  function fileMenu(path, cwd, back) {
    sheet(leaf(path), [
      row('预览', () => preview(path, cwd)),
      row('下载', async () =>
        download(new Blob([await fileBytes(path, cwd)], { type: blobType(path) }), leaf(path))
      ),
      row('引用到对话', () => compose('@' + path + ' ')),
      ...(client.engine==='codex' ? [] : [row('重命名', async () => {
        const name = await ask('新文件名', leaf(path));
        if (name) {
          await call('file/rename', { workspace: cwd, path, name });
          await back();
        }
      }),
      row('删除文件', async () => {
        if (confirm('删除 ' + path + '？')) {
          await call('file/delete', { workspace: cwd, path });
          await back();
        }
      })]),
    ]);
  }
  async function files(path = '.', cwd = workspace()) {
    const result = await onSheet(client.listDir(path, cwd));
    const back = () => files(path, cwd);
    const entries = result.entries.map((e) => {
      const p = path === '.' ? e.name : path + '/' + e.name;
      return row(e.dir ? '▸ ' + e.name : e.name, () => (e.dir ? files(p, cwd) : fileMenu(p, cwd, back)));
    });
    if(client.engine!=='codex')entries.unshift(
      row('新建文件或目录', async () => {
        const name = await ask('名称，目录请以 / 结尾');
        if (!name) return;
        const directory = name.endsWith('/'),
          text = directory ? '' : await textInput('文件内容', '', true);
        if (text === null) return;
        await call('file/create', {
          workspace: cwd,
          path,
          name: directory ? name.slice(0, -1) : name,
          directory,
          text,
        });
        await back();
      })
    );
    if (path !== '.')
      entries.unshift(row('上一级', () => files(path.split('/').slice(0, -1).join('/') || '.', cwd)));
    sheet('工作区文件 · ' + path, entries);
  }
  async function artifacts() {
    const data = await forChat('session/artifacts'),
      cwd = data.workspace || chat().cwd;
    const entries = data.items.map((i) =>
      row(i.label || leaf(i.path), () => fileMenu(i.path, cwd, artifacts), i.path)
    );
    if (entries.length)
      entries.unshift(
        row('全部下载为 ZIP', async () => {
          let left = 40 * 1024 * 1024;
          const list = [];
          for (const file of data.items) {
            const bytes = await fileBytes(file.path, cwd, left);
            left -= bytes.length;
            list.push({ name: leaf(file.path), bytes });
          }
          download(zipFiles(list), '会话文件.zip');
        })
      );
    sheet('会话生成的文件', entries);
  }
  async function workspaceMenu() {
    const items = workspaces();
    const mutate = async (name, data) => {
      await call('workspace/' + name, data);
      await refresh();
      await workspaceMenu();
    };
    sheet('管理工作区', [
      row('添加工作区', addWorkspace),
      ...items.map((w) =>
        row(
          w.name,
          () =>
            sheet(w.name, [
              row('改名', async () => {
                const title = await ask('工作区名', w.name);
                if (title) await mutate('rename', { workspaceId: w.id, title });
              }),
              row('调整工作区顺序', () =>
                sheet('移动到哪个工作区之前', [
                  ...items
                    .filter((i) => i.id !== w.id)
                    .map((i) => row(i.name, () => mutate('reorder', { workspaceId: w.id, before: i.id }))),
                  row('移到最后', () => mutate('reorder', { workspaceId: w.id })),
                ])
              ),
              row('取消登记', async () => {
                if (confirm('取消登记 ' + w.name + '？目录和会话仍保留在 Mac。'))
                  await mutate('remove', { workspaceId: w.id });
              }),
            ]),
          w.path
        )
      ),
    ]);
  }
  async function placeChat(c) {
    const w = workspaces().find((p) => p.sessionIds?.includes(c.id));
    if (!w) throw new Error('该会话还没有登记在工作区');
    const place = async (before) => {
      await call('workspace/session-order', { workspaceId: w.id, session: c.id, before });
      await refresh();
      notice('已保存工作区内的顺序');
    };
    sheet('放到哪条会话之前', [
      ...w.sessionIds
        .filter((id) => id !== c.id)
        .map((id) => row(openChat(id, true)?.title || id, () => place(id))),
      row('移到最后', () => place()),
    ]);
  }
  async function pluginDetail(i, mobilePages) {
    const pages = mobilePages || (await onSheet(client.extensions())).items;
    const declared = pages.filter(
      (p) => i.moduleName === p.packageName || (p.packageName && i.moduleName.startsWith(p.packageName + '/'))
    );
    const info = () =>
      show(
        i.moduleName,
        [
          localized(i.description),
          i.version ? '版本 ' + i.version : '',
          '桌面状态 ' + (i.enabled === false ? '已停用' : i.fiberPhase || '已登记'),
          i.entryId,
        ]
          .filter(Boolean)
          .join('\n')
      );
    // For built-in services the replica has its own mobile controls. Other packages may ship a mobile page.
    const controls = [
      ['dsh-schedule', '定时任务', tasks],
      ['dsh-subagent', '子代理', subagents],
      ['dsh-goal', '会话目标', goals],
      ['dsh-skills', '技能', skills],
      ['dsh-agent-preset-registry', '代理预设', presets],
      ['dsh-llm-pi-ai', '模型渠道', channels],
      ['dsh-workspace', '工作区管理', workspaceMenu],
      ['dsh-session-stats', '会话统计与待办', stats],
      ['dsh-plugin-market', '插件市场与版本', market],
      ['dsh-tool-present', '会话交付物', artifacts],
      ['dsh-commands', '宿主命令', commands],
    ];
    const actions = controls
      .filter(([name]) => i.moduleName === '@deepseek-ai/' + name)
      .map(([, label, fn]) => row(label, fn));
    if (i.moduleName === 'dsh-mobile-replica' || i.entryId === 'replica-mobile')
      actions.push(row('此设备权限', access));
    if (!declared.length && !actions.length) {
      info();
      return;
    }
    sheet(localized(i.name) || i.moduleName, [
      ...declared.map((p) => row(p.name, () => openExtension(p.slug), p.version)),
      ...actions,
      row('插件信息', info),
    ]);
  }
  async function plugins() {
    const [data, mobile] = await Promise.all([call('plugins/list'), onSheet(client.extensions())]);
    const pick = (items, title) =>
      sheet(
        title,
        items.map((i) =>
          row(
            i.moduleName,
            () => pluginDetail(i, mobile.items),
            i.enabled === false ? '已停用' : i.fiberPhase
          )
        )
      );
    const third = data.entries.filter(
      (i) => !i.moduleName.startsWith('@deepseek-ai/') && !i.moduleName.startsWith('cordis:')
    );
    sheet('桌面插件', [
      ...third.map((i) => row(i.moduleName, () => pluginDetail(i, mobile.items), i.fiberPhase)),
      row('全部已登记插件', () => pick(data.entries, '全部桌面插件'), String(data.entries.length)),
      ...(data.presets || []).map((p) =>
        row('代理预设 · ' + (p.id || '默认'), () => pick(p.rows, '预设插件'), String(p.rows.length))
      ),
    ]);
  }
  async function step(callId) {
    const selected = chat(), id = requiredSession(selected);
    const detail = await forChat('session/step', { callId });
    if (chat()?.id !== id) return;
    const text = s => [s.error ? '执行失败' : s.running ? '运行中' : '工具调用', s.args,
      '输出', s.output || '尚无输出', s.truncated ? '已达到详情长度上限' : ''].filter(Boolean).join('\n\n');
    show(detail.name, text(detail));
    const dialog = document.getElementById('inspection'), revision = inspectionRevision;
    const visible = () => dialog.open && revision === inspectionRevision && chat()?.id === id;
    async function refreshStep() {
      if (!visible()) return;
      try {
        const next = await client.call('session/step',{session:id,callId});
        if (!visible()) return;
        document.getElementById('inspection-text').textContent = text(next);
        if (next.running) setTimeout(refreshStep,400);
      } catch (error) {
        if (visible()) notice(error.message);
      }
    }
    if (detail.running) setTimeout(refreshStep,400);
  }
  function stopText(stop) {
    return [
      stop.reason,
      '第 ' + stop.turn + ' 轮',
      stop.step === null ? null : '第 ' + stop.step + ' 步',
      stop.tool ? stop.tool + (stop.toolFinished ? ' 已完成' : ' 尚无结束记录') : null,
      showTime(stop.at),
    ]
      .filter(Boolean)
      .join(' · ');
  }
  async function stopSummary() {
    const r = await forChat('session/insights');
    if (r.lastStop) show('最近一轮停止位置', stopText(r.lastStop));
  }
  async function timeline(beforeSeq) {
    const r = await forChat('session/insights', { beforeSeq });
    const names = {
      'turn/start': '轮次开始',
      'turn/end': '轮次结束',
      'step/start': '步骤开始',
      'step/end': '步骤结束',
    };
    const entries = r.items.map((s) =>
      row(
        s.kind === 'tool' ? s.name : names[s.kind] || s.kind,
        s.callId
          ? () => step(s.callId)
          : () => show(names[s.kind], showTime(s.time) + '\n' + (s.label || '')),
        '第 ' + s.turn + ' 轮'
      )
    );
    if (r.hasMore) entries.unshift(row('更早的步骤', () => timeline(r.items[0].seq)));
    if (r.lastStop) entries.push(row('最近一次结束原因', () => show('结束原因', stopText(r.lastStop))));
    sheet('运行时间线', entries);
  }
  async function changes() {
    const r = await forChat('session/changes');
    sheet('逐轮文件变更', [
      ...r.files.map((f) =>
        row(
          f.path,
          async () => {
            const d = await forChat('session/changes', { seq: f.seq, index: f.index });
            show(f.path, d.hunks?.flatMap((h) => h.lines).join('\n') || d.kind);
          },
          '第 ' + f.turn + ' 轮'
        )
      ),
      ...r.edits.map((f) =>
        row(
          f.path,
          () => show(f.path, '修改前\n' + f.before + '\n\n修改后\n' + f.after),
          '第 ' + f.turn + ' 轮 · 已记录编辑'
        )
      ),
    ]);
  }
  async function sources() {
    const r = await forChat('session/sources');
    sheet(
      '回答中的来源',
      r.items.map((i) =>
        row(
          i.label,
          () =>
            i.url
              ? window.open(i.url, '_blank', 'noopener,noreferrer')
              : preview(i.path, r.workspace || chat().cwd),
          i.url || i.path
        )
      )
    );
  }
  async function stats() {
    const r = await forChat('session/stats'),
      s = r.sessionStats || {},
      t = r.tokenUsage || {},
      p = r.contextPressure || {};
    const lines = [
      '轮次 ' + (s.turns ?? '—') + '　步骤 ' + (s.steps ?? '—'),
      '模型耗时 ' +
        Math.round((s.llmMs || 0) / 1000) +
        ' 秒　工具耗时 ' +
        Math.round((s.toolMs || 0) / 1000) +
        ' 秒',
      '输入 ' + (t.uncachedInputTokens ?? '—') + '　输出 ' + (t.outputTokens ?? '—') + ' tokens',
      '缓存读取 ' + (t.cacheReadTokens ?? '—') + '　缓存写入 ' + (t.cacheWriteTokens ?? '—'),
      '上下文 ' + (p.pressureTokens ?? p.projectedTokens ?? '—') + ' / ' + (p.contextWindow ?? '—'),
      r.goal?.objective,
      r.plan?.active ? '正在计划模式' : '',
      ...(Array.isArray(r.todos)
        ? r.todos.map((x) => (x.status || '') + ' ' + (x.content || x.text || ''))
        : []),
    ];
    show('宿主会话统计', lines.filter(Boolean).join('\n'));
  }
  async function monitor() {
    const r = await call('session/monitor');
    sheet(
      '所有会话的运行状态',
      r.items.map((i) =>
        row(
          i.title,
          () => openChat(i.session),
          i.waiting
            ? '等待回答'
            : i.running
              ? '运行中'
              : i.failed
                ? '失败'
                : i.outcomeKnown
                  ? '已结束'
                  : '空闲 · 暂无最近结果'
        )
      )
    );
  }
  async function commands() {
    const r = await forChat('command/list');
    sheet(
      '此会话可用命令',
      r.items.map((c) => row('/' + c.name, () => compose('/' + c.name + ' '), localized(c.description)))
    );
  }
  async function skills() {
    const r = await forChat('skill/list');
    sheet('此会话的技能', [
      row('管理项目技能', projectSkillMenu),
      ...r.items.map((s) =>
        row(
          s.name,
          async () => {
            const v = await forChat('skill/read', { name: s.name });
            show(s.name, v.content || v.body || v.description);
          },
          s.description
        )
      ),
    ]);
  }
  async function projectSkillMenu() {
    const cwd = workspace(),
      request = (op, data = {}) => call('skill/' + op, { workspace: cwd, ...data });
    const { items } = await request('project');
    const edit = async (name, revision, markdown) => {
      const dialog = document.getElementById('skill-editor'),
        area = dialog.querySelector('textarea');
      area.value = markdown;
      dialog.showModal();
      dialog.querySelector('form').onsubmit = async (e) => {
        e.preventDefault();
        if (e.submitter.value !== 'save') {
          dialog.close();
          return;
        }
        const save = e.submitter;
        save.disabled = true;
        try {
          await request('save', { name, revision, markdown: area.value });
          dialog.close();
          await projectSkillMenu();
        } catch (error) {
          await failed(error);
        } finally {
          save.disabled = false;
        }
      };
    };
    sheet('项目技能', [
      row('技能回收站',async()=>{const r=await request('trash');sheet('技能回收站',r.items.map(i=>row(i.name,async()=>{
        if(confirm('恢复 '+i.name+'？')){await request('restore',{id:i.id});await projectSkillMenu();}
      },'恢复')));}),
      row('新建技能', async () => {
        const name = await ask('技能名（小写字母、数字、连字符）');
        if (name) await edit(name, null, '---\nname: ' + name + '\ndescription: 用一句话概括用途\n---\n');
      }),
      ...items.map((name) =>
        row(name, async () => {
          const v = await request('document', { name });
          sheet(name, [
            row('编辑 SKILL.md', () => edit(name, v.revision, v.markdown || '')),
            row('移到技能回收站', async () => {
              if (confirm('将整个 '+name+' 技能移到项目回收站？')) {
                await request('remove', { name, revision: v.revision });
                await projectSkillMenu();
              }
            }),
          ]);
        })
      ),
    ]);
  }
  async function presets() {
    const r = await call('preset/list');
    sheet(
      '代理预设',
      r.presets.map((v) =>
        row(
          localized(v.name) || v.id,
          () =>
            sheet(localized(v.name) || v.id, [
              row('查看预设', async () => {
                const result = await call('preset/read', { id: v.id });
                show(v.id, result.document || result.content || result);
              }),
              ...(!v.broken && canPickAgent() ? [row('应用到当前空白会话', () => openModes('agent',v.id))] : []),
              row('设为新会话默认', async () => {
                if (confirm('将新会话默认预设改为 ' + v.id + '？')) {
                  await call('preset/default', { id: v.id });
                  await presets();
                }
              }),
              ...(r.authorable
                ? [
                    row('复制预设', async () => {
                      const name = await ask('副本名称');
                      if (name) {
                        await call('preset/copy', { id: v.id, name });
                        await presets();
                      }
                    }),
                    row('移除自定义预设', async () => {
                      if (confirm('移除 ' + v.id + '？')) {
                        await call('preset/remove', { id: v.id });
                        await presets();
                      }
                    }),
                  ]
                : []),
            ]),
          v.isDefault ? '默认' : ''
        )
      )
    );
  }
  async function goals() {
    const { goal: g } = await forChat('goal/get');
    const mutate = async (action, fields = {}) => {
      await forChat('goal/' + action, { ref: g ? { id: g.id, revision: g.revision } : undefined, ...fields });
      await goals();
    };
    const objective = async (action) => {
      const v = await ask('目标', g?.objective || '');
      if (v) await mutate(action, { objective: v });
    };
    if (!g) {
      sheet('会话目标', [row('创建目标', () => objective('create'))]);
      return;
    }
    const entries = [
      row('查看进度', () => show('会话目标', g.objective + '\n' + g.phase + ' · ' + g.roundsStarted + ' 轮')),
      row('编辑目标', () => objective('edit')),
      row(g.phase === 'paused' ? '恢复' : '暂停', () => mutate(g.phase === 'paused' ? 'resume' : 'pause')),
      row('标记完成', () => mutate('complete')),
      row('清除目标', async () => {
        if (confirm('清除当前目标？')) await mutate('clear');
      }),
    ];
    sheet(g.objective, entries);
  }
  async function subagents() {
    const r = await forChat('subagent/list');
    sheet(
      '子代理',
      r.items.map((c) => {
        const id = c.childSessionId || c.sessionId || c.id;
        return row(
          c.label || c.name || c.title || id,
          () =>
            sheet('子代理操作', [
              row('查看实时对话', () => showChild(client, requiredSession(chat()), id, c.label || c.name || c.title || '子代理')),
              row('查看状态', () => show('子代理', c)),
              ...(c.mode !== 'continuable'
                ? []
                : [
                    row('发送补充要求', async () => {
                      const text = await ask('补充要求');
                      if (text) {
                        await forChat('subagent/prompt', { child: id, text, requestId: crypto.randomUUID() });
                        notice('已发送');
                      }
                    }),
                    row('中断', async () => {
                      if (confirm('中断这个子代理？')) {
                        await forChat('subagent/interrupt', { child: id });
                        notice('已请求中断');
                      }
                    }),
                  ]),
            ]),
          c.activity === 'running' ? '运行中' : c.mode === 'continuable' ? '可继续' : '仅查看'
        );
      })
    );
  }
  async function tasks() {
    const r = await forChat('task/list');
    const create = async () => {
      const title = await ask('任务名');
      if (!title) return;
      const prompt = await ask('到时发送给会话的指令','',true);
      if (!prompt) return;
      sheet('运行时间', [
        row('只执行一次', async () => {
          const at = await ask('执行时间，如 2026-12-01 09:00');
          if (!at) return;
          const date = new Date(at.replace(' ', 'T'));
          if (!Number.isFinite(+date)) throw new Error('时间格式无效');
          await forChat('task/create', { title, prompt, timing: { at: date.toISOString() } });
          await tasks();
        }),
        row('按间隔重复', async () => {
          const mins = await ask('间隔分钟数');
          if (!mins) return;
          await forChat('task/create', { title, prompt, timing: { every_seconds: Number(mins) * 60 } });
          await tasks();
        }),
      ]);
    };
    sheet('当前会话的定时任务', [
      row('新建任务', create),
      ...r.items.map((t) =>
        row(
          t.title || t.id,
          () => {
            const mutate = async (op, patch = {}) => {
              await forChat('task/' + op, { id: t.id, ...patch });
              await tasks();
            };
            const { sessionId, status, paused, lastDelivery, ...expected } = t;
            sheet(t.title, [
              row('查看指令', () => show(t.title, t.prompt + '\n' + showTime(t.scheduledAt))),
              row('修改指令和名称', async () => {
                const title = await ask('任务名', t.title);
                if (!title) return;
                const prompt = await ask('任务指令', t.prompt,true);
                if (prompt) await mutate('update', { expected, change: { title, prompt } });
              }),
              ...(paused || status === 'active'
                ? [row(paused ? '恢复计划' : '暂停计划', () => mutate(paused ? 'resume' : 'pause'))]
                : []),
              row('立即运行一次', async () => {
                if (confirm('把这条任务指令立即发送给当前会话？'))
                  await mutate('run', { requestId: crypto.randomUUID() });
              }),
              row('运行记录', async () => {
                const h = await forChat('task/history', { id: t.id });
                show(
                  '任务运行记录',
                  [
                    ...(h.records || []).map((x) => showTime(x.deliveredAt) + ' ' + (x.prompt || '')),
                    ...(h.manual || []).map((x) => showTime(x.at) + ' 手动投递'),
                  ].join('\n') || '暂无运行记录'
                );
              }),
              row('删除任务', async () => {
                if (confirm('删除 ' + t.title + '？')) await mutate('remove');
              }),
            ]);
          },
          (t.paused ? '已暂停' : t.status === 'active' ? '已安排' : '已结束') +
            ' · ' +
            showTime(t.scheduledAt)
        )
      ),
    ]);
  }
  const discussions = reviewTools({sheet, show, ask, notice});
  async function chooseRepository(cwd, repo = '.', offset = 0) {
    const result = await call('git/repositories',{workspace:cwd, repo, offset});
    const entries = result.entries.map(e=>row(e.name,()=>e.repository ? git(e.path,cwd) : chooseRepository(cwd,e.path),
      e.repository?'Git 仓库':'文件夹'));
    if (result.repository) entries.unshift(row('打开此仓库',()=>git(repo,cwd)));
    if (repo !== '.') entries.unshift(row('上一级',()=>chooseRepository(cwd, repo.split('/').slice(0,-1).join('/') || '.')));
    if (result.next !== null) entries.push(row('更多文件夹',()=>chooseRepository(cwd,repo,result.next)));
    sheet('选择 Git 仓库 · '+repo,entries);
  }
  async function git(repo, cwd = workspace()) {
    const g = (op, data = {}) => call('git/' + op, { workspace: cwd, repo, ...data });
    let s;
    try { s = await g('status'); }
    catch(error) { if (repo || ![403,409].includes(error.status)) throw error; return chooseRepository(cwd); }
    async function commits(offset=0,head) {
      const result=await g('history',{offset,head});
      const entries=result.items.map(c=>row(c.subject || c.id.slice(0,9),async()=>show(c.subject,(await g('commit-detail',{commit:c.id})).text),c.id.slice(0,9)));
      if (result.next !== null) entries.push(row('更早提交',()=>commits(result.next,result.head)));
      sheet('提交记录',entries);
    }
    const refreshGit = async (op, data) => {
      const r = await g(op, data);
      notice(r.path || r.url || 'Git 操作已完成');
      await git(repo,cwd);
    };
    const entries = s.changes.map((f) =>
      row(
        f.path,
        () =>
          sheet(f.path, [
            row('查看工作区差异', async () =>
              show(f.path, (await g('diff', { path: f.path })).text || '没有已跟踪内容差异')
            ),
            row('查看暂存差异', async () =>
              show(f.path, (await g('diff', { path: f.path, staged: true })).text || '暂无差异')
            ),
            row('暂存', () => refreshGit('stage', { path: f.path })),
            row('取消暂存', () => refreshGit('unstage', { path: f.path })),
          ]),
        f.status
      )
    );
    entries.push(
      row('提交记录', () => commits()),
      row('选择其他仓库', () => chooseRepository(cwd)), 
      row('分支', () =>
        sheet('分支', [
          ...s.branches.map((b) =>
            row(
              b,
              async () => {
                if (b !== s.branch && confirm('切换工作区到 ' + b + '？'))
                  await refreshGit('switch', { branch: b });
              },
              b === s.branch ? '当前' : ''
            )
          ),
          row('新建分支', async () => {
            const branch = await ask('新分支名称');
            if (branch) await refreshGit('branch', { branch });
          }),
        ])
      ),
      row('工作树', () =>
        sheet('工作树', [
          row('查看工作树', () => show('Git 工作树', s.worktrees)),
          row('新建工作树', async () => {
            const branch = await ask('工作树的新分支名称');
            if (branch) {
              const r = await g('worktree', { branch });
              show('新工作树', r.path);
            }
          }),
        ])
      ),
      row('AI 拟写提交说明',async()=>{
        const route=await extra.modelRoute();
        if(!confirm('将已暂存的差异发给 '+route.model+' 拟写提交说明？'))return;
        const r=await client.call('git/commit-draft',{workspace:cwd,repo,...route},{signal:AbortSignal.timeout(100000)});
        const message=await ask('确认或编辑提交说明',r.text);
        if(message && confirm('提交已暂存的更改？'))await refreshGit('commit',{message});
      }),
      row('会话工作树',extra.worktree),
      row('提交已暂存的更改', async () => {
        const message = await ask('提交说明','',true);
        if (message) await refreshGit('commit', { message });
      }),
      row('推送当前分支', async () => {
        if (confirm('推送 ' + s.branch + ' 到它的上游？')) await refreshGit('push');
      }),
      row('拉取请求与评审', async () => {
        const result = await g('prs');
        sheet('拉取请求', [
          row('创建拉取请求', async () => {
            const base = await ask('目标分支', 'main');
            if (!base) return;
            const title = await ask('标题');
            if (!title) return;
            const body = await textInput('正文', '', true);
            if (body !== null && confirm('创建拉取请求？'))
              await refreshGit('pr-create', { base, head: s.branch, title, body });
          }),
          ...result.items.map((p) =>
            row('#' + p.number + ' ' + p.title, () =>
              sheet(p.title, [
                row('管理评审',async()=>{
                  const detail=await g('pr-detail',{number:p.number});
                  const act=async(op,label,data={})=>{if(confirm(label+' #'+p.number+'？')){await g('pr-'+op,{number:p.number,head:detail.head,confirm:true,...data});notice('已提交 '+label);}};
                  sheet('管理 #'+p.number,[
                    row('行评审与讨论',()=>discussions(g,p,detail)),
                    row('用目标分支更新此分支',()=>act('update-branch','更新 PR 分支')),
                    row('合并拉取请求',()=>act('merge','合并')), ...(detail.isDraft?[row('标记为待评审',()=>act('ready','标记待评审'))]:[]),
                    row('指定评审人',async()=>{const login=await ask('GitHub 用户名');if(login)return act('reviewers','指定评审人',{login});}),
                    ...detail.runs.map(run=>row('重跑失败检查 '+run,()=>act('rerun','重跑失败检查',{run}))),
                    ...detail.files.map(path=>row(path,()=>act('viewed','标为已读',{path}),'标记文件已读'))]);
                }),
                row('查看差异', async () => show(p.title, (await g('pr-diff', { number: p.number })).text)),
                row('检查与评审结果', async () => {
                  const v = await g('pr-checks', { number: p.number });
                  show(
                    p.title,
                    [
                      v.reviewDecision,
                      ...(v.statusCheckRollup || []).map(
                        (c) => (c.name || c.context) + ' · ' + (c.conclusion || c.state || c.status)
                      ),
                    ]
                      .filter(Boolean)
                      .join('\n') || '暂无检查记录'
                  );
                }),
                ...[
                  ['comment', '发表评论'],
                  ['approve', '批准'],
                  ['request-changes', '要求修改'],
                ].map(([verdict, label]) =>
                  row(label, async () => {
                    const text = await ask('评审意见','',true);
                    if (text && confirm('提交评审？')) {
                      await g('review', { number: p.number, verdict, text });
                      notice('评审已提交');
                    }
                  })
                ),
              ])
            )
          ),
        ]);
      })
    );
    sheet('Git · ' + (s.branch || '未命名分支'), entries);
  }
  const jobDialog = document.getElementById('market-job');
  let jobRevision = 0;
  jobDialog.addEventListener('close',()=>{if (!jobDialog.open) jobRevision++;});
  document.getElementById('market-job-close').onclick = ()=>jobDialog.close();
  function showMarketJob(first) {
    const revision=++jobRevision, device=client.device;
    const cancel=document.getElementById('market-job-cancel'), status=document.getElementById('market-job-status');
    const phases={checking:'正在检查版本',installing:'正在安装',applying:'正在应用变更',removing:'正在移除旧版本',restoring:'正在恢复',cancelling:'正在取消',resolving:'正在解析依赖'};
    const states={done:'已完成',failed:'安装失败',cancelled:'已取消',unknown:'宿主已重启，请在已安装插件中核对版本'};
    document.getElementById('market-job-name').textContent=first.name+'@'+first.version;
    if (!jobDialog.open) jobDialog.showModal();
    const current=()=>jobDialog.open && revision===jobRevision && device===client.device;
    function paint(job) {
      const done=job.application==='restart-required'?'已保存，重启宿主后生效':states[job.state];
      status.textContent=[done || phases[job.phase] || '正在安装',job.problem].filter(Boolean).join(' · ');
      cancel.hidden=!job.canCancel;
    }
    paint(first);
    cancel.onclick=async()=>{
      if(!confirm('取消 '+first.name+' 的安装？'))return;
      cancel.disabled=true;
      try {const job=await client.call('market/cancel',{requestId:first.requestId});if(current())paint(job);}
      catch(error){if(current())notice(error.message);}
      finally{cancel.disabled=false;}
    };
    const poll=async()=>{
      while(current()) {
        await new Promise(resolve=>setTimeout(resolve,650));
        if(!current())return;
        try {
          const job=await client.call('market/progress',{requestId:first.requestId});
          if(!current())return;
          paint(job); if(job.state!=='running')return;
        } catch(error){if(current())status.textContent=error.message;if(error.status===401 || error.status===404)return;}
      }
    };
    if(first.state==='running')void poll();
  }
  async function market() {
    const state = await call('market/list');
    const outcome = (result) => {
      const value = result.result || result;
      const labels = {
        'already-current': '已经是所选版本',
        applied: '已应用',
        'restart-required': '已保存，宿主重启后生效',
        cancelled: '已取消',
        failed: '宿主未完成操作',
      };
      return [
        labels[value.application] || value.application || '已提交',
        value.version,
        value.error?.diagnostic || value.error?.code,
        result.restore ? '恢复结果 ' + (result.restore.application || '未确认') : '',
      ]
        .filter(Boolean)
        .join('\n');
    };
    const installed = async () => {
      const { bundles } = await call('market/status');
      sheet(
        '已安装插件包',
        bundles.map((b) =>
          row(
            b.name,
            () =>
              sheet(b.name, [
                row('版本信息', () =>
                  show(b.name, [b.version, localized(b.description)].filter(Boolean).join('\n'))
                ),
                ...(/^dsh-mobile-(plugin|replica)$/.test(b.name)
                  ? []
                  : [
                      row(b.enabled ? '停用' : '启用', async () => {
                        if (confirm('改变 ' + b.name + ' 的启用状态？')) {
                          await call('market/enable', { name: b.name, enabled: !b.enabled });
                          await installed();
                        }
                      }),
                      row('卸载', async () => {
                        if (confirm('从 Mac 卸载 ' + b.name + '？')) {
                          await call('market/remove', { name: b.name });
                          await installed();
                        }
                      }),
                    ]),
              ]),
            b.version
          )
        )
      );
    };
    const browse = async (index, query = '', offset = 0) => {
      const r = await call('market/search', { index, query, offset }),
        entries = r.entries.map((p) =>
          row(
            localized(p.title) || p.name,
            async () => {
              const name = p.name;
              sheet(
                localized(p.title) || name,
                p.versions.map((v) =>
                  row(
                    v.version,
                    async () => {
                      if (v.compatibility?.compatible === false) {
                        notice('当前宿主与此版本不兼容');
                        return;
                      }
                      const local = (await call('market/status')).bundles.find(
                        (b) => b.name === name && b.installed
                      );
                      if (local && local.version !== v.version && !state.canUpdate) {
                        notice('当前宿主缺少运行中替换版本的接口，已保留 ' + local.version);
                        return;
                      }
                      if (!confirm('在 Mac 安装 ' + name + '@' + v.version + '？')) return;
                      const result = await call(state.jobs ? 'market/start' : 'market/install', {
                        index,
                        name,
                        version: v.version,
                        requestId: crypto.randomUUID(),
                      });
                      if (state.jobs) showMarketJob(result);
                      else show('安装结果', outcome(result));
                    },
                    v.compatibility?.compatible === false
                      ? '不兼容'
                      : v.version === p.defaultVersion
                        ? '默认版本'
                        : '可安装'
                  )
                )
              );
            },
            p.name
          )
        );
      entries.unshift(
        row('搜索此市场', async () => {
          const term = await textInput('插件名或关键词', query);
          if (term !== null) await browse(index, term);
        })
      );
      if (r.nextOffset !== null && r.nextOffset !== undefined)
        entries.push(row('下一页', () => browse(index, query, r.nextOffset)));
      sheet('插件市场', entries);
    };
    const r = state;
    sheet('插件市场与版本', [
      row('本机安装的插件包', installed),
      ...(r.canSetSource ? [row(r.ownIndex?'更改自有市场来源':'添加自有市场', async()=>{
        const url=await textInput('自有 DSH 市场的 HTTPS 索引地址，留空移除',r.ownIndex);
        if(url===null || url.trim()===r.ownIndex)return;
        if(!confirm(url.trim()?'信任此索引作为这台 Mac 的插件来源？':'移除自有市场来源？'))return;
        await call('market/source',{url:url.trim(),confirm:true});await market();
      },r.ownIndex || undefined)] : []),
      ...(state.jobs ? [row('本机发起的安装记录',async()=>{
        const {items}=await call('market/progress');
        sheet('安装记录',items.map(job=>row(job.name+'@'+job.version,()=>showMarketJob(job))));
      })] : []),
      ...r.indexes.map((i) => row(i.title || i.url, () => browse(i.url))),
      ...(r.available === false ? [row('尚无可用插件市场', () => notice('添加自有市场后即可浏览固定版本'))] : []),
    ]);
  }
  async function channels() {
    const r = await call('channels/list');
    sheet('模型渠道', [
      ...r.items.map((i) =>
        row(
          i.name || i.id,
          () => show(i.name || i.id, i.models.map((m) => m.name + ' · ' + m.id).join('\n')),
          i.routable ? '可用' : '不可用'
        )
      ),
      row('管理自建模型渠道', () => channelSettings()),
      ...((await client.call('device/access')).tier === 'full' ? [row('宿主凭据', () => credentials())] : []),
    ]);
  }
  async function credentials(refs) {
    const result = await call('credentials/describe', refs ? {refs} : {});
    const source = { file:'Mac 凭据库', env:'环境变量' };
    const describe = item => [item.configured ? '已配置' : '未配置', source[item.source] || item.source,
      item.writable ? '' : '只读'].filter(Boolean).join(' · ');
    function view(item) {
      sheet(item.ref, [
        {label:describe(item)},
        ...(item.writable ? [row(item.configured ? '更换密钥' : '设置密钥', async () => {
          const value = await secretInput('保存到 Mac 的 ' + item.ref);
          if (!value) return;
          view(await call('credentials/set', {ref:item.ref, value, confirm:true}));
        })] : []),
        ...(item.writable && item.configured ? [row('清除已存密钥', async () => {
          if (!confirm('清除 Mac 凭据库中的 ' + item.ref + '？使用它的渠道可能会受到影响。')) return;
          view(await call('credentials/unset', {ref:item.ref, confirm:true}));
        })] : []),
        row('返回凭据列表', () => credentials()),
      ]);
    }
    sheet('宿主凭据', [
      ...result.items.map(item => row(item.ref, () => view(item), describe(item))),
      row('按引用名查找', async () => {
        const ref = await ask('凭据引用名，例如 DEEPSEEK_API_KEY');
        if (ref) view((await call('credentials/describe', {refs:[ref]})).items[0]);
      }),
    ]);
  }
  async function channelSettings() {
    const result = await call('channels/config');
    async function save(c) {
      const name = await ask('渠道名称', c?.name || '');
      if (!name) return;
      const baseUrl = await ask('服务 HTTPS 地址', c?.baseUrl || '');
      if (!baseUrl) return;
      const protocol = await ask('协议', c?.protocol || 'openai-completions');
      if (!protocol) return;
      const models = await ask('模型 ID，多个用逗号隔开', c?.models?.join(',') || '');
      if (!models) return;
      const key = await secretInput(c ? '新 API Key（可留空沿用）' : '新渠道的 API Key');
      if (key === null) return;
      await call('channels/save', {
        id: c?.id,
        name,
        baseUrl,
        protocol,
        models: models
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        key,
        revision: result.revision,
      });
      await channelSettings();
    }
    sheet('自建渠道', [
      row('添加渠道', () => save()),
      row('导出自建渠道配置',()=>download(new Blob([JSON.stringify(result.items,null,2)],{type:'application/json'}),'模型渠道.json')),
      ...result.items.map((c) =>
        row(
          c.name,
          () =>
            sheet(c.name, [
              row('编辑', () => save(c)),
              row('发现并接入模型',async()=>{
                const r=await call('channels/discover',{id:c.id,revision:result.revision});
                sheet('渠道提供的模型',r.items.map(m=>row(m.name || m.id,async()=>{
                  if(!c.models.includes(m.id) && confirm('将 '+m.id+' 接入此渠道？')) {
                    await call('channels/save',{...c,models:[...c.models,m.id],key:'',revision:result.revision});await channelSettings();
                  }
                },c.models.includes(m.id)?'已接入':m.id)));
              }),
              row('模型能力参数',()=>sheet('模型能力参数',c.capabilities.map(m=>row(m.id,async()=>{
                const context=await ask('上下文窗口（token）',m.contextWindow || '');if(!context)return;
                const max=await ask('最大输出（token）',m.maxTokens || '');if(!max)return;
                const v=await ask('允许图片输入？输入 是 或 否',m.vision?'是':'否');if(!['是','否'].includes(v))return;
                const efforts=await ask('推理档位，用逗号分隔，可留空',m.efforts.join(','));if(efforts===undefined)return;
                await call('channels/caps',{id:c.id,revision:result.revision,model:m.id,contextWindow:Number(context),maxTokens:Number(max),vision:v==='是',efforts:efforts.split(',').map(v=>v.trim()).filter(Boolean)});await channelSettings();
              })))),
              row('删除渠道', async () => {
                if (confirm('删除 ' + c.name + ' 的模型渠道？')) {
                  await call('channels/remove', { id: c.id, revision: result.revision });
                  await channelSettings();
                }
              }),
            ]),
          c.baseUrl
        )
      ),
    ]);
  }
  function secretInput(label) {
    const dialog = document.getElementById('secret-input'),
      input = dialog.querySelector('input'),
      form = dialog.querySelector('form');
    dialog.querySelector('label span').textContent = label;
    input.value = '';
    return new Promise((resolve) => {
      let result = null;
      form.onsubmit = (e) => {
        e.preventDefault();
        result = e.submitter?.value === 'ok' ? input.value : null;
        dialog.close();
      };
      dialog.onclose = () => {
        input.value = '';
        form.onsubmit = null;
        dialog.onclose = null;
        resolve(result);
      };
      dialog.showModal();
    });
  }
  async function access() {
    const { tier } = await call('device/access'),
      names = { readonly: '只读', approve: '只读与审批', standard: '日常会话', full: '完整管理' };
    sheet(
      '设备权限 · ' + names[tier],
      Object.keys(names)
        .slice(0, Object.keys(names).indexOf(tier) + 1)
        .map((t) =>
          row(
            names[t],
            async () => {
              if (t !== tier && confirm('收回本机权限到「' + names[t] + '」？提高权限须在 Mac 操作。')) {
                await call('device/restrict', { tier: t });
                notice('设备权限已更新');
              }
            },
            t === tier ? '当前' : ''
          )
        )
    );
  }
  function menu() {
    const groups = [
      ['会话', [
        row('会话统计与待办', stats), row('运行时间线', timeline), row('会话生成的文件', artifacts),
        row('后台作业与团队',extra.activity), row('逐轮文件变更', changes), row('回答引用来源', sources), row('会话目标', goals),
      ]],
      ['工作区', [
        row('管理工作区', workspaceMenu), row('工作区文件', files), row('Git 与拉取请求', git),
        row('命令', commands), row('技能', skills), row('项目整理',extra.hygiene),
      ]],
      ['Mac 与设备', [
        row('桌面已安装插件', plugins), row('插件市场与版本', market), row('所有会话运行状态', monitor),
        row('定时任务', tasks), row('子代理', subagents), row('代理预设', presets), row('会话访问权限', () => openModes('permission')),
        row('模型渠道', channels),row('用量与账户',extra.usage),row('宿主偏好',()=>extra.prefs()),row('通过 Mac 单独询问模型',extra.phoneModel),
        row('此设备权限', access),row('已配对设备',extra.devices),row('电脑与线路',extra.services),row('自有网关版本',extra.releases),
        row('手机扩展目录与开发包',async()=>{
          const r=await onSheet(client.extensions());sheet('手机扩展',r.items.map(i=>row(i.name,()=>sheet(i.name,[
            row('打开扩展',()=>openExtension(i.slug)),row('下载扩展包',()=>extra.packageFile(i.slug))
          ]),i.version)));
        }),
      ]],
    ];
    sheet('工作区与会话工具', groups.flatMap(([group, entries]) => entries.map(item => ({ ...item, group }))));
  }
  return {
    saveReply:extra.saveReply,exportChat:extra.exportChat,providerOptions:extra.prefs,services:extra.services,
    menu,
    step,
    stopSummary,
    plugins,
    pluginDetail,
    commands,
    files,
    inlineImage,
    clearImages,
    placeChat,
    stats,
    workspaceMenu,
    access,
  };
}
