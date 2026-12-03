const permissionNames = {
  'read-only': '仅可查看',
  'workspace-write': '工作区内修改',
  'danger-full-access': '完全权限',
  auto: '自动审查',
  custom: '自定义权限',
};
const agentNames = { standard: '标准模式', minimal: '极简模式', creative: '创造模式' };
const local = (name) => (typeof name === 'string' ? name : name?.['zh-CN'] || name?.zh || name?.en || '');
export function modeLabel(kind, id, options = []) {
  const name = local(options.find((row) => row.id === id)?.name);
  if (kind === 'agent') return (name && name !== id ? name : agentNames[id]) || name || id || 'Agent 预设';
  return (
    (name && name !== id && !/^(read only|workspace write|full access)$/i.test(name)
      ? name
      : permissionNames[id]) ||
    name ||
    id ||
    '访问权限'
  );
}

export function composerModes({ client, chat, hasTurn, createDraft, remember, failed }) {
  const el = (id) => document.getElementById(id),
    agent = el('agent-chip'),
    access = el('access-chip'),
    dialog = el('mode-dialog');
  const rows = el('mode-options'),
    note = el('mode-note'),
    footer = el('mode-default'),
    gate = el('mode-confirm');
  const stateKey = () =>
    JSON.stringify([client.device?.host, client.device?.id, chat()?.id, !!chat()?.newChat]);
  const owner = () => JSON.stringify([client.device?.host, client.device?.id]);
  let data,
    dataKey,
    catalog,
    catalogOwner,
    kind,
    revision = 0,
    saving = false,
    proposal = null,
    anchor;
  const draft = () => !chat() || !!chat().newChat;
  function canPickAgent() {
    if (client.engine === 'codex' || client.allows?.('session/modes') === false) return false;
    if (draft()) return !chat()?.queued;
    return dataKey === stateKey() && catalog?.agentLocked === false && !hasTurn();
  }
  function syncAgent() {
    agent.hidden = !canPickAgent();
    if (agent.hidden && kind === 'agent' && dialog.open) close();
  }
  const selected = () => {
    const cv = chat()?.initialModes;
    if (kind === 'default') return data.permissionDefault;
    if (kind === 'agent') return draft() ? (cv?.agentPreset ?? data.agentDefault) : data.agentCurrent;
    return draft() ? (cv?.permissionPreset ?? data.permissionDefault) : data.permissionCurrent;
  };
  function close() {
    ++revision;
    proposal = null;
    saving = false;
    agent.setAttribute('aria-expanded', 'false');
    access.setAttribute('aria-expanded', 'false');
    if (dialog.open) dialog.close();
  }
  function paint() {
    syncAgent();
    access.hidden = client.engine === 'codex';
    if (access.hidden) return;
    const cached = catalogOwner === owner() ? catalog : null,
      active = dataKey === stateKey() ? data : null;
    const a = draft() ? chat()?.initialModes?.agentPreset || cached?.agentDefault : active?.agentCurrent;
    const p = draft()
      ? chat()?.initialModes?.permissionPreset || cached?.permissionDefault
      : active?.permissionCurrent;
    el('agent-label').textContent = modeLabel('agent', a, cached?.agents);
    agent.setAttribute(
      'aria-label',
      'Agent 预设，当前' + (a ? modeLabel('agent', a, cached?.agents) : '待同步')
    );
    const name = p ? modeLabel('permission', p, cached?.permissions) : '待同步';
    const runtime = active?.permissionRuntime || cached?.permissionRuntime;
    const warning = runtime === 'modified' ? '未隔离' : runtime && runtime !== 'verified' ? '未验证' : '';
    el('access-state').textContent = warning;
    el('access-state').hidden = !warning;
    access.classList.toggle('mode-warning', !!warning);
    access.setAttribute(
      'aria-label',
      '会话访问权限，' + (warning ? warning + '，Mac 登记值' : '当前') + name
    );
    access.title = '会话访问权限 · ' + (warning || name);
  }
  async function read() {
    const key = stateKey(),
      device = client.device;
    if (!device?.id || client.allows?.('session/modes') === false) return null;
    if (!client.info || !navigator.onLine) {
      if (draft() && catalogOwner === owner() && catalog)
        return {
          ...catalog,
          agentLocked: false,
          agentCurrent: catalog.agentDefault,
          permissionCurrent: catalog.permissionDefault,
        };
      throw new Error('连接 Mac 后可查看此会话的模式');
    }
    const result = await client.call('session/modes', draft() ? {} : { session: chat().id });
    if (key !== stateKey() || device !== client.device) return null;
    data = result;
    dataKey = key;
    catalog = result;
    catalogOwner = owner();
    paint();
    return result;
  }
  function refresh() {
    paint();
    if (client.engine !== 'codex') void read().catch(() => {});
  }
  function reset() {
    close();
    data = catalog = dataKey = catalogOwner = null;
    paint();
  }
  function position() {
    if (!dialog.open || !anchor) return;
    const viewport = window.visualViewport,
      top = viewport?.offsetTop || 0,
      left = viewport?.offsetLeft || 0;
    const width = viewport?.width || innerWidth,
      height = viewport?.height || innerHeight,
      rect = anchor.getBoundingClientRect();
    const edge = 8, gap = 6, first = top + edge, last = top + height - edge;
    const aboveEnd = Math.min(rect.top - gap, last), belowStart = Math.max(rect.bottom + gap, first);
    const above = aboveEnd - first, below = last - belowStart;
    const up = above >= 185 || above >= below;
    // With a magnified viewport or keyboard, use the available screen if neither side fits the menu.
    const compact = Math.max(above, below) < 185;
    const room = compact ? last - first : up ? above : below;
    dialog.style.width = Math.max(0, Math.min(328, width - 2 * edge)) + 'px';
    dialog.style.maxHeight = Math.max(0, Math.min(440, room)) + 'px';
    const box = dialog.getBoundingClientRect();
    dialog.style.left = Math.max(left + edge, Math.min(rect.left, left + width - box.width - edge)) + 'px';
    dialog.style.top = (compact ? last - box.height : up ? aboveEnd - box.height : belowStart) + 'px';
  }
  function status(message) {
    note.textContent = message || '';
    note.hidden = !message;
  }
  function reason() {
    if (kind !== 'agent' && data?.permissionRuntime === 'modified')
      return 'Mac 的文件与执行保护已被修改。以下为桌面登记值，当前无法限制工作区写入。';
    if (kind !== 'agent' && data?.permissionRuntime !== 'verified')
      return '此宿主的权限保护尚未通过验证，访问模式仅供查看。';
    if (!data?.canManage) return '这台手机可查看模式。更改需要 Mac 手机网关授予「完整管理」。';
    if (kind !== 'default' && chat()?.queued) return '首条消息已加入发件箱，送达后可查看会话设置。';
    if (kind === 'agent' && !draft() && data.agentLocked)
      return '首轮已经开始。可在新对话发送第一条消息前选择 Agent 预设。';
    if (kind !== 'agent' && !draft() && !data.permissionCurrent && kind !== 'default')
      return 'Mac 未提供此会话的访问模式。';
    if ((!client.info || !navigator.onLine) && (!draft() || kind === 'default')) return '连接 Mac 后可更改。';
    return '';
  }
  function addRow(option, index, inherited = false) {
    const line = document.createElement('div'),
      check = document.createElement('span'),
      label = document.createElement('span'),
      pick = document.createElement('button');
    line.className = 'mode-row';
    pick.type = 'button';
    pick.className = 'mode-select';
    const active = inherited
      ? !chat()?.initialModes?.[kind === 'agent' ? 'agentPreset' : 'permissionPreset']
      : selected() === option.id &&
        (!draft() ||
          kind === 'default' ||
          !!chat()?.initialModes?.[kind === 'agent' ? 'agentPreset' : 'permissionPreset']);
    pick.setAttribute('aria-pressed', String(active));
    check.textContent = active ? '✓' : '';
    check.className = 'mode-check';
    check.setAttribute('aria-hidden', 'true');
    label.textContent = inherited
      ? '跟随 Mac 默认 · ' + modeLabel(kind, option.id, kind === 'agent' ? data.agents : data.permissions)
      : modeLabel(kind, option.id, kind === 'agent' ? data.agents : data.permissions);
    pick.append(check, label);
    pick.disabled = !!reason();
    pick.onclick = () => choose(option, inherited);
    line.append(pick);
    rows.append(line);
    const detail = local(option.description);
    if (detail && !inherited) {
      const more = document.createElement('button'),
        body = document.createElement('p');
      more.type = 'button';
      more.className = 'mode-detail';
      more.setAttribute('aria-label', '查看' + label.textContent + '说明');
      more.setAttribute('aria-expanded', 'false');
      more.textContent = '⌄';
      body.id = 'mode-detail-' + index;
      body.className = 'mode-description';
      body.hidden = true;
      body.textContent = detail;
      more.setAttribute('aria-controls', body.id);
      more.onclick = () => {
        body.hidden = !body.hidden;
        more.setAttribute('aria-expanded', String(!body.hidden));
        position();
      };
      line.append(more);
      rows.append(body);
    }
  }
  function render() {
    rows.replaceChildren();
    proposal = null;
    gate.hidden = true;
    rows.hidden = false;
    el('mode-title').textContent =
      kind === 'agent' ? 'Agent 预设' : kind === 'default' ? '新会话默认权限' : '会话访问权限';
    footer.hidden =
      kind !== 'permission' ||
      data?.permissionRuntime !== 'verified' ||
      !data?.permissions.some((p) => p.defaultable);
    if (data) {
      const options =
        kind === 'agent' ? data.agents : data.permissions.filter((o) => kind !== 'default' || o.defaultable);
      const def = kind === 'agent' ? data.agentDefault : data.permissionDefault;
      if (draft() && kind !== 'default' && options.length && def)
        addRow(options.find((o) => o.id === def) || { id: def }, -1, true);
      options.forEach((o, i) => addRow(o, i));
      status(
        !options.length
          ? '这台 Mac 未提供可选项。'
          : reason() || (kind === 'default' ? '用于此后新建的会话。' : '')
      );
    } else status('正在读取 Mac 设置…');
    position();
  }
  async function open(view, pickedId) {
    if (!chat() && view !== 'default') await createDraft();
    if (view === 'agent' && !canPickAgent()) return;
    close();
    const seq = revision,
      key = stateKey();
    kind = view;
    anchor = view === 'agent' ? agent : access;
    anchor.setAttribute('aria-expanded', 'true');
    data = null;
    dialog.showModal();
    render();
    dialog.focus({ preventScroll: true });
    try {
      const next = await read();
      if (seq !== revision || key !== stateKey() || !dialog.open || !next) return;
      data = next;
      dataKey = key;
      render();
      if (view === 'agent' && pickedId && !reason()) {
        const option = data.agents.find((item) => item.id === pickedId);
        if (option) await apply(option, false, false);
        else status('该预设已在 Mac 上移除，请重新选择。');
      }
    } catch (error) {
      if (seq === revision && key === stateKey()) {
        data = null;
        render();
        status(error.message);
      }
    }
  }
  async function apply(option, inherited, confirmed) {
    if (saving || reason()) return;
    const seq = revision,
      key = stateKey(),
      target = chat();
    saving = true;
    dialog.setAttribute('aria-busy', 'true');
    try {
      if (kind === 'default') {
        await client.call('permission/default', {
          id: option.id,
          expected: data.permissionDefault,
          confirmed,
        });
      } else if (draft()) {
        if (!target || target.queued) return;
        const field = kind === 'agent' ? 'agentPreset' : 'permissionPreset',
          modes = { ...target.initialModes };
        if (inherited) delete modes[field];
        else modes[field] = option.id;
        if (kind === 'permission') {
          if (!inherited && confirmed) modes.confirmedPermission = true;
          else delete modes.confirmedPermission;
        }
        if (Object.keys(modes).length) target.initialModes = modes;
        else delete target.initialModes;
        remember(target);
      } else if (kind === 'agent') {
        await client.call('preset/select', { session: target.id, id: option.id });
      } else {
        await client.call('permission/select', {
          session: target.id,
          id: option.id,
          expected: data.permissionCurrent,
          confirmed,
        });
      }
      if (key !== stateKey() || seq !== revision) return;
      if (!draft() || kind === 'default') await read();
      if (seq !== revision || key !== stateKey()) return;
      paint();
      close();
    } catch (error) {
      if (seq === revision && key === stateKey()) {
        await read().catch(() => {});
        render();
        status(error.message || '设置失败，请重试');
      }
    } finally {
      if (seq === revision) saving = false;
      dialog.removeAttribute('aria-busy');
    }
  }
  function choose(option, inherited) {
    if (saving || reason()) return;
    const pinned = draft() && kind !== 'default' && !inherited && !chat()?.initialModes?.permissionPreset;
    if (!inherited && option.id === selected() && (!draft() || kind === 'default')) {
      close();
      return;
    }
    if (kind !== 'agent' && option.confirm && (option.id !== selected() || pinned)) {
      proposal = { option, inherited };
      rows.hidden = true;
      footer.hidden = true;
      gate.hidden = false;
      status('');
      el('mode-ack').checked = false;
      el('mode-accept').disabled = true;
      el('mode-confirm-text').textContent =
        (kind === 'default' ? '随后新建的会话' : '此会话') +
        (option.id === 'auto'
          ? '将使用 Mac 提供的自动审查，可在工作区外操作。'
          : '将可以在工作区外读写文件或执行命令。');
      position();
      el('mode-ack').focus();
      return;
    }
    void apply(option, inherited, !!option.confirm);
  }
  el('mode-ack').onchange = () => {
    el('mode-accept').disabled = !el('mode-ack').checked;
  };
  el('mode-accept').onclick = () => {
    if (proposal && el('mode-ack').checked) void apply(proposal.option, proposal.inherited, true);
  };
  el('mode-cancel').onclick = render;
  footer.onclick = () => {
    kind = 'default';
    render();
  };
  agent.onclick = () => void open('agent').catch(failed);
  access.onclick = () => void open('permission').catch(failed);
  el('mode-close').onclick = close;
  dialog.addEventListener('cancel', (e) => {
    e.preventDefault();
    close();
  });
  dialog.addEventListener('click', (e) => {
    if (e.target !== dialog) return;
    const b = dialog.getBoundingClientRect();
    if (e.clientX < b.left || e.clientX > b.right || e.clientY < b.top || e.clientY > b.bottom) close();
  });
  dialog.addEventListener('close', () => {
    if (!dialog.open) {
      agent.setAttribute('aria-expanded', 'false');
      access.setAttribute('aria-expanded', 'false');
    }
  });
  window.visualViewport?.addEventListener('resize', position);
  window.visualViewport?.addEventListener('scroll', position);
  window.addEventListener('resize', position);
  return { open, close, refresh, reset, canPickAgent, syncAgent };
}
