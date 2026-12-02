import { ask } from './text-input.js';
import { isLanOrigin, publicLanRoute } from './computer-routes.js';
import { zipFiles } from './archive.js';
const row = (label, run, hint) => ({ label, run, hint });
const bytes = (value) => Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
const when = (value) => new Date(value).toLocaleString();
const optionLabels = {
  system: '跟随系统',
  light: '浅色',
  dark: '深色',
  queue: '排队发送',
  steer: '立即插话',
  compact: '精简',
  standard: '标准',
  detailed: '详细',
  verbose: '完整',
  completion: '完成时',
  'next-input': '下次输入时',
  sidebar: '侧边栏',
  'new-tab': '新标签页',
  fast: '高速',
  default: '默认',
  low: '低',
  medium: '中',
  high: '高',
  off: '关闭',
  on: '开启',
  always: '始终',
  auto: '自动',
};
const optionName = (v) => (v === true ? '开启' : v === false ? '关闭' : optionLabels[v] || String(v));
function editNumber(p) {
  const dialog = document.getElementById('number-pref'),
    input = dialog.querySelector('input');
  dialog.querySelector('label').textContent = p.title;
  input.value = p.current;
  input.step = p.step;
  for (const key of ['min', 'max']) {
    if (p[key] == null) input.removeAttribute(key);
    else input.setAttribute(key, String(p[key]));
  }
  const bounds = [
    p.min == null ? '' : '最小 ' + p.min,
    p.max == null || p.max === Number.MAX_SAFE_INTEGER ? '' : '最大 ' + p.max,
  ].filter(Boolean);
  dialog.querySelector('.hint').textContent = bounds.join(' · ');
  dialog.returnValue = '';
  dialog.querySelector('[value="cancel"]').onclick = () => dialog.close('cancel');
  return new Promise((resolve) => {
    dialog.addEventListener(
      'close',
      () => resolve(dialog.returnValue === 'save' ? input.valueAsNumber : null),
      { once: true }
    );
    dialog.showModal();
  });
}
export function moreTools({
  client,
  call,
  chat,
  workspace,
  sheet,
  show,
  notice,
  download,
  refresh,
  startWorktreeChat,
}) {
  const getSession = () => {
    const c = chat();
    if (!c || c.newChat) throw new Error('请先打开已发过消息的会话');
    return c;
  };
  async function exportChat(c) {
    const job = await client.call(
      'session/export-start',
      { session: c.id },
      { signal: AbortSignal.timeout(150000) }
    );
    const chunks = [];
    try {
      for (let offset = 0; offset < job.bytes; ) {
        const part = bytes((await client.call('session/export-chunk', { id: job.id, offset })).data);
        if (!part.length) throw new Error('下载提前结束');
        chunks.push(part);
        offset += part.length;
      }
      download(new Blob(chunks, { type: 'application/zip' }), job.name);
      notice('已导出完整会话日志');
    } finally {
      await client.call('session/export-finish', { id: job.id }).catch(() => {});
    }
  }
  async function saveReply(c, m) {
    const path = await ask('保存到此会话的工作区，可输入已有子目录', '回复-' + m.seq + '.md');
    if (!path) return;
    const r = await client.call('session/save-reply', {
      session: c.id,
      seq: m.seq,
      path,
      workspace: c.cwd,
    });
    notice('已保存 ' + r.path);
  }
  async function activity() {
    const c = getSession(),
      get = () => call('session/activity', { session: c.id }),
      data = await get();
    const entries = [];
    for (const j of data.jobs)
      entries.push(
        row(
          j.label || j.id,
          () =>
            sheet(j.label || j.id, [
              { label: j.status },
              ...(data.canCancel && ['running', 'stopping'].includes(j.status)
                ? [
                    row('取消这项作业', async () => {
                      if (!confirm('仅取消 ' + (j.label || j.id) + '？')) return;
                      const r = await call('session/job-cancel', { session: c.id, id: j.id });
                      notice(String(r.outcome?.kind || r.outcome || '已请求取消'));
                      await activity();
                    }),
                  ]
                : []),
            ]),
          j.status
        )
      );
    if (data.team !== null)
      entries.push(
        row(
          '团队协作',
          async () => {
            await call('session/team', { session: c.id, enabled: !data.team });
            await activity();
          },
          optionName(data.team)
        )
      );
    entries.push(
      row(
        '工作流阶段与成员',
        async () => {
          const dialog = document.getElementById('inspection'),
            pre = document.getElementById('inspection-text');
          const format = (runs) =>
            runs
              .map((r) =>
                [
                  r.name + ' · ' + r.status,
                  ...r.phases.flatMap((p) => [
                    p.name,
                    ...p.members.map((m) => '  ' + m.label + ' · ' + m.status),
                  ]),
                ].join('\n')
              )
              .join('\n\n') || '此会话尚无工作流记录';
          show('工作流阶段与成员', format(data.runs));
          const controller = new AbortController();
          dialog.addEventListener('close', () => controller.abort(), { once: true });
          async function update() {
            if (controller.signal.aborted || !dialog.open || chat()?.id !== c.id) return;
            try {
              const r = await client.call(
                'session/activity',
                { session: c.id },
                { signal: controller.signal }
              );
              if (!controller.signal.aborted) pre.textContent = format(r.runs);
            } catch (e) {
              if (!controller.signal.aborted) pre.textContent = '更新失败 · ' + e.message;
            }
            if (!controller.signal.aborted) setTimeout(update, 2500);
          }
          setTimeout(update, 2500);
        },
        data.runs.length + ' 项'
      )
    );
    if (!data.jobs.length) entries.unshift({ label: '没有后台作业' });
    sheet('后台作业与团队', entries);
  }
  async function usage(days) {
    let after = '',
      turns = 0,
      tokens = 0,
      unmetered = 0,
      unpriced = 0,
      unreadable = 0;
    const cost = {};
    do {
      const r = await call('usage/overview', { days, after });
      after = r.next;
      turns += r.turns;
      tokens += r.tokens;
      unmetered += r.unmetered;
      unpriced += r.unpriced;
      unreadable += r.unreadable;
      for (const [k, v] of Object.entries(r.cost)) cost[k] = (cost[k] || 0) + v;
    } while (after);
    show(
      days === 1 ? '今日用量' : '近 ' + days + ' 天用量',
      [
        turns + ' 轮对话',
        tokens.toLocaleString() + ' 个已计量 token',
        ...Object.entries(cost).map(([k, v]) => '已记录费用 ' + k + ' ' + v.toFixed(4)),
        ...(unpriced ? [unpriced + ' 轮没有金额记录'] : []),
        ...(unmetered ? [unmetered + ' 轮没有 token 计量'] : []),
        ...(unreadable ? [unreadable + ' 个会话未能读取'] : []),
      ].join('\n')
    );
  }
  async function account() {
    const a = await call('account/summary');
    sheet('DeepSeek 账户', [
      { label: a.status === 'signed-out' ? 'Mac 未登录 DeepSeek' : 'Mac 已保存账号身份' },
      ...(a.wallets || []).map((w) => ({ label: w.currency + ' ' + w.balance, hint: '余额' })),
      ...(a.bonus || []).map((w) => ({ label: w.currency + ' ' + w.balance, hint: '赠送余额' })),
      ...(a.status !== 'signed-out' && a.balanceStatus !== 'ready' ? [{ label: '账户当前未返回余额' }] : []),
      ...(a.usageUrl
        ? [row('打开官方用量页', () => window.open(a.usageUrl, '_blank', 'noopener,noreferrer'))]
        : []),
    ]);
  }
  async function prefs(provider) {
    const r = await call('preferences/list', { provider });
    const items = r.items.map((p) => {
      async function save(value) {
        if (value !== null && value !== p.current) {
          await call('preferences/set', { provider, ns: p.ns, key: p.key, value, revision: p.revision });
        }
        await prefs(provider);
      }
      return row(
        p.title,
        async () => {
          if (p.kind === 'number') return save(await editNumber(p));
          sheet(
            p.title,
            p.choices.map((v) => ({
              ...row(optionName(v), () => save(v)),
              selected: v === p.current,
            }))
          );
        },
        optionName(p.current)
      );
    });
    if (!provider)
      items.unshift(
        row(
          '长任务过程播报',
          async () => {
            await call('preferences/narration', { enabled: !r.narration });
            await prefs();
          },
          optionName(r.narration)
        )
      );
    sheet(provider ? '模型附加选项' : '宿主偏好', items);
  }
  async function modelRoute() {
    const r = await client.models(chat()?.newChat ? undefined : chat()?.id);
    const c = r.current || r.default;
    if (!c?.provider || !c?.model) throw new Error('请先在输入框选择模型');
    return { provider: c.provider, model: c.model };
  }
  async function phoneModel() {
    const current = chat();
    const route = await modelRoute();
    async function askModel(session) {
      const text = await ask('单独提问 · ' + route.model,'',true);
      if (!text) return;
      const result = await client.call('model/request', { ...route, text, session },
        { signal: AbortSignal.timeout(100000) });
      show('单独回复 · ' + route.model, result.text);
    }
    sheet('单独询问 · ' + route.model, [
      row('仅发送本次问题', () => askModel()),
      ...(current && !current.newChat ? [row('带当前会话最近正文', () => askModel(current.id),
        '最多 12 条用户和助手正文，回复仅在此处显示')] : []),
    ]);
  }
  async function worktree() {
    const c = getSession(),
      args = { session: c.id, workspace: c.cwd },
      r = await call('worktree/status', args);
    const run = async (op, more = {}) => {
      await call('worktree/' + op, { ...args, ...more });
      notice('工作树操作已完成');
      await worktree();
    };
    const tree = r.tree;
    sheet('会话工作树', [
      ...(r.actions || []).map(op=>{const label={cancel:'取消工作树请求',stop:'停止创建工作树',continue:'回到项目继续'}[op];return row(label,async()=>{if(confirm(label+'？')) await run(op,{confirm:true});});}),
      ...(tree
        ? [
            { label: tree.branch, hint: tree.status },
            ...(tree.path ? [row('工作树位置', () => show('工作树位置', tree.path))] : []),
            ...(tree.status === 'ready'
              ? [
                  row('在工作树中对话', async () => {
                    if (confirm('登记这个工作树并在其中新建对话？')) await startWorktreeChat(tree.path);
                  }),
                ]
              : []),
          ]
        : []),
      ...(r.native || !tree
        ? [
            row('创建会话工作树', async () => {
              const branch = await ask(
                r.native ? '基准分支' : '新工作树分支',
                r.native ? 'HEAD' : 'mobile-' + c.id.slice(-8)
              );
              if (branch) await run('create', { branch, from: branch });
            }),
          ]
        : []),
      ...(r.native || tree?.status === 'failed' ? [row('重试工作树', () => run('retry'))] : []),
      ...(r.native || tree?.status === 'cleaned' ? [row('恢复工作树', () => run('restore'))] : []),
      ...(r.native || tree?.status === 'ready'
        ? [
            row('清理工作树', async () => {
              if (!confirm('清理工作树目录并保留分支？')) return;
              const revision = r.native ? await ask('宿主工作树修订号') : '';
              if (r.native && !revision) return;
              await run('clean', r.native ? {revision:Number(revision)} : {});
            }),
          ]
        : []),
    ]);
  }
  async function hygiene() {
    const path = workspace(),
      r = await call('writes/status', { workspace: path });
    sheet('项目整理', [
      row(
        r.paused ? '恢复手机写入' : '暂停手机写入',
        async () => {
          await call('writes/set', { workspace: path, paused: !r.paused });
          await hygiene();
        },
        path
      ),
      row('归档列表整理', async () => {
        const a = await call('archive/preview');
        const update = async (op) => {
          if (
            !confirm(op === 'clear' ? '收起目前已归档的 ' + a.count + ' 个会话？' : '重新显示已收起的归档？')
          )
            return;
          await call('archive/' + op, { confirm: true, revision: a.revision });
          await refresh();
          notice('归档列表已更新');
        };
        sheet('归档列表整理', [
          row('收起已归档会话', () => update('clear'), a.count + ' 个'),
          ...(a.queued
            ? [
                row(
                  '取消待维护计划',
                  async () => {
                    await call('archive/cancel', { confirm: true, revision: a.revision });
                    notice('清理计划已取消');
                  },
                  a.queued + ' 个'
                ),
              ]
            : []),
          ...(a.count && !a.queued
            ? [
                row('安排停机清理宿主归档', async () => {
                  if (!confirm('将这 ' + a.count + ' 个已归档会话列入 Mac 停机清理计划？')) return;
                  const r = await call('archive/schedule', { confirm: true, revision: a.revision });
                  show(
                    '等待 Mac 停机维护',
                    r.queued +
                      ' 个会话已登记。退出 DSH 后在本项目运行 node scripts/archive-maintenance.js，日志会移到 Mac 回收目录。'
                  );
                }),
              ]
            : []),
          ...(a.hidden ? [row('恢复显示', () => update('undo'), a.hidden + ' 个')] : []),
        ]);
      }),
      row('电脑收件箱', inbox),
    ]);
  }
  async function inbox() {
    const r = await call('inbox/list');
    sheet('电脑收件箱', [
      row('按保留期限清理', () =>
        sheet(
          '保留最近',
          [1, 7, 30, 90].map((days) =>
            row(days + ' 天', async () => {
              if (confirm('删除收件箱中超过 ' + days + ' 天的文件？')) {
                const v = await call('inbox/clean', { days, confirm: true });
                notice('已清理 ' + v.removed + ' 个文件');
                await inbox();
              }
            })
          )
        )
      ),
      row(
        '自动清理',
        () =>
          sheet(
            '自动清理',
            [0, 7, 30, 90].map((days) =>
              row(days ? '保留 ' + days + ' 天' : '关闭', async () => {
                if (!days || confirm('定期清理超过 ' + days + ' 天的收件箱文件？')) {
                  await call('inbox/retention', { days, confirm: true });
                  await inbox();
                }
              })
            )
          ),
        r.auto ? r.auto + ' 天' : '关闭'
      ),
      ...r.items.map((i) => ({ label: i.name, hint: i.date + ' · ' + i.bytes + ' B' })),
    ]);
  }
  async function devices() {
    const r = await call('devices/list');
    sheet(
      '已配对设备',
      r.items.map((d) =>
        row(
          d.name,
          () =>
            sheet(d.name, [
              { label: '配对时间', hint: when(d.paired) },
              ...(!d.self
                ? [
                    row('撤销此设备', async () => {
                      if (confirm('撤销 ' + d.name + ' 的配对？')) {
                        await call('devices/revoke', { id: d.id, confirm: true });
                        await devices();
                      }
                    }),
                  ]
                : []),
            ]),
          d.self ? '本机' : d.tier
        )
      )
    );
  }
  async function releases() {
    const r = await call('release/status'),
      c = r.candidate;
    const choose = async (choice) => {
      await call('release/choose', { sha256: c.sha256, choice });
      await releases();
    };
    sheet('自有网关版本', [
      { label: '当前运行 ' + r.version },
      ...(c
        ? [
            { label: '候选 ' + c.version, hint: '签名已验证' },
            ...c.features.map((label) => ({ label })),
            {
              label:
                r.decision?.sha256 === c.sha256
                  ? r.decision.choice === 'defer'
                    ? '已延后'
                    : '已请求在 Mac 应用'
                  : '待决定',
            },
            row('请求在 Mac 应用', () => choose('request')),
            row('延后这个版本', () => choose('defer')),
          ]
        : [{ label: '自有发布源暂无候选版本' }]),
    ]);
  }
  function services() {
    const certificate = async () => {
      const {lanCertificate} = await client.call('routes/list',{lanCertificate:true});
      if (!lanCertificate) throw new Error('请在电脑的手机网关中导出局域网证书');
      download(new Blob([bytes(lanCertificate)],{type:'application/pkix-cert'}),'Codex-Mobile-LAN.cer');
    };
    const automaticTls = client.info?.capabilities?.automaticLanTls || client.entries.some(e => publicLanRoute(e.origin));
    const certRows = !automaticTls && client.info?.capabilities?.lanCertificate ? [row('下载这台电脑的局域网证书',certificate)] : [];
    const change = async origin => {
      let blockedByPage = false;
      const policyViolation = event => {
        if (event.disposition !== 'report' && event.effectiveDirective === 'connect-src' &&
            (event.blockedURI === origin || event.blockedURI?.startsWith(origin + '/'))) blockedByPage = true;
      };
      if (isLanOrigin(origin)) window.addEventListener('securitypolicyviolation',policyViolation);
      try { await client.selectRoute(origin); }
      catch (error) {
        if (!isLanOrigin(origin)) throw error;
        const reason = blockedByPage ? '当前手机页面的连接策略拦住了这个地址。请在「功能自检」加载手机更新。' :
          error.status ? '网关返回 HTTP ' + error.status + '。' :
          error.message?.includes('身份不符') ? '这个地址响应的电脑与当前配对不符。' :
          '请在这台电脑所在的 Wi-Fi 下打开检测页。正常时会看到网关版本。';
        sheet('局域网连接未成功',[
          {label:reason,hint:origin},
          row('打开局域网检测页',()=>window.open(origin+'/api/m/v1/health','_blank','noopener,noreferrer')),
          ...(!automaticTls && certRows.length ? [{label:'旧版局域网入口使用这台电脑签发的证书。'}] : []),
          row('自动选择可用线路',()=>change('')),
          ...certRows, row('重试局域网',()=>change(origin)), row('返回线路列表',services)
        ]);
        return;
      } finally { window.removeEventListener('securitypolicyviolation',policyViolation); }
      window.dispatchEvent(new Event('replica-route-changed'));
      notice('已连接到 '+client.activeOrigin);
      services();
    };
    const entries = [{origin:client.origin,name:'当前主屏幕地址'},...client.entries.filter(e => e.origin !== client.origin)];
    sheet('电脑与线路',[
      {label:'自动选择线路',selected:!client.preferred,hint:client.activeOrigin,run:() => change('')},
      ...entries.map(e => ({label:e.name,hint:e.origin,selected:client.preferred === e.origin,run:() => change(e.origin)})),
      row('刷新已登记线路',async () => { await client.refreshRoutes(); services(); }),
      row('已登记的电脑与服务',otherServices),
    ]);
  }
  async function otherServices() {
    const data = await call('services/list');
    const r = {items:data.items.filter(s => s.kind !== 'route')};
    sheet(
      '电脑与线路',
      r.items.length
        ? r.items.map((s) =>
            row(
              s.name,
              async () => {
                if (s.url) {
                  if (s.kind === 'computer') location.assign(s.url);
                  else window.open(s.url, '_blank', 'noopener,noreferrer');
                  return;
                }
                const page = await call('services/preview', { id: s.id });
                if (!page.type.startsWith('text/html')) {
                  show(s.name, page.body);
                  return;
                }
                const dialog = document.getElementById('service-preview'),
                  frame = dialog.querySelector('iframe');
                const template = document.createElement('template');
                template.innerHTML = page.body;
                template.content
                  .querySelectorAll(
                    'script,iframe,meta,link,base,object,embed,noscript,svg,math,template,audio,video,source,portal'
                  )
                  .forEach((n) => n.remove());
                for (const node of template.content.querySelectorAll('*')) {
                  for (const attr of [...node.attributes])
                    if (
                      !['class', 'id', 'style', 'alt', 'title', 'colspan', 'rowspan', 'open'].includes(
                        attr.name
                      ) &&
                      !(
                        node.tagName === 'IMG' &&
                        attr.name === 'src' &&
                        /^data:image\/(png|jpeg|webp|gif);base64,/i.test(attr.value)
                      )
                    )
                      node.removeAttribute(attr.name);
                }
                const policy =
                  "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'\">";
                frame.srcdoc =
                  policy +
                  '<meta name="viewport" content="width=device-width,initial-scale=1">' +
                  template.innerHTML;
                document.getElementById('preview-name').textContent = s.name;
                dialog.querySelector('button').onclick = () => dialog.close();
                dialog.addEventListener('close', () => frame.removeAttribute('srcdoc'), { once: true });
                dialog.showModal();
              },
              { computer: '前往配对', desktop: '桌面网页', preview: '开发预览' }[s.kind]
            )
          )
        : [{ label: 'Mac 还没有登记远程电脑或服务' }]
    );
  }
  async function packageFile(slug) {
    const r = await call('ext/package', { slug });
    download(
      zipFiles(
        r.files.map((f) => ({ name: f.name, bytes: bytes(f.data) })),
        true
      ),
      slug + '.zip'
    );
  }
  return {
    saveReply,
    exportChat,
    activity,
    prefs,
    modelRoute,
    worktree,
    hygiene,
    devices,
    releases,
    services,
    phoneModel,
    packageFile,
    usage: () =>
      sheet('用量与账户', [
        ...[
          [1, '今天'],
          [7, '近 7 天'],
          [30, '近 30 天'],
        ].map(([days, label]) => row(label, () => usage(days))),
        row('DeepSeek 余额与用量', account),
      ]),
  };
}
