import {directoryLanName, tokenPattern, validReader} from './computer-routes.js';

const endpoint = '/directory/v1/admin';
const $ = id => document.getElementById(id);
const el = (tag, cls, text) => { const node = document.createElement(tag); if (cls) node.className = cls; if (text) node.textContent = text; return node; };
const engine = {codex:'Codex', dsh:'DeepSeek Harness'}, platform = {win32:'Windows', darwin:'macOS', linux:'Linux'};
const reasons = {expired:'登录链接已过期，请再登录一次。', cancelled:'已取消 GitHub 登录。', denied:'此 GitHub 账号没有管理权限。',
  exchange:'暂时无法从 GitHub 换取登录凭据，请重新登录。', profile:'GitHub 暂时无法返回账号信息，请重新登录。',
  session:'账号已核对，暂时无法保存本次登录，请重试。', setup:'GitHub 登录正在配置中，请稍后重试。'};
const url = new URL(location.href);
const outcome = new URLSearchParams(url.hash.slice(1)).get('signin');
const reason = reasons[outcome];
if (outcome) history.replaceState(null,'','/admin');
if (reason) $('login-message').textContent = reason;
let services = [], now = 0, filter = 'all', selected, timer, sequence = 0;
let readingPairings = false;
const serviceGroups = Object.entries({...engine, unknown:'类型待上报'}).map(([type, label]) => {
  const panel = $('service-group').content.firstElementChild.cloneNode(true);
  const heading = panel.querySelector('strong'), icon = panel.querySelector('.service-icon');
  heading.textContent = label; heading.id = 'group-' + type;
  panel.setAttribute('aria-labelledby', heading.id);
  panel.dataset.engine = type;
  if (type === 'unknown') icon.append(el('i','mark'));
  else {
    const image = el('img'); image.alt = '';
    image.src = type === 'codex' ? '/m/chatgpt-app.png' : '/m/whale-badge.png';
    icon.append(image);
  }
  panel.hidden = true;
  $('services').append(panel);
  return {type, panel, count:panel.querySelector('.group-count'), rows:panel.querySelector('.group-rows'), browseOpen:true};
});
let previousSearch = '';
function status(item) {
  if (item.registration === 'disabled') return ['disabled','已停用登记'];
  if (item.registration === 'pending') return ['pending','待批准'];
  if (!item.published) return ['waiting','等待首次上报'];
  if (item.stopped) return ['stopped','已停止'];
  return now - item.seen <= 120000 ? ['running','运行中'] : ['stale','心跳超时'];
}
function name(item) {
  return item.alias || item.name || (item.registration === 'pending' ? '待识别的登记申请' : '未命名网关');
}
function unidentified(item) {
  return !item.alias && !item.name && !engine[item.engine];
}
function moment(stamp) {
  if (!stamp) return '尚无记录';
  return new Intl.DateTimeFormat('zh-CN', {month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}).format(stamp);
}
function identifiers(s) {
  const list = el('dl','identifiers');
  for (const [label,id,length] of [['电脑编号',s.fingerprint,12],['登记编号',s.id,8]]) {
    const pair = el('div'), value = el('dd',id ? 'identifier' : 'missing',id ? id.slice(0,length) : '未上报');
    if (id) value.title = id;
    pair.append(el('dt','',label),value);
    list.append(pair);
  }
  return list;
}
function serviceRows(items) {
  const rows = document.createDocumentFragment();
  for (const s of items) {
    const [state, label] = status(s);
    const row = el('article','row'), info = el('div','identity');
    const detail = [platform[s.platform], s.version && 'v' + s.version];
    const title = el('strong','',name(s));
    if (s.registration === 'approved' && !s.historical && tokenPattern.test(s.id)) {
      const link = el('a','chat-link');
      const target = new URLSearchParams({registration:s.id,label:[name(s),engine[s.engine]].filter(Boolean).join(' · ')});
      if (tokenPattern.test(s.fingerprint || '')) target.set('computer',s.fingerprint);
      link.href = (target.has('computer') ? '/admin/conversation#' : '/admin/chat#') + target;
      link.dataset.serviceId = s.id;
      link.setAttribute('aria-label','打开会话 · ' + target.get('label'));
      link.append(title,el('span','chat-arrow','›'));
      link.lastChild.setAttribute('aria-hidden','true');
      info.append(link);
    } else info.append(title);
    if (s.adminChat) detail.push(s.adminWorkspace ? '完整工作台' : '后台可聊');
    else if (state === 'running' && s.fingerprint) detail.push('等待后台连接');
    const description = detail.filter(Boolean).join(' · ');
    if (description) info.append(el('span','detail',description));
    info.append(identifiers(s));
    const manage = el('button','manage','管理');
    manage.dataset.serviceId = s.id;
    manage.setAttribute('aria-label',['管理 ' + name(s), engine[s.engine] || s.id.slice(0,8)].join(' · '));
    manage.onclick = ()=>openEditor(s);
    row.append(info,el('span','state ' + state,label),el('span','seen',moment(s.seen)),manage);
    rows.append(row);
  }
  return rows;
}
function showServices(items, query) {
  for (const group of serviceGroups) {
    const matches = items.filter(item => (Object.hasOwn(engine,item.engine) ? item.engine : 'unknown') === group.type);
    if (query !== previousSearch) {
      // Reveal search hits even when their group was folded. Clearing the search restores the list.
      if (!previousSearch) group.browseOpen = group.panel.open;
      group.panel.open = query ? true : group.browseOpen;
    }
    group.panel.hidden = !matches.length;
    group.count.textContent = matches.length + ' 个服务';
    group.rows.replaceChildren(serviceRows(matches));
  }
  previousSearch = query;
}
function render() {
  const registered = [], pending = [], history = [];
  for (const service of services) {
    if (service.registration === 'pending') pending.push(service);
    else if (service.historical) history.push(service);
    else registered.push(service);
  }
  const groups = {all:registered, running:registered.filter(item => status(item)[0] === 'running'), pending};
  for (const button of document.querySelectorAll('[data-filter]')) {
    button.setAttribute('aria-pressed', String(button.dataset.filter === filter));
    button.querySelector('span').textContent = groups[button.dataset.filter].length;
  }
  const query = $('lookup').value.trim();
  const label = query.toLowerCase();
  const selectedRows = query ? services.filter(item =>
    [item.fingerprint,item.id].some(id => id?.startsWith(query)) ||
    [item.name,item.alias,engine[item.engine]].some(value => value?.toLowerCase().includes(label))
  ) : groups[filter];
  $('filters').hidden = !!query;
  $('search-results').hidden = !query;
  $('search-results').textContent = query ? '搜索结果 ' + selectedRows.length : '';
  showServices(selectedRows, query);
  $('empty').hidden = selectedRows.length > 0;
  const empty = {all:'目前没有已登记的服务。',running:'目前没有正在上报的服务。',pending:'目前没有待批准的申请。'};
  $('empty').textContent = query ? '没有匹配的服务。' : empty[filter];
  $('history').hidden = !!query || filter !== 'all' || !history.length;
  $('history-count').textContent = history.length;
  const historyList = $('history-services');
  historyList.replaceChildren();
  if (!$('history').hidden && $('history').open) historyList.append(serviceRows(history));
}
function signedOut() {
  services = []; showServices([], ''); $('history-services').replaceChildren();
  $('lookup').value = '';
  $('history').open = false; $('console').hidden = true; $('gate').hidden = false;
  if ($('editor').open) $('editor').close();
}
async function api(path, data) {
  const options = {credentials:'same-origin',cache:'no-store',redirect:'error',signal:AbortSignal.timeout(12000)};
  if (data) Object.assign(options,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
  const reply = await fetch(endpoint + path, options);
  if (reply.status === 401) { signedOut(); throw Object.assign(new Error('请使用 GitHub 登录。'),{unauthorized:true}); }
  if (!reply.ok) throw Error(reply.status === 409 ? '服务登记状态已变化，请刷新后重试。' : '请求失败，请重试。');
  return reply.json();
}
async function identifyFromPairings(items) {
  if (readingPairings) return;
  const missing = new Map(items.filter(s => s.registration !== 'disabled' && (!s.name || !s.engine || !s.fingerprint)).map(s => [s.id,s]));
  if (!missing.size) return;
  readingPairings = true;
  let db, changed = false;
  try {
    const [{openMobileDb},{hostOf,listComputers}] = await Promise.all([
      import('./outbox.js'), import('./paired-computers.js'),
    ]);
    db = await openMobileDb();
    for (const device of await listComputers(db)) {
      if ($('console').hidden || !validReader(device.discovery) || !device.label || typeof device.label !== 'string') continue;
      const slot = device.discovery.id, record = missing.get(slot), fingerprint = hostOf(device);
      if (!record || !tokenPattern.test(fingerprint) || (record.fingerprint && record.fingerprint !== fingerprint)) continue;
      // DSH predates the engine field in the pairing store. Codex pairings have
      // recorded their engine since the first release that supported them.
      const engine = device.engine || 'dsh';
      if (!['codex','dsh'].includes(engine) || (record.engine && record.engine !== engine)) continue;
      const name = (engine === 'codex' ? device.label.replace(/\s*·\s*Codex$/i,'') : device.label).trim();
      if (!name) continue;
      try {
        await api('/' + slot + '/identify',{name,engine,fingerprint});
        changed = true;
      } catch (error) { if (error.unauthorized) break; }
    }
  } catch { /* The registry still works in a fresh browser or with storage disabled. */ }
  finally { db?.close(); readingPairings = false; }
  if (changed && !$('console').hidden) void refresh();
}
async function refresh() {
  clearTimeout(timer);
  if (document.hidden) return;
  const run = ++sequence;
  $('refresh').disabled = true;
  try {
    const data = await api('');
    if (run !== sequence) return;
    now = data.now; services = data.services;
    $('gate').hidden = true; $('console').hidden = false; $('account').textContent = '@' + data.login;
    $('notice').textContent = ''; $('retry').hidden = true;
    const focused = document.activeElement.closest('.manage,.chat-link');
    render();
    if (focused) document.querySelector(focused.localName + '[data-service-id="' + CSS.escape(focused.dataset.serviceId) + '"]')?.focus({preventScroll:true});
    $('stamp').textContent = '更新于 ' + moment(now) + ' · 每 30 秒刷新。超过两分钟未上报的服务显示为心跳超时。';
    void identifyFromPairings(services);
  } catch (e) {
    if (run !== sequence) return;
    $('notice').textContent = e.unauthorized ? '' : '无法读取最新状态，请检查网络后重试。';
    $('retry').hidden = !!e.unauthorized;
  } finally {
    if (run === sequence) {
      $('refresh').disabled = false;
      if (!$('console').hidden && !document.hidden) timer = setTimeout(refresh,30000);
    }
  }
}
const actions = {pending:['approve','批准登记','批准后，此网关可向公网目录发布线路。'],
  approved:['disable','停用登记','停用后，目录将停止提供该服务的线路。电脑上的进程和原有设备配对由本机管理。'],
  disabled:['restore','恢复登记','恢复后，服务可以重新上报线路。']};
function openEditor(s) {
  selected = s;
  $('service-title').textContent = [name(s), engine[s.engine]].filter(Boolean).join(' · ');
  $('service-id').replaceChildren(identifiers(s));
  $('legacy-lookup').hidden = !!s.fingerprint || !tokenPattern.test(s.id);
  $('legacy-lookup').open = false;
  $('lan-folder').textContent = $('legacy-lookup').hidden ? '' : directoryLanName(s.id);
  $('alias').value = s.alias || ''; $('alias').placeholder = s.name || '电脑名称';
  $('identity-help').hidden = !unidentified(s);
  $('identity-help').textContent = s.registration === 'pending'
    ? '申请方尚未上报电脑名称和服务类型。'
    : '用保存了配对的浏览器登录后台，或在原手机上连接这台电脑，可以补全名称和服务类型。';
  $('admission').hidden = s.owner;
  $('remove-history').hidden = !s.historical;
  const [op,label,detail] = actions[s.registration];
  $('action').dataset.operation = op; $('action').className = op === 'disable' ? 'danger' : '';
  $('action').textContent = label; $('action-detail').textContent = detail; $('edit-result').textContent = '';
  $('editor').showModal();
}
async function edit(operation,data) {
  const item = selected;
  for (const b of $('editor').querySelectorAll('button')) b.disabled = true;
  try {
    await api('/' + item.id + '/' + operation,data);
    if ($('editor').open) $('editor').close();
    if (operation === 'remove') {
      services = services.filter(s => s.id !== item.id);
      render();
    }
    await refresh();
    if (operation === 'remove' && !$('console').hidden && !$('notice').textContent) {
      $('notice').textContent = '已移除历史登记 ' + item.id.slice(0,8) + '。';
      const focusTarget = $('lookup').value ? $('lookup') : $('history').hidden ? $('refresh') : $('history').querySelector('summary');
      focusTarget.focus({preventScroll:true});
    }
  } catch (error) { $('edit-result').textContent = error.message; }
  finally { for (const b of $('editor').querySelectorAll('button')) b.disabled = false; }
}
$('rename').onsubmit = event => { event.preventDefault(); void edit('rename',{alias:$('alias').value}); };
$('action').onclick = () => {
  const op = $('action').dataset.operation;
  if (op === 'disable' && !confirm('停用「' + name(selected) + '」的公网登记？可以稍后恢复。')) return;
  void edit(op,{});
};
$('remove-history').onclick = () => {
  if (selected?.historical && confirm('移除历史登记「' + name(selected) + '」（编号 ' + selected.id.slice(0,8) +
      '）？\n此登记编号将永久停用。电脑本机的配对和会话会保留。')) void edit('remove',{});
};
$('editor').addEventListener('click', e => { if (e.target !== $('editor')) return; const r = e.target.getBoundingClientRect(); if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) e.target.close(); });
for (const button of document.querySelectorAll('[data-filter]')) button.onclick = () => {filter = button.dataset.filter; render();};
$('history').addEventListener('toggle', render);
$('lookup').addEventListener('input', render);
$('refresh').onclick = $('retry').onclick = refresh;
$('logout').onclick = async () => {
  try {
    ++sequence; clearTimeout(timer); await api('/logout',{}); signedOut(); $('notice').textContent = ''; $('login-message').textContent = '已退出登录。';
    if (typeof BroadcastChannel === 'function') {
      const tabs = new BroadcastChannel('dsh-admin-session'); tabs.postMessage('logout'); tabs.close();
    }
  } catch (e) { $('notice').textContent = e.message; }
};
document.addEventListener('visibilitychange',refresh);
addEventListener('pageshow',refresh);
addEventListener('online',refresh);
addEventListener('pagehide',()=>{++sequence; clearTimeout(timer);});
void refresh();
