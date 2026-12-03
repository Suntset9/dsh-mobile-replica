import { phoneEntry } from './computer-routes.js';

const layout = `
  <div class="gw-content">
    <header class="gw-header">
      <div><h1>手机网关</h1>
        <p class="gw-host"><span class="gw-dot" data-field="dot" hidden></span><span data-field="connection" role="status">正在读取网关…</span></p>
      </div>
      <div class="gw-release"><span class="gw-version" data-field="version" title="当前运行的网关版本"></span>
        <a data-field="release" href="https://github.com/Suntset9/dsh-mobile-replica/releases/latest" target="_blank" rel="noopener noreferrer">GitHub 发行版</a>
        <button type="button" class="gw-secondary" data-field="check">检查更新</button></div>
    </header>
    <section class="gw-update" data-field="update-section" hidden aria-label="插件更新">
      <span data-field="check-state" role="status"></span>
      <button type="button" class="gw-primary" data-field="update" hidden>安装新版</button>
      <span data-field="update-state" role="status"></span>
      <details data-field="update-history" hidden><summary>更新历史</summary><pre data-field="update-log"></pre><button type="button" class="gw-text" data-field="copy-log">复制日志</button></details>
    </section>
    <div class="gw-error" data-field="load-error" role="alert" hidden>
      <span data-field="error-message"></span><button type="button" class="gw-text" data-field="retry">重试</button>
    </div>
    <section class="gw-pair">
      <div class="gw-pair-top">
        <div><h2>配对新设备</h2><p class="gw-hint" data-field="pair-state">新设备默认拥有完整管理权限，可在下方按设备调整。</p></div>
        <button type="button" class="gw-primary" data-field="gen" disabled>生成配对码</button>
      </div>
      <div class="gw-pair-result" data-field="pair-result" hidden>
        <div class="gw-qr" data-field="qr" hidden><svg role="img" aria-label="这台电脑的配对二维码" shape-rendering="crispEdges"><path fill="none" stroke="#000"/></svg></div>
        <div class="gw-pair-body">
          <p data-field="pair-instruction">扫描二维码连接这台电脑</p>
          <p class="gw-hint">配对码剩余 <time class="gw-time" data-field="left" role="timer"></time></p>
          <details data-field="manual"><summary>手动配对</summary>
            <code class="gw-code" data-field="code"></code>
            <div class="gw-copy-actions">
              <button type="button" class="gw-secondary" data-field="copy-code">复制配对码</button>
              <button type="button" class="gw-text" data-field="copy-link">复制配对链接</button>
            </div>
            <code class="gw-code" data-field="manual-link" hidden></code>
          </details>
          <div class="gw-hint" data-field="copy-status" role="status"></div>
        </div>
      </div>
      <p class="gw-error-text" data-field="pair-error" role="alert" hidden></p>
    </section>
    <section class="gw-section" data-field="codex-section" hidden>
      <h2>Codex 服务</h2>
      <div class="gw-pair-top"><p class="gw-hint" data-field="codex-state" role="status"></p>
        <div><a class="gw-text" data-field="codex-panel" target="_blank" rel="noopener noreferrer" hidden>打开 Codex 网关</a>
        <button type="button" class="gw-secondary" data-field="codex-start">启动服务</button>
        <button type="button" class="gw-secondary" data-field="codex-stop">停止托管</button></div>
      </div>
      <p class="gw-error-text" data-field="codex-error" role="alert" hidden></p>
    </section>
    <section class="gw-section" data-field="admin-section" hidden>
      <h2>网页后台</h2>
      <label class="gw-admin-consent"><input type="checkbox" data-field="admin-enabled">允许后台聊天</label>
      <p class="gw-hint" data-field="admin-account"></p>
      <label class="gw-admin-consent" data-field="workspace-consent"><input type="checkbox" data-field="admin-workspace">完整工作台</label>
      <p class="gw-hint" data-field="workspace-hint">授权同一账号使用这台电脑上的文件、终端和审批等工作台功能。</p>
      <p class="gw-error-text" data-field="admin-error" role="alert" hidden></p>
    </section>
    <section class="gw-section">
      <h2>已配对设备 <span class="gw-count" data-field="dev-count"></span></h2>
      <div class="gw-table">
        <div class="gw-columns" data-field="columns" aria-hidden="true" hidden>
          <span>设备</span><span>访问权限</span><span></span>
        </div>
        <ul class="gw-devices" data-field="devices" aria-label="已配对设备"></ul>
        <p class="gw-empty" data-field="empty">正在读取设备…</p>
      </div>
    </section>
    <section class="gw-section">
      <h2>连接信息</h2>
      <dl class="gw-network">
        <div data-field="entry-row" hidden><dt>手机主屏幕入口</dt><dd data-field="entry"></dd></div>
        <div data-field="lan-row" hidden><dt>局域网入口</dt><dd data-field="lan"></dd></div>
        <div data-field="lan-ip-row" hidden><dt>当前局域网监听</dt><dd data-field="lan-ip"></dd></div>
        <div data-field="cert-row" hidden><dt>iPhone 局域网信任证书</dt><dd><a href="/m/panel/lan-certificate" download="DSH-Mobile-LAN.cer">导出此电脑的证书</a></dd></div>
        <div><dt>默认工作区</dt><dd data-field="workspace">—</dd></div>
        <div><dt>电脑编号</dt><dd data-field="host">—</dd></div>
        <div><dt>协议</dt><dd data-field="protocol">—</dd></div>
      </dl>
    </section>
  </div>
  <template data-field="device-row">
    <li class="gw-device">
      <div class="gw-device-info">
        <strong class="gw-device-name"></strong>
        <div class="gw-device-meta"><time></time><span class="gw-device-id"></span></div>
      </div>
      <label class="gw-permission"><span class="gw-compact-label">访问权限</span><span class="gw-select-wrap">
        <select class="gw-select">
          <option value="readonly">只读</option><option value="approve">只读与审批</option>
          <option value="standard">日常会话</option><option value="full">完整管理</option>
        </select>
      </span></label>
      <button type="button" class="gw-revoke">撤销</button>
      <div class="gw-confirm" hidden>
        <span>撤销后，这台设备需要重新配对。</span>
        <button type="button" class="gw-secondary gw-cancel">取消</button>
        <button type="button" class="gw-confirm-revoke">确认撤销</button>
      </div>
      <span class="gw-row-error gw-error-text" role="alert" hidden></span>
    </li>
  </template>`;

