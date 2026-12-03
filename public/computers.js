import { openMobileDb } from './outbox.js';
import { hostOf, listComputers, saveComputer } from './paired-computers.js';
import { MobileClient } from './client.js';
import { isLanOrigin } from './computer-routes.js';
import { fleetMembers, fleetOwner, fleetViewer, syncOwnedFleet, readFleet, takeInvitation,
  claimViewer, rememberViewerList, forgetViewer, inviteViewer, revokeViewers } from './computer-fleet.js';

const $ = id => document.getElementById(id);
const localTime = value => new Date(value).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false});
const seenTime = value => new Date(value).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false});
const media = matchMedia('(prefers-color-scheme: dark)');
function theme() {
  const choice = localStorage.getItem('replica-theme');
  const dark = choice === 'dark' || (choice !== 'light' && media.matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.querySelector('meta[name="theme-color"]').content = dark ? '#151619' : '#ffffff';
}
theme(); media.addEventListener('change',theme);

let db, scope, owner, viewer, devices = [], batch, timer, expiry, layout, claimError;
const rows = new Map();
function note(message) {
  $('fleet-notice').textContent = message;
  $('fleet-notice').hidden = !message;
}
function el(tag, cls, text) {
  const item = document.createElement(tag);
  if (cls) item.className = cls;
  if (text) item.textContent = text;
  return item;
}
function machineName(member) {
  return (member.engine === 'codex' ? member.label.replace(/\s*·\s*Codex$/i,'') : member.label) || '电脑 · ' + member.host.slice(0,6);
}
function render(members) {
  const key = JSON.stringify([scope,members]);
  if (layout === key) return;
  layout = key;
  rows.clear();
  const groups = new Map(), contents = document.createDocumentFragment();
  for (const member of [...members].sort((a,b)=> machineName(a).localeCompare(machineName(b),'zh-CN') || a.engine.localeCompare(b.engine))) {
    const name = machineName(member);
    let group = groups.get(name);
    if (!group) {
      group = el('section','fleet-group');
      const heading = el('h3'), icon = el('i','symbol mac-icon');
      icon.setAttribute('aria-hidden','true');
      heading.append(icon,document.createTextNode(name)); group.append(heading);
      groups.set(name,group); contents.append(group);
    }
    const row = el('div','fleet-service'), codex = member.engine === 'codex';
    row.dataset.host = member.host;
    const logo = codex ? el('img','fleet-logo') : el('span','fleet-logo brand-mark');
    if (codex) { logo.src = '/m/chatgpt-app.png'; logo.alt = ''; }
    else logo.setAttribute('aria-hidden','true');
    const info = el('div'), title = codex ? 'Codex' : 'DeepSeek Harness';
    const detail = el('small','service-detail');
    info.append(el('strong','',title),detail);
    const end = el('div','service-end'), status = el('span','fleet-status');
    end.append(status);
    if (scope === 'local') {
      const open = el('button','','打开会话');
      open.type = 'button'; open.setAttribute('aria-label','打开 ' + name + ' 的 ' + title + ' 会话');
      open.onclick = async () => {
        open.disabled = true;
        try {
          const expected = devices.find(d => hostOf(d) === member.host);
          const device = (await listComputers(db)).find(d => hostOf(d) === member.host && d.id === expected?.id);
          if (!device) throw new Error('这份配对已变更，请刷新清单');
          await saveComputer(db,{...device,host:member.host},{select:true});
          location.assign('/m/');
        } catch (error) { note(error.message); open.disabled = false; }
      };
      end.append(open);
    }
    row.append(logo,info,end); group.append(row);
    rows.set(member.host,{status,detail});
  }
  $('fleet-list').replaceChildren(contents);
}
function state(host, kind, text, detail = '') {
  const row = rows.get(host);
  if (!row) return;
  row.status.dataset.state = kind;
  row.status.textContent = text;
  row.detail.textContent = [host.slice(0,6),detail].filter(Boolean).join(' · ');
}
function presence(host, data, now) {
  if (!data?.seen) return state(host,'unknown','尚无上报');
  if (data.stopped) return state(host,'stopped','已停止','停止于 ' + seenTime(data.stopped));
  const fresh = now - data.seen <= 120000;
  state(host, fresh ? 'running' : 'stale', fresh ? '运行中' : '心跳超时','上次上报 ' + seenTime(data.seen));
}
async function inspect(device, signal) {
  const host = hostOf(device), savedAt = 'fleet-seen:' + host + '/' + device.id;
  const probe = new MobileClient();
  probe.device = {...device,host};
  try {
    await probe.connect(host,undefined,{signal,persist:false});
    await probe.call('device/access',{}, {signal:AbortSignal.any([signal,AbortSignal.timeout(4500)]),reconnected:true});
    if (signal.aborted) return;
    sessionStorage.setItem(savedAt,String(Date.now()));
    const route = ['127.0.0.1','localhost','[::1]'].includes(new URL(probe.activeOrigin).hostname)
      ? '本机' : isLanOrigin(probe.activeOrigin) ? '局域网' : '公网';
    state(host,'running','运行中',route + ' · ' + probe.handshakeMs + ' ms');
  } catch (error) {
    if (signal.aborted) return;
    const last = Number(sessionStorage.getItem(savedAt));
    if (error.status === 401) state(host,'revoked','需重新配对');
    else state(host,'unreachable','暂不可达',last ? '上次连通 ' + seenTime(last) : '');
  }
}
async function inspectAll(signal) {
  const queue = [...devices];
  const next = async () => {
    while (queue.length && !signal.aborted) await inspect(queue.shift(),signal);
  };
  await Promise.all(Array.from({length:Math.min(queue.length,4)},next));
}

function controls(members) {
  const shared = scope === 'shared';
  $('fleet-scope').textContent = shared ? '已授权此浏览器查看 · 原手机离线时仍可刷新' : '此浏览器已配对的电脑与服务';
  $('fleet-pair').hidden = shared;
  $('fleet-invite').hidden = shared || !members.length;
  $('fleet-revoke').hidden = shared || !owner?.stamp;
  $('change-scope').hidden = !viewer || viewer.id === owner?.id || (!devices.length && !owner);
  $('change-scope').textContent = shared ? '查看本机配对' : '查看共享清单';
  if (shared) hideLink();
  $('fleet-empty').hidden = !!members.length;
  $('fleet-empty').textContent = shared ? '原手机的配对清单为空。' :
    '此浏览器还没有配对。可以添加一台电脑，或在原手机的「电脑管理」生成查看链接，在这里打开。';
}
function progress(checked) {
  const running = [...rows.values()].filter(r=>r.status.dataset.state === 'running').length;
  $('fleet-summary').textContent = checked ? running + ' / ' + rows.size + ' 项运行中' : rows.size + ' 项服务';
}
async function refresh() {
  clearTimeout(timer);
  batch?.abort();
  if (!db || document.hidden) return;
  const stop = batch = new AbortController(), signal = stop.signal;
  $('fleet-refresh').disabled = true;
  note(claimError || '');
  try {
    const claim = takeInvitation();
    if (claim) { await claimViewer(db,claim); scope = 'shared'; }
    const read = await Promise.all([listComputers(db),fleetOwner(db),fleetViewer(db)]);
    if (signal.aborted) return;
    [devices,owner,viewer] = read;
    if (!viewer || viewer.id === owner?.id) scope = 'local';
    else scope ||= 'shared';
    const shared = scope === 'shared';
    let members = shared ? viewer.members || [] : fleetMembers(devices);
    render(members); controls(members); progress(false);
    for (const m of members) state(m.host,'unknown',navigator.onLine ? '检查中' : '本机离线');
    $('fleet-updated').textContent = '';
    if (!navigator.onLine) { note('本机离线，联网后会重新检查服务。'); return; }
    if (shared) {
      let snapshot;
      try { snapshot = await readFleet(viewer,AbortSignal.any([signal,AbortSignal.timeout(8000)])); }
      catch (error) {
        if (signal.aborted) return;
        if ([403,404].includes(error.status)) {
          await forgetViewer(db,viewer);
          render([]); controls([]); progress(false);
          $('fleet-empty').textContent = '查看授权已失效，请在原手机生成新的查看链接。';
        } else for (const m of members) state(m.host,'unknown','状态未知');
        throw error;
      }
      if (signal.aborted) return;
      members = snapshot.members;
      await rememberViewerList(db,viewer,members);
      if (signal.aborted) return;
      render(members); controls(members);
      for (const m of members) {
        if (m.slot) presence(m.host,snapshot.presence[m.slot],snapshot.now);
        else state(m.host,'unknown','仅配对端可检测');
      }
      $('fleet-updated').textContent = '更新于 ' + localTime(Date.now()) + ' · 网关每分钟上报，超过两分钟显示心跳超时。';
    } else {
      const syncing = owner ? syncOwnedFleet(db).then(saved => saved && readFleet(saved,AbortSignal.any([signal,AbortSignal.timeout(8000)]))).catch(error => {
        if (!signal.aborted) note('共享清单尚未同步。' + error.message);
      }) : null;
      const [,snapshot] = await Promise.all([inspectAll(signal),syncing]);
      if (signal.aborted) return;
      for (const member of members) {
        const report = snapshot?.presence[member.slot];
        if (report && rows.get(member.host)?.status.dataset.state === 'unreachable') {
          if (report.stopped) presence(member.host,report,snapshot.now);
          else if (snapshot.now - report.seen <= 120000)
            state(member.host,'stale','线路未连通','网关于 ' + seenTime(report.seen) + ' 上报');
        }
      }
      $('fleet-updated').textContent = members.length ? '检查于 ' + localTime(Date.now()) + ' · 每 30 秒刷新' : '';
    }
    progress(true);
  } catch (error) {
    if (!signal.aborted) note(error.message);
  } finally {
    if (!signal.aborted) {
      $('fleet-refresh').disabled = false;
      if (!document.hidden) timer = setTimeout(refresh,30000);
    }
  }
}
function hideLink() {
  clearTimeout(expiry); $('share-url').value = ''; $('fleet-link').hidden = true;
}
$('fleet-invite').onclick = async () => {
  const button = $('fleet-invite'); button.disabled = true;
  try {
    hideLink(); note('');
    const link = await inviteViewer(db);
    owner = await fleetOwner(db);
    if (scope !== 'local') return;
    $('fleet-revoke').hidden = false;
    $('share-url').value = link.url;
    $('link-expiry').textContent = localTime(link.until) + ' 前有效，限一个浏览器首次使用。';
    $('fleet-link').hidden = false; $('copy-fleet').focus();
    expiry = setTimeout(hideLink,Math.max(0,link.until-Date.now()));
  } catch (error) { note(error.message); }
  finally { button.disabled = false; }
};
$('copy-fleet').onclick = async () => {
  try { await navigator.clipboard.writeText($('share-url').value); note('查看链接已复制'); }
  catch { $('share-url').focus(); $('share-url').select(); note('请复制选中的完整链接'); }
};
$('fleet-revoke').onclick = async () => {
  if (!owner || !confirm('收回这份清单的所有浏览器查看授权，并使未使用的查看链接失效？')) return;
  try {
    owner = await revokeViewers(db,owner); hideLink();
    $('fleet-revoke').hidden = true; note('已收回其他浏览器的查看授权');
  }
  catch (error) { note(error.message); }
};
$('change-scope').onclick = () => { scope = scope === 'shared' ? 'local' : 'shared'; refresh(); };
$('fleet-refresh').onclick = refresh;
for (const name of ['online','offline','pageshow']) addEventListener(name,refresh);
document.addEventListener('visibilitychange',refresh);
addEventListener('pagehide',() => { clearTimeout(timer); batch?.abort(); });
try { takeInvitation(); } catch (error) { claimError = error.message; }
try { db = await openMobileDb(); await refresh(); } catch (error) { note(error.message); }