const pairedTime = new Intl.DateTimeFormat('zh-CN', {
  month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
});

export function mountGateway(root) {
  root.innerHTML = layout; // Static markup. All values from the gateway are inserted as text.
  const ui = Object.fromEntries([...root.querySelectorAll('[data-field]')].map(el => [el.dataset.field, el]));
  if (root.hasAttribute('data-standalone-gateway')) {
    for (const [id, element] of Object.entries(ui)) element.id = id;
  }
  const life = new AbortController();
  const rows = new Map();
  let latest, installing=false, installError='', lookup=0;
  let status, pair, generating = false, refreshId = 0, pollTimer, clock;
  let savingConsent = false, changingCodex = false;
  function showCompanion(state) {
    ui['codex-section'].hidden = !state;
    if (!state) return;
    const {online, phase, message} = state;
    const details = [message];
    if (online) details.push('v'+online.version, ...(state.enabled ? [] : ['网关仍在线']), online.network,
      online.enrolled === undefined ? '' : online.enrolled ? '已登记到电脑管理' : '等待目录登记');
    ui['codex-state'].textContent = details.filter(Boolean).join(' · ');
    ui['codex-start'].hidden = state.enabled && !['error','missing'].includes(phase);
    ui['codex-start'].textContent = state.enabled ? '重新检查' : '启动服务';
    ui['codex-stop'].hidden = !state.enabled;
    ui['codex-start'].disabled = ui['codex-stop'].disabled = changingCodex;
    ui['codex-panel'].hidden = !online;
    if (online) ui['codex-panel'].href = 'http://127.0.0.1:'+online.port+'/m/settings.html';
    else ui['codex-panel'].removeAttribute('href');
  }
  async function controlCodex(action) {
    if (changingCodex) return;
    changingCodex=true; showCompanion(status?.companion); ui['codex-error'].hidden=true;
    try { await request('codex-service',{action}); }
    catch (e) { ui['codex-error'].textContent=e.message; ui['codex-error'].hidden=false; }
    finally { changingCodex=false; await refresh(); }
  }
  ui['codex-start'].onclick=()=>controlCodex('start');
  ui['codex-stop'].onclick=()=>controlCodex('stop');

  async function request(action, body) {
    const response = await fetch('/m/panel/' + action, {
      method: body === undefined ? 'GET' : 'POST', cache: 'no-store',
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      signal: AbortSignal.any([life.signal, AbortSignal.timeout(10000)]),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) throw new Error(data?.error || '网关请求失败（HTTP ' + response.status + '）');
    if (!data) throw new Error('网关返回了无法读取的响应');
    return data;
  }

  function countDevices() {
    ui['dev-count'].textContent = String(rows.size);
    ui.columns.hidden = !rows.size;
    ui.empty.hidden = !!rows.size;
    ui.empty.textContent = '还没有已配对的设备';
  }

  function deviceRow(id) {
    const el = ui['device-row'].content.firstElementChild.cloneNode(true);
    const select = el.querySelector('select'), revoke = el.querySelector('.gw-revoke');
    const confirm = el.querySelector('.gw-confirm'), cancel = el.querySelector('.gw-cancel');
    const remove = el.querySelector('.gw-confirm-revoke'), error = el.querySelector('.gw-row-error');
    let savedTier, saving = false;
    function pending(value) {
      saving = value;
      for (const control of [select, revoke, cancel, remove]) control.disabled = value;
    }
    function showError(e) { error.textContent = e.message; error.hidden = false; }
    select.onchange = async () => {
      const tier = select.value;
      pending(true); error.hidden = true;
      try { savedTier = (await request('access', { id, tier })).tier; void refresh(); }
      catch (e) { if (!life.signal.aborted) showError(e); }
      finally { select.value = savedTier; pending(false); }
    };
    revoke.onclick = () => { confirm.hidden = false; revoke.hidden = true; cancel.focus(); };
    cancel.onclick = () => { confirm.hidden = true; revoke.hidden = false; revoke.focus(); };
    remove.onclick = async () => {
      pending(true); error.hidden = true;
      try {
        await request('revoke', { id });
        if (life.signal.aborted) return;
        const next = (el.nextElementSibling || el.previousElementSibling)?.querySelector('select') || ui.gen;
        el.remove(); rows.delete(id); countDevices(); next.focus(); void refresh();
      } catch (e) { if (!life.signal.aborted) showError(e); }
      finally { pending(false); }
    };
    const shortId = el.querySelector('.gw-device-id');
    shortId.textContent = '编号 ' + id.slice(0, 8); shortId.title = id;
    return { el, update(device) {
      const name = device.name || '未命名设备';
      el.querySelector('.gw-device-name').textContent = name;
      select.setAttribute('aria-label', name + '的访问权限');
      const time = el.querySelector('time');
      const paired = new Date(device.paired);
      time.hidden = !device.paired || !Number.isFinite(paired.getTime());
      if (!time.hidden) {
        time.dateTime = paired.toISOString();
        time.textContent = pairedTime.format(paired) + ' 配对';
      }
      if (!saving) {
        savedTier = device.tier || 'standard';
        if (select.value !== savedTier) select.value = savedTier;
      }
    } };
  }

  function renderUpdate() {
    const phase=status?.update?.phase;
    const active=['starting','downloading','verifying','installing','activating'].includes(phase);
    const log=status?.update?.log || [];
    const needsAttention = active || ['waiting','restart','failed','rolled-back'].includes(phase);
    const updateMessage = installError || (needsAttention ? status.update.message || log.at(-1) : '') || '';
    const installedTarget = phase === 'waiting' || phase === 'restart';
    ui.update.hidden=!status?.canUpdate || !latest?.available || (latest.unavailable && !latest.offlineReady) ||
      (installedTarget && (status.service !== 'codex-mobile' || status.update.target === latest.latest)) || status.version===latest.latest;
    ui['update-section'].hidden=ui.update.hidden && !log.length && !ui['check-state'].textContent && !updateMessage;
    ui.update.disabled=installing || active;
    ui.update.textContent=active ? '正在更新…' : (latest?.offlineReady ? '安装缓存版本 v' : '安装 v')+(latest?.latest || '');
    ui['update-state'].textContent=updateMessage;
    ui['update-history'].hidden=!log.length;
    ui['update-log'].textContent=log.join('\n');
  }
  async function checkRelease(force) {
    const id = ++lookup;
    if (force) {
      ui.check.disabled = true;
      ui['check-state'].textContent = '正在检查 GitHub…';
      renderUpdate();
    }
    try {
      const info = await request(force ? 'release?force=1' : 'release');
      if (life.signal.aborted || id !== lookup) return;
      latest = info;
      if ((info.unavailable && !info.offlineReady) || !info.latest) throw new Error('GitHub 暂时不可用');
      ui.release.textContent = info.available && !info.offlineReady ? '有新版 v'+info.latest+' ↗' : 'GitHub 发行版';
      if(typeof info.url==='string' && /^https:\/\/github\.com\/Suntset9\/dsh-mobile-replica\/releases(?:$|\/)/.test(info.url))ui.release.href=info.url;
      ui.release.classList.toggle('gw-release-new', info.available);
      ui['check-state'].textContent = info.offlineReady ? '无法连接 GitHub，本机已验证 v'+info.latest+' 的安装包' : force
        ? (info.available ? '发现新版 v'+info.latest : '当前 v'+info.installed+'，没有可用更新') : '';
    } catch {
      if (life.signal.aborted || id !== lookup) return;
      latest = null;
      ui.release.textContent = 'GitHub 发行版';
      ui.release.classList.remove('gw-release-new');
      ui['check-state'].textContent = '无法检查 GitHub，请稍后重试';
    } finally {
      if (!life.signal.aborted && id === lookup) {
        ui.check.disabled = false;
        renderUpdate();
        if (force) window.dispatchEvent(new Event('dsh-mobile-replica:release'));
      }
    }
  }
  ui.check.onclick = () => checkRelease(true);
  ui.update.onclick=async () => {
    if (!latest?.available || installing) return;
    installing=true;installError='';renderUpdate();
    try { status.update=await request('update',{version:latest.latest});renderUpdate(); await refresh(); }
    catch(e) { installError=e.message; }
    finally { installing=false;renderUpdate();schedule(); }
  };
  ui['copy-log'].onclick=()=>navigator.clipboard.writeText(ui['update-log'].textContent)
    .then(()=>{ui['copy-log'].textContent='已复制';}).catch(()=>{ui['update-log'].focus();});
  function renderStatus(data) {
    if (status && data.service === 'codex-mobile' && status.version !== data.version) {
      ++lookup;
      latest=null; installError='';
      ui.check.disabled=false;
      ui.release.textContent='GitHub 发行版'; ui.release.classList.remove('gw-release-new');
      ui['check-state'].textContent='已切换至 v'+data.version;
      void checkRelease(false);
    }
    status = data;renderUpdate();
    ui['admin-section'].hidden = !data.adminChat;
    if (data.adminChat) {
      if (!savingConsent) {
        ui['admin-enabled'].checked = data.adminChat.enabled;
        ui['admin-workspace'].checked = data.adminChat.scope === 'workspace';
      }
      ui['workspace-consent'].hidden = ui['workspace-hint'].hidden = !Object.hasOwn(data.adminChat,'scope');
      ui['workspace-hint'].textContent = data.adminChat.defaultWorkspace
        ? '已登记的个人网关默认允许聊天、文件、终端和审批。可在这里关闭后台访问，或只保留聊天。'
        : '授权同一账号使用这台电脑上的文件、终端和审批等工作台功能。';
      ui['admin-account'].textContent = '用 GitHub @' + data.adminChat.login + ' 登录管理后台后，可查看这台电脑的会话并收发消息。';
    }
    showCompanion(data.companion);
    const codex = data.service === 'codex-mobile';
    ui.check.hidden = ui.release.hidden = codex && !data.canUpdate;
    if (codex && standalone) document.title = '手机网关 · Codex';
    ui['cert-row'].hidden=!!data.network?.automaticLanTls || !((codex || data.network?.platform==='win32') && data.lanAddresses?.length);
    ui.version.textContent = data.version ? 'v' + data.version : '';
    ui.connection.textContent = [data.network?.label, data.network?.status].filter(Boolean).join(' · ') || (codex ? 'Codex · 本机网关' : '本机网关');
    ui.dot.hidden = !data.network?.origin;
    const entry = data.phoneEntry || (data.network ? phoneEntry : '');
    ui['entry-row'].hidden = !entry; ui.entry.textContent = entry;
    ui['lan-row'].hidden = !data.lan?.length; ui.lan.textContent = (data.lan || []).join('\n');
    ui['lan-ip-row'].hidden = !data.lanAddresses?.length;
    ui['lan-ip'].textContent = (data.lanAddresses || []).join(' · ');
    ui.workspace.textContent = data.workspace || '—';
    ui.host.textContent = data.hostId ? data.hostId.slice(0, 12) : '—';
    ui.host.title = data.hostId || '';
    ui.protocol.textContent = data.protocol || '—';
    const waitingForTunnel = !!(data.network && !data.network.origin);
    ui.gen.disabled = generating || waitingForTunnel;
    ui.gen.textContent = waitingForTunnel ? '等待公网连接' : pair ? '重新生成' : '生成配对码';
    const devices = data.devices || [];
    const present = new Set(devices.map(d => d.id));
    for (const [id, row] of rows) {
      if (!present.has(id)) { row.el.remove(); rows.delete(id); }
    }
    devices.forEach((device, index) => {
      const row = rows.get(device.id) || deviceRow(device.id);
      rows.set(device.id, row); row.update(device);
      const at = ui.devices.children[index];
      if (at !== row.el) ui.devices.insertBefore(row.el, at || null);
    });
    countDevices();
  }

  function schedule() {
    clearTimeout(pollTimer);
    if (!life.signal.aborted && !document.hidden && (!status || pair || status.companion || status.canUpdate || status.network?.platform==='win32' || (status.network && !status.network.origin)))
      pollTimer = setTimeout(refresh, 3000);
  }
  async function refresh() {
    const id = ++refreshId;
    try {
      const data = await request('status');
      if (life.signal.aborted || id !== refreshId) return;
      renderStatus(data); ui['load-error'].hidden = true;
    } catch (e) {
      if (life.signal.aborted || id !== refreshId) return;
      ui['error-message'].textContent = '无法读取网关状态。' + e.message;
      ui['load-error'].hidden = false;
    } finally { if (id === refreshId) schedule(); }
  }
  function tick() {
    const left = Math.max(0, Math.ceil((pair.expiresAt - Date.now()) / 1000));
    ui.left.textContent = Math.floor(left / 60) + ':' + String(left % 60).padStart(2, '0');
    if (left) return;
    clearInterval(clock); pair = null;
    ui['pair-result'].hidden = true; showPairQr('');
    ui.code.textContent = ''; ui['manual-link'].textContent = '';
    ui['pair-state'].textContent = '配对码已过期，可以重新生成。'; schedule();
  }
  function showPairQr(markup) {
    const svg = ui.qr.firstElementChild, path = svg.firstElementChild;
    path.removeAttribute('d');
    ui.qr.hidden = true;
    if (!markup) return false;
    // qrcode returns a square viewBox and one stroked path containing all dark modules.
    // Copy only their geometry. Drawing inline also works when Harness blocks image URLs.
    const source = new DOMParser().parseFromString(markup, 'image/svg+xml').documentElement;
    const viewBox = source.getAttribute('viewBox') || '';
    const [, width, height] = /^0 0 (\d+) (\d+)$/.exec(viewBox) || [];
    const modules = source.querySelector('path[stroke]')?.getAttribute('d');
    if (source.localName !== 'svg' || !width || width !== height || !modules) return false;
    svg.setAttribute('viewBox', viewBox);
    path.setAttribute('d', modules);
    ui.qr.hidden = false;
    return true;
  }
  ui.gen.onclick = async () => {
    generating = true; ui.gen.disabled = true; ui['pair-error'].hidden = true;
    try {
      const data = await request('pair', {});
      if (life.signal.aborted) return;
      pair = data; ui.code.textContent = data.code;
      const hasQr = showPairQr(data.svg);
      ui['pair-instruction'].textContent = hasQr ? '在 iPhone 主屏幕图标里选择「扫码配对」' : '请复制下方配对码，在要连接的设备上粘贴';
      ui.manual.open = !hasQr;
      ui['pair-result'].hidden = false;
      ui['copy-link'].hidden = !data.target || data.target === data.code;
      ui['manual-link'].hidden = true; ui['manual-link'].textContent = ''; ui['copy-status'].textContent = '';
      ui['pair-state'].textContent = '此码五分钟内可使用一次，新设备默认拥有完整管理权限。';
      ui.gen.textContent = '重新生成'; clearInterval(clock); clock = setInterval(tick, 1000); tick(); schedule();
    } catch (e) {
      if (!life.signal.aborted) { ui['pair-error'].textContent = e.message; ui['pair-error'].hidden = false; }
    } finally { generating = false; ui.gen.disabled = !status || !!(status.network && !status.network.origin); }
  };
  async function copy(value, description) {
    if (!value) return;
    try { await navigator.clipboard.writeText(value); ui['copy-status'].textContent = description + '已复制'; }
    catch {
      if (value === pair?.target) { ui['manual-link'].textContent = value; ui['manual-link'].hidden = false; }
      ui['copy-status'].textContent = '请选择上方文字复制。';
    }
  }
  ui['copy-code'].onclick = () => copy(pair?.code, '配对码');
  ui['copy-link'].onclick = () => copy(pair?.target, '配对链接');
  ui.retry.onclick = refresh;
  ui['admin-workspace'].onchange = ui['admin-enabled'].onchange = async ({target}) => {
    const workspace = target === ui['admin-workspace'] && target.checked;
    const enabled = workspace || ui['admin-enabled'].checked;
    savingConsent = ui['admin-enabled'].disabled = ui['admin-workspace'].disabled = true;
    ui['admin-error'].hidden = true;
    try { await request('admin-chat', {enabled, scope:workspace ? 'workspace' : 'chat'}); }
    catch (error) {
      ui['admin-enabled'].checked = !!status?.adminChat?.enabled;
      ui['admin-workspace'].checked = status?.adminChat?.scope === 'workspace';
      ui['admin-error'].textContent = error.message; ui['admin-error'].hidden = false;
    } finally { savingConsent = ui['admin-enabled'].disabled = ui['admin-workspace'].disabled = false; await refresh(); }
  };
  void checkRelease(false);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void refresh(); }, { signal: life.signal });
  window.addEventListener('focus', refresh, { signal: life.signal });
  void refresh();
  return () => { life.abort(); clearTimeout(pollTimer); clearInterval(clock); root.replaceChildren(); };
}

const standalone = globalThis.document?.querySelector('[data-standalone-gateway]');
if (standalone) mountGateway(standalone);
