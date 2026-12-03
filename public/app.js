import { actionSheet, composeViewport, drawerSwipe, imageViewer, messageScroll } from './mobile-ui.js?v=0.24.5';
import { composerModes } from './session-modes.js?v=0.21.5';
import { modelPicker } from './model-picker.js?v=0.17.0';
import { messageTools } from './message-tools.js?v=0.22.0';
import { workspacePicker } from './workspace-picker.js?v=0.17.0';
import { referencePicker } from './references.js';
import { operations } from './operations.js?v=0.21.5';
import { codexTools } from './codex-tools.js';
import { queueComposer } from './queue-composer.js';
import { codexUserText } from './codex-message.js';
import { codexTranscript } from './codex-transcript.js';
import { openMobileDb, outbox, ownerOf } from './outbox.js';
import { phoneDelivery } from './phone-delivery.js';
import { MobileClient } from './client.js?v=0.22.0';
import { markdownView } from './markdown-controls.js?v=0.16.0-ui.1';
import { createBridge } from './bridge.js?v=0.15.2';
import { saveHistory, historyKey, clearHistory } from './offline-history.js';
import { shareImport } from './share-import.js';
import { sidebarFolds } from './sidebar-folds.js';
import { HistoryWindow } from './history.js?v=0.15.2';
import { questionCards, renderQueue } from './interactions.js?v=codex-0.1.7';
import { notificationOpen } from './notification-open.js?v=0.21.4';
import { b64 } from './protocol.js';
import { directoryOrigin, directoryPath, isLanOrigin, phoneEntry, tokenPattern, validAdmission, validReader } from './computer-routes.js';
import { computerPushRegistration, removeComputerPush } from './push-registration.js';
import { bindPairCamera } from './pair-camera.js';
import { hostOf, listComputers, currentComputer, saveComputer, removeComputer, visitedComputers } from './paired-computers.js';
import { managerPath, syncOwnedFleet } from './computer-fleet.js';

const $ = id => document.getElementById(id);
const client = new MobileClient();
bindPairCamera($('camera-pair'),$('scan-pair'),$('code'));
let db, current, chats = [], stream, noticeTimer, busy = false, sending = false, authGeneration = 0;
let pairingFromManager = false;
let registryTarget = location.pathname === '/admin/chat' ? new URLSearchParams(location.hash.slice(1)) : null;
let historyWindow = new HistoryWindow();
let loadingPage = null, nativeStats=null, statsRead=0;
const drafts = new Map();
const localDrafts = new Map();
function clearLocalDrafts() {
  for (const entry of localDrafts.values()) for (const photo of entry.photos) URL.revokeObjectURL(photo.url);
  localDrafts.clear(); drafts.clear();
}
function pendingChat(cwd) {
  const newChat = crypto.randomUUID();
  return { id: 'session-' + newChat, newChat, cwd, title: '新对话', created: Date.now() };
}
async function listedChats(remote, owner) {
  const queued = await outbox(db).list(owner), rows = new Map(remote.map(chat => [chat.id, chat]));
  for (const row of queued) {
    if (row.newChat && !rows.has(row.session)) rows.set(row.session, {
      id: row.session, newChat: row.newChat, queued:true, cwd: row.cwd, created: row.created, initialModes:row.initialModes,
      title: Array.from(row.text || '图片消息').slice(0, 28).join('')
    });
  }
  return [...rows.values()];
}
const viewer = imageViewer($('viewer'), $('viewer-img'), $('thread'));
const markdown = markdownView($('chat'), notice);
const toolbars = messageTools({client, chat: () => current, fork: openBranch, history: historyAction, save:(chat,message)=>ops.saveReply(chat,message), notice, failed});
const modelWrites = new Map();
let lastModelCatalog;
const modelPopup = modelPicker({current: () => current, cached: cachedPickerCatalog, read: readPickerCatalog, apply: chooseModel, providerOptions:p=>ops.providerOptions(p).catch(failed),
  hasProviderOptions:async provider=>client.engine!=='codex' && (await client.call('preferences/list',{provider})).items.length>0});
const modePicker = composerModes({client,chat:()=>current,createDraft:()=>createChat(), failed,
  hasTurn:()=>busy || historyWindow.rows.some(row=>row.role==='user' || row.role==='assistant'),
  remember:chat=>parkDraft(chat,pendingPhotos,$('text').value,state.explicit)});
const timeline = messageScroll($('thread'), $('latest'));
const transcript = codexTranscript($('messages'), {
  markdown, renderComment:renderAssistantBody, reading:timeline.hold,
  inspectCommand:id=>ops.step(id).catch(failed), showChildren:()=>nativeTools.children().catch(failed),
});
const { show: openSheet, whileCurrent: onSheet, dismiss: closeSheet } = actionSheet($('sheet'), $('sheet-title'), $('sheet-list'), $('sheet-back'), $('sheet-close'), failed);
let activeCodexTurn=null, nextMode=null, keepUnread='';
const draftSkills=new Map();
const scopeKey=(id=current?.id)=>JSON.stringify([ownerOf(client.device),id]);
const modeKey=()=> 'codex-follow-up:'+ownerOf(client.device);
function responseMode() { return localStorage.getItem(modeKey())==='steer'?'steer':'queue'; }
function chooseResponseMode() {
  openSheet('回复时发送消息',[['queue','排队，下一轮发送'],['steer','引导当前回复']].map(([value,label])=>({
    label,selected:responseMode()===value,run:()=>{localStorage.setItem(modeKey(),value);controls();}
  })));
}
function skillDraft() {
  const key=scopeKey();
  if(!draftSkills.has(key)) {
    try { draftSkills.set(key,JSON.parse(sessionStorage.getItem('codex-skills:'+key) || '[]')); }
    catch {draftSkills.set(key,[]);}
  }
  return draftSkills.get(key);
}
function setSkillDraft(rows,key=scopeKey()) {
  draftSkills.set(key,rows);
  if(rows.length) sessionStorage.setItem('codex-skills:'+key,JSON.stringify(rows));else sessionStorage.removeItem('codex-skills:'+key);
  if(key===scopeKey()){paintSkills();controls();}
}
function paintSkills() {
  const tray=$('codex-skills'), rows=client.engine==='codex'?skillDraft():[];
  tray.replaceChildren();tray.hidden=!rows.length;
  for(const s of rows) {
    const b=document.createElement('button');b.className='quiet small';b.type='button';b.textContent='$'+s.name+' ×';
    b.setAttribute('aria-label','移除技能 '+s.name);b.onclick=()=>setSkillDraft(rows.filter(r=>r.key!==s.key));tray.append(b);
  }
}
function openNativeSide(session,title,parent) {
  closeSheet();if($('drawer').open) $('drawer').close();
  select({id:session,title:title || '侧边聊天',cwd:parent.cwd,desktopChat:session.startsWith('session-codex-'),sideParent:{id:parent.id,title:parent.title,cwd:parent.cwd,desktopChat:parent.desktopChat}});
}
const nativeTools = codexTools({client,chat:()=>current,sheet:openSheet,onSheet,notice,
  openSide:openNativeSide,queueMode:chooseResponseMode,chooseSkill(s) {
    if(!current) select(pendingChat(state.workspace));
    const old=skillDraft();if(!old.some(r=>r.key===s.key)) setSkillDraft([...old,{key:s.key,name:s.name}]);
    closeSheet();$('text').focus();
  },projects:()=>state.workspaces,refresh:async()=>{await loadWorkspaces();await refreshList();},
  async findItem(id,load=false) {
    const selector='[data-codex-item="'+CSS.escape(id)+'"]',window=historyWindow;
    let item=$('messages').querySelector(selector);
    while(!item && load && window===historyWindow && window.older && $('sheet').open) {
      const before=window.older.beforeSeq;
      await onSheet(loadOlder());
      item=$('messages').querySelector(selector);
      if(before===window.older?.beforeSeq)break;
    }
    if(!item)return false;
    closeSheet();timeline.hold();transcript.reveal(item);item.scrollIntoView({block:'center'});return true;
  },
});
const available = action => client.engine !== 'codex' || nativeTools.supported(action);
const toolsMenu = () => client.engine === 'codex' ? nativeTools.menu() : ops.menu();
function notice(message, sticky) {
  clearTimeout(noticeTimer);
  const toast = $('notice');
  placeNotice();
  toast.textContent = message || ''; toast.hidden = !message;
  if (message && !sticky) noticeTimer = setTimeout(() => { toast.hidden = true; }, 4500);
}
function placeNotice() {
  const activeDialog = document.activeElement?.closest('dialog[open]');
  const target = activeDialog || [...document.querySelectorAll('dialog[open]')].at(-1) || document.querySelector('main');
  if ($('notice').parentElement !== target) target.append($('notice'));
}
document.addEventListener('close', placeNotice, true);
function status(text, live = false) {
  if ($('status').textContent !== text) $('status').textContent = text;
  $('dot').classList.toggle('live', live);
  if ($('drawer').open) paintDevice();
}
function view(paired) {
  const engine = paired && client.engine === 'codex' ? 'codex' : 'dsh';
  if (document.body.dataset.engine !== engine) {
    document.body.dataset.engine = engine;
    const author = engine === 'codex' ? 'Codex' : 'DSH';
    for (const name of document.querySelectorAll('[data-mobile-name]')) name.textContent = author + ' Mobile';
    for (const label of document.querySelectorAll('.speaker')) label.textContent = author;
  }
  if (!paired) { queueEditor.detach(); modePicker.reset(); modelPopup.close(); toolbars.clear(); toolbars.close(); resetPhotos(); }
  if (!paired) for (const modal of document.querySelectorAll('dialog[open]')) modal.close();
  $('pair').hidden = paired; $('chat').hidden = !paired; $('menu').hidden = !paired;
}
function identity(action, value, key = 'current') {
  return new Promise((resolve, reject) => {
    const tx = db.transaction('device', action === 'get' ? 'readonly' : 'readwrite');
    const store = tx.objectStore('device');
    let op;
    if (action === 'get') op = store.get(key);
    if (action === 'put') op = store.put(value, key);
    if (action === 'delete') op = store.delete(key);
    tx.oncomplete = () => resolve(op.result);
    tx.onabort = tx.onerror = () => reject(tx.error || new Error('此浏览器无法保存配对身份'));
  });
}
const hosts = () => listComputers(db);
function syncFleet() {
  if (db && navigator.onLine) void syncOwnedFleet(db).catch(() => { /* Retry on reconnect or in computer management. */ });
}
function computerName(entry, list) {
  const short = hostOf(entry).slice(0, 6);
  if (!entry?.label) return '电脑 · ' + short;
  const duplicate = list.some(other => hostOf(other) !== hostOf(entry) && other.label === entry.label);
  return duplicate ? entry.label + ' · ' + short : entry.label;
}
let switchSerial = 0;
async function switchHost(entry, verified, fromNotification = false) {
  const serial = ++switchSerial;
  const connection=verified || new MobileClient(client.origin);
  let sessions;
  if (!verified && !fromNotification) {
    const saved = (await hosts()).find(device => hostOf(device) === hostOf(entry));
    if (!saved || saved.id !== entry.id) throw new Error('这份配对已变更，请重新选择电脑。');
    entry = saved;
    await connection.resume(entry);
    try { sessions = await connection.call('sessions'); }
    catch (error) {
      if (error.status === 401) throw new Error('这台电脑的配对已失效，请在它的手机网关生成新二维码。');
      throw error;
    }
  }
  if (serial !== switchSerial) return;
  await saveComputer(db, entry, { select: true, paired: !!verified });
  if (verified) syncFleet();
  if (serial !== switchSerial) return;
  parkDraft(current,pendingPhotos,$('text').value,state.explicit);
  if ($('workspace-add').open) $('workspace-add').close();
  queueEditor.detach();
  webPushActive = false; authGeneration++; stream?.abort(); current = null; chats = [];
  client.info=null; renderApprovals([]); ops.clearImages(); $('messages').replaceChildren(); clearDraft(); clearLocalDrafts(); sessionStorage.removeItem('replica-session');
  state.workspace = null; state.workspaces = []; state.defaultId = null;
  client.loadRoutes(entry.host);
  client.generation++; client.probe=null;
  if (fromNotification) {
    client.device=entry;
    void restoreComputer(entry).catch(failed);
    return;
  }
  for (const key of ['info','device','activeOrigin','base','entries','preferred','handshakeMs','clockOffset','needsProbe']) client[key]=connection[key];
  await start(sessions);
  if ($('drawer').open) { resetSearch(); paintLists(); await showOtherComputers(); }
  notice('已切到 ' + (entry.label || String(hostOf(entry)).slice(0, 8) + '…'));
}
async function hostSheet() {
  const list = await onSheet(hosts());
  const rows = list.map((entry, i) => ({
    group: i === 0 ? '本图标已配对 ' + list.length + ' 台' : undefined,
    label: (hostOf(entry) === hostOf(client.device) ? '● ' : '○ ') + computerName(entry, list),
    hint: hostOf(entry) === hostOf(client.device) ? '当前电脑' : '切换到这台电脑',
    selected: hostOf(entry) === hostOf(client.device),
    run: () => switchHost(entry),
  }));
  rows.push({label:'电脑管理',hint:'查看全部服务状态',run:()=>location.assign(managerPath)});
  rows.push({ group: '这台手机', icon: '＋', label: '再连一台电脑', hint: '扫码配对或输入配对码', run: async () => {
    if (client.device) await saveComputer(db, client.device);
    void syncComputer().catch(()=>{});
    stream?.abort(); view(false); $('cancel-pair').hidden=false; $('code').value = ''; $('scan-pair').focus({preventScroll:true});
  } });
  if (!list.length) rows.unshift({ label: '还没有已保存的电脑' });
  else rows.push({label: '移除电脑', hint: '可移除离线电脑', run: removeHostSheet});
  rows.push({label:'远程电脑与自有线路',run:()=>ops.services()});
  openSheet('选择连接的电脑', rows);
}

const pairingChanges = globalThis.BroadcastChannel && new BroadcastChannel('replica-pairings');
async function leaveRemovedComputer(host, id, savedSelection) {
  const selected = client.device || savedSelection;
  if (hostOf(selected) !== host || selected?.id !== id) return false;
  resetCurrentComputer();
  const saved = await currentComputer(db);
  $('saved-computers').hidden = !(await hosts()).length;
  if (saved && !client.device) void restoreComputer(saved).catch(failed);
  return true;
}
if (pairingChanges) pairingChanges.onmessage = async ({data}) => {
  if (!db || data?.kind !== 'removed' || await leaveRemovedComputer(data.host, data.id)) return;
  if ($('drawer').open) await showOtherComputers().catch(failed);
  if ($('sheet').open && $('sheet-title').textContent === '选择连接的电脑') await hostSheet().catch(failed);
  if ($('sheet').open && $('sheet-title').textContent === '移除哪台电脑？') await removeHostSheet().catch(failed);
};

async function removeHostSheet() {
  const list = await onSheet(hosts());
  const selected = client.device || await onSheet(currentComputer(db));
  const active = hostOf(selected);
  const choices = list.sort((a,b) => Number(hostOf(a) === active) - Number(hostOf(b) === active));
  openSheet('移除哪台电脑？', choices.map(device => {
    const host = hostOf(device), short = host.slice(0, 6);
    const name = device.label || '电脑';
    return {
      label: name, hint: (host === active ? '当前电脑 · ' : '') + '编号 ' + short,
      run: async () => {
        if (!confirm('从此主屏幕移除「' + name + '」（编号 ' + short + '）？\n\n将清除它在本机的配对、离线缓存、草稿和待发消息。电脑上的会话会保留。'))
          return removeHostSheet();
        const remaining = await removeComputer(db, device, {forgetLocally: true});
        syncFleet();
        await removeComputerPush(navigator.serviceWorker,host).catch(()=>{});
        try {
          localStorage.removeItem('replica-routes:' + host);
          sessionStorage.removeItem('replica-workspace:' + host);
          for (const key of Object.keys(localStorage)) {
            if (key.startsWith('sidebar-folds:' + host + '/') || key.startsWith('replica-sidebar-device:' + host + '/'))
              localStorage.removeItem(key);
          }
        } catch { /* Pairings and offline data are already committed in IndexedDB. */ }
        pairingChanges?.postMessage({kind:'removed', host, id:device.id});
        if (await leaveRemovedComputer(host, device.id, selected)) return;
        closeSheet();
        $('saved-computers').hidden = !remaining.length;
        if ($('drawer').open) await showOtherComputers();
        if (remaining.length) await hostSheet();
        notice('已移除 ' + name + ' · ' + short);
      },
    };
  }));
}
const reportedComputers = new Set();
async function syncComputer() {
  const device=client.device;
  const value=await client.refreshRoutes();
  if (!value || device!==client.device) return;
  if (value.enrolled === true) device.directoryEnrolled = true;
  if (validAdmission(value.admission)) {
    await identity('put',value.admission,'directory-admission');
    device.directoryEnrolled=true;
  }
  if (device!==client.device || !validReader(device.discovery)) return;
  if (validAdmission(value.admission) && value.admission.parent === device.discovery.id &&
      value.label && !reportedComputers.has(device.discovery.id)) {
    const slot = device.discovery.id;
    reportedComputers.add(slot);
    void fetch(directoryOrigin + directoryPath + slot + '/identity', {
      method:'POST', credentials:'omit', redirect:'error', signal:AbortSignal.timeout(6000),
      headers:{Authorization:'Bearer ' + value.admission.token,'Content-Type':'application/json'},
      body:JSON.stringify({fingerprint:device.host, name:value.label.replace(/\s*·\s*Codex$/i,''),engine:client.info?.engine === 'codex' ? 'codex' : 'dsh'}),
    }).then(response => { if (!response.ok) reportedComputers.delete(slot); }).catch(()=>reportedComputers.delete(slot));
  }
  await saveComputer(db,device);
  syncFleet();
  if (device!==client.device) return;
  paintDevice();
  if (device.directoryEnrolled) return;
  const capability = await findAdmission(device.host);
  if (!validAdmission(capability) || device.directoryEnrolled || device!==client.device) return;
  const reply=await fetch(directoryOrigin+directoryPath+device.discovery.id+'/allow',{
    method:'POST',credentials:'omit',redirect:'error',headers:{Authorization:'Bearer '+capability.token,'X-Directory-Parent':capability.parent},signal:AbortSignal.timeout(6000)
  });
  if (!reply.ok || device!==client.device) return;
  const published=await client.call('routes/list',{announce:true});
  if (published.enrolled !== true && !validAdmission(published.admission)) return;
  if (device!==client.device) return;
  device.directoryEnrolled=true;
  await saveComputer(db,device);
}
async function findAdmission(excludeHost) {
  const saved = await identity('get', null, 'directory-admission');
  if (validAdmission(saved)) return saved;
  const entries = new Map();
  for (const device of [client.device, await currentComputer(db), ...await hosts()]) {
    if (device?.host && device.host !== excludeHost) entries.set(device.host, device);
  }
  if (!entries.size) return;
  const capability = await Promise.any([...entries.values()].map(async entry => {
    const source = new MobileClient(client.origin);
    await source.resume(entry);
    const value = await source.call('routes/list', {announce:true});
    if (!validAdmission(value.admission)) throw new Error('这台电脑尚未登记或配对设备权限不足');
    return value.admission;
  })).catch(() => null);
  if (capability) await identity('put', capability, 'directory-admission');
  return capability;
}

async function forget(expected) {
  const active = client.device;
  const previous = expected || active || (db && await currentComputer(db));
  if (previous && db) {
    clearHistory(db, ownerOf(previous));
    await removeComputer(db, previous);
    syncFleet();
  }
  if (active !== client.device) return;
  resetCurrentComputer();
  $('saved-computers').hidden = !(await hosts()).length;
}
function resetCurrentComputer() {
  photoBatch = null;
  pendingPhotos.forEach(photo => URL.revokeObjectURL(photo.url)); pendingPhotos.length = 0; renderPending();
  webPushActive = false; authGeneration++; stream?.abort(); current = null; client.device = null; chats = []; clearLocalDrafts();
  client.info = null; client.probe = null; client.generation++;
  state.workspace = null; state.workspaces = []; state.defaultId = null;
  renderApprovals([]); ops.clearImages();
  sessionStorage.removeItem('replica-pending'); sessionStorage.removeItem('replica-session');
  transcript.select(''); $('messages').replaceChildren(); clearDraft(); $('text').value = '';
  $('cancel-pair').hidden = true;
  if ($('drawer').open) $('drawer').close();
  view(false); status('');
}
// 网关版本比手机壳旧时，新路由一律 404「接口不存在」。这句人话比原始报错有用得多。
function explain(error) {
  if (error && error.status === 404 && /接口不存在/.test(error.message || '')) {
    return '网关还是旧版本（宿主没重启），重启 DSH Desktop 后这个功能才生效。';
  }
  return error?.message || String(error);
}
async function failed(error) {
  if (error.name === 'AbortError') return;
  if (error.status !== 401 || !error.requestOwner) { notice(explain(error)); return; }
  const device = client.device;
  if (error.requestOwner !== ownerOf(device)) return;
  if (checkingPair?.device === device) return checkingPair.promise;
  const check = {device};
  checkingPair = check;
  check.promise = (async () => {
    const connection = new MobileClient(client.origin);
    try {
      await connection.resume(device);
      await connection.call('sessions');
      if (device === client.device) notice('配对仍有效，请重试刚才的操作。');
    } catch (confirmation) {
      if (device !== client.device) return;
      if (confirmation.status === 401 && confirmation.requestOwner === ownerOf(device)) {
        await forget(device);
        if (!client.device) notice('这台电脑已撤销配对，请在它的手机网关生成新二维码。');
      } else notice('暂时无法核对这台电脑的配对，请稍后重试。');
    } finally { if (checkingPair === check) checkingPair = null; }
  })();
  return check.promise;
}
let checkingPair;
let stopping;
function controls() {
  const send = $('send');
  const readOnly = !!current?.readOnly;
  $('text').readOnly = readOnly || queueEditor.locked || (sending && queueEditor.managesDraft);
  $('text').placeholder = readOnly && current?.archived ? '取消归档后可继续对话' :
    readOnly ? '桌面会话历史仅供查看' : '发消息…';
  $('model-chip').disabled = readOnly || (current?.desktopChat && !available('session/select-model'));
  const hasInput = !!($('text').value.trim() || pendingPhotos.length || queueEditor.attached || (client.engine==='codex' && skillDraft().length));
  send.disabled = readOnly || queueEditor.locked || sending || !!photoBatch || !client.device?.id || !hasInput;
  const codex = client.engine === 'codex';
  const canStop = busy && current && (!current.desktopChat || available('session/stop'));
  const showStop = canStop && (!codex || !hasInput);
  const queueLabel = busy && !codex;
  $('plus').hidden = !available('codex/image');
  $('operations').hidden = !available('codex/progress');
  $('ws-add').hidden = !available('workspace/register');
  $('extensions').hidden = $('selfcheck').hidden = codex;
  send.hidden = readOnly || (codex && showStop);
  $('composer').classList.toggle('is-busy', busy && !codex);
  send.title = queueLabel ? '排队发送' : '发送';
  send.setAttribute('aria-label', send.title);
  send.querySelector('.send-icon').hidden = queueLabel;
  send.querySelector('.queue-label').hidden = !queueLabel;
  $('steer').hidden = readOnly || codex || !busy || !current || !!client.info?.capabilities?.nativeQueue;
  $('steer').disabled = send.disabled || !navigator.onLine;
  $('image').disabled = sending || queueEditor.locked || !!photoBatch;
  $('new').disabled = sending || creatingChat;
  $('stop').hidden = readOnly || !showStop;
  $('stop').disabled = !!stopping && stopping.chat === current?.id && stopping.owner === ownerOf(client.device);
}
// 宿主没在 5 秒内确认中断：放行继续发送，但正文上留痕，避免把「还在跑」当成「已停止」。
function markUnconfirmed() {
  busy = false; controls();
  const draft = $('draft');
  if (draftText) { draftText += '（已中断 · 未确认）'; paintDraft(); draft.hidden = false; }
  status('已请求停止 · 未确认', false);
}

// 流式正文：整段重绘 Markdown 太贵，攒到下一帧再画一次。
let draftText = '', draftPhase = null;
let draftFrame = 0;
let draftTimer = 0;
function paintDraft() {
  if (draftFrame || draftTimer) return;
  function scheduleFrame() {
    draftTimer = 0;
    draftFrame = requestAnimationFrame(() => {
      draftFrame = 0;
      const inline = client.engine === 'codex' && transcript.draft(draftText,draftPhase,activeCodexTurn);
      $('draft').hidden = !draftText || inline;
      if (!inline) markdown.render($('draft-body'), draftText, 'draft');
      timeline.update();
    });
  }
  // Long replies keep their code controls while we limit full Markdown parsing to a few times per second.
  if (draftText.length > 20000) draftTimer = setTimeout(scheduleFrame, 180);
  else scheduleFrame();
}
// DeepSeek 一轮对话只允许一个执行链盒子：思考与步骤都往同一个 run-body 里塞。
// 之前靠「事后扫描相邻节点」折叠，一旦流式顺序是 文本→步骤→文本→步骤，
// 就会在中间断开，页面上留下散落的 ✓ 行和思考块。改成「往同一个桶里追加」，
// 顺序怎么交错都不会散。
let openRun = null;
function runTarget() {
  if (!openRun) {
    const box = document.createElement('details');
    box.className = 'run';
    const body = document.createElement('div');
    body.className = 'run-body';
    box.append(document.createElement('summary'), body);
    $('messages').append(box);
    openRun = { box, body, startedAt: turnStarted };
    summarizeRun(box, openRun.startedAt);
  }
  return openRun;
}
function closeRun() {
  if (!openRun) return;
  summarizeRun(openRun.box, openRun.startedAt);
  openRun = null;
}

// 流式思考：攒成一段放进可折叠区，不占正文位置。
let thinkText = '';
let thinkBox = null;
function liveThink(text) {
  thinkText += text;
  if (!thinkBox) {
    thinkBox = document.createElement('details');
    thinkBox.className = 'think live';
    const summary = document.createElement('summary');
    summary.textContent = '正在思考…';
    thinkBox.append(summary, document.createElement('div'));
    thinkBox.querySelector('div').className = 'md';
    runTarget().body.append(thinkBox);
  }
  markdown.render(thinkBox.querySelector('div'), thinkText, 'live-thinking');
}
function resetThink() { thinkText = ''; thinkBox = null; markdown.forget('live-thinking'); }
function clearDraft() {
  draftText = ''; draftPhase = null;
  if (client.engine === 'codex') transcript.draft('',null,null);
  clearTimeout(draftTimer); draftTimer = 0;
  cancelAnimationFrame(draftFrame); draftFrame = 0;
  markdown.forget('draft');
  $('draft-body').replaceChildren();
  $('draft').hidden = true;
}
// 工具行按 callId 配对：先到的「调用」建行，后到的「结果」把状态补上。
const stepRows = new Map();
// 本轮开始时间：收起执行链时算「用时」。
let turnStarted = 0;
function stepRow(message) {
  // 头部就带第一行摘要：手机上「有没有输出」是最常看的信息，不该再点两下才知道。
  let row = message.callId ? stepRows.get(message.callId) : undefined;
  if (!row) {
    row = document.createElement('div');
    row.className = 'step';
    const head = document.createElement('button');
    head.className = 'step-head';
    const detail = document.createElement('pre');
    detail.className = 'step-detail';
    detail.hidden = true;
    if (message.callId) {
      const more=document.createElement('button'); more.type='button'; more.className='quiet small'; more.textContent='完整参数与结果';
      more.onclick=()=>ops.step(message.callId).catch(failed);row.append(more);
    }
    if(message.search) {
      detail.textContent=message.search.query;
      for(const hit of message.search.links) {
        let url;try {url=new URL(hit.url);} catch {continue;}
        if(!['https:','http:'].includes(url.protocol)) continue;
        const link=document.createElement('a');link.href=url.href;link.target='_blank';link.rel='noopener noreferrer';link.textContent=hit.title;
        detail.append(document.createElement('br'),link);
        if(hit.snippet) detail.append(document.createTextNode(' · '+hit.snippet));
      }
      if(!message.search.links.length) detail.append(document.createTextNode(' · 没有返回来源链接'));
    }
    if(message.childActivity) {
      const show=document.createElement('button');show.type='button';show.className='quiet small';show.textContent='查看子任务';
      show.onclick=()=>nativeTools.children().catch(failed);row.append(show);
    }
    head.addEventListener('click', () => { detail.hidden = !detail.hidden; row.classList.toggle('open', !detail.hidden); });
    row.prepend(head, detail);
    runTarget().body.append(row);
    if (message.callId) stepRows.set(message.callId, row);
    row.dataset.started = '1';
  }
  const head = row.querySelector('.step-head');
  const detail = row.querySelector('.step-detail');
  const name = message.name || row.dataset.name || '工具';
  row.dataset.name = name;
  if (!row.dataset.seq && Number.isSafeInteger(message.seq)) row.dataset.seq = message.seq;
  if (message.phase === 'end') {
    row.classList.toggle('failed', Boolean(message.isError));
    row.dataset.state = message.isError ? '失败' : '完成';
    if (message.brief) detail.textContent = message.brief;
  } else if (message.brief) {
    detail.textContent = message.brief;
  }
  const state = row.dataset.state || '运行中';
  // 结果行如果配对不上调用行（对话窗口截断在调用之后），名字就是空的，给个兜底标题
  const label = name || (message.phase === 'end' ? '工具输出' : '工具');
  head.textContent = (row.classList.contains('failed') ? '✗ ' : message.phase === 'end' ? '✓ ' : '▸ ') + label + ' · ' + state;
  detail.hidden = !row.classList.contains('open');
  return row;
}
// 手机屏幕放不下二十行工具输出：一轮的思考与执行折成一行，点开才看明细。
// 文案对齐桌面 App 的「执行了…· 已完成，用时 1 分 42 秒」。
// 摘要从 box 里的真实内容重算 —— 合并后要跟着变，不能沿用旧数字。
function summarizeRun(box, startedAt = 0, running = false) {
  const body = box.querySelector('.run-body');
  const steps = body.querySelectorAll('.step').length;
  const thoughts = body.querySelectorAll('.think').length;
  const failed = body.querySelectorAll('.step.failed').length;
  const parts = [];
  if (steps) parts.push('执行了 ' + steps + ' 个步骤');
  if (thoughts) parts.push('含思考');
  if (!steps && !thoughts) parts.push('过程');
  parts.push(running ? '进行中' : '已完成');
  if (failed) parts.push('其中 ' + failed + ' 步失败');
  const mark = Number(box.dataset.startedAt || startedAt || 0);
  if (mark) {
    const seconds = Math.max(1, Math.round((Date.now() - mark) / 1000));
    parts.push(seconds >= 60 ? '用时 ' + Math.floor(seconds / 60) + ' 分 ' + (seconds % 60) + ' 秒' : '用时 ' + seconds + ' 秒');
  }
  box.querySelector('summary').textContent = parts.join(' · ');
}

// 历史里的图片：宿主附件库直读回来转 blob URL，带缓存（同一张只取一次）。
const imageCache = new Map(), messageGroups = new Map();
const galleryObserver = new IntersectionObserver(entries => {
  for (const entry of entries) if (entry.isIntersecting) {
    galleryObserver.unobserve(entry.target); entry.target.loadPhoto?.();
  }
}, { root: $('thread'), rootMargin: '480px' });
function resetPhotos() {
  galleryObserver.disconnect(); messageGroups.clear(); viewer.close();
  for (const request of imageCache.values()) request.then(url => URL.revokeObjectURL(url)).catch(() => {});
  imageCache.clear();
}
function groupFor(message, role) {
  const key = role + ':' + message.seq;
  let group = Number.isSafeInteger(message.seq) && messageGroups.get(key);
  if (!group) {
    group = document.createElement('div'); group.className = 'message-group ' + role + '-group';
    if (Number.isSafeInteger(message.seq)) { group.dataset.seq = message.seq; messageGroups.set(key,group); }
    $('messages').append(group);
  }
  return group;
}
function imageBubble(message) {
  const role = message.sender === 'assistant' ? 'assistant' : 'user', group = groupFor(message, role);
  let gallery = group.querySelector('.message-photos');
  if (!gallery) { gallery = document.createElement('div'); gallery.className = 'message-photos'; group.prepend(gallery); }
  const holder = document.createElement('button'), ref=message.codexImage, key = ref ? JSON.stringify(ref) : message.attachmentId;
  holder.type = 'button'; holder.className = 'photo-thumb'; holder.disabled = true;
  holder.setAttribute('aria-label','正在读取图片'); gallery.append(holder);
  holder.loadPhoto = async () => {
    let request = imageCache.get(key);
    if (!request) {
      request = (ref ? client.call('codex/image',ref) : client.attachment(key)).then(({data,mediaType}) => {
        const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
        return URL.createObjectURL(new Blob([bytes], {type:mediaType || message.mediaType || 'image/png'}));
      });
      imageCache.set(key,request);
    }
    try {
      const url = await request;
      if (!holder.isConnected) return;
      const img = document.createElement('img'); img.src = url; img.alt = ''; img.decoding = 'async';
      holder.replaceChildren(img); holder.disabled = false; holder.setAttribute('aria-label','查看大图');
      holder.onclick = () => viewer.show(url,holder);
    } catch (error) {
      if (imageCache.get(key) === request) imageCache.delete(key);
      const unavailable = error.status === 404 || error.status === 413;
      holder.disabled = false; holder.textContent = unavailable ? '图片不可用' : '重试';
      holder.title = unavailable ? error.message : '重新读取图片';
      holder.setAttribute('aria-label', holder.title + '，点击重试');
      holder.onclick = () => { holder.disabled = true; void holder.loadPhoto(); };
    }
  };
  galleryObserver.observe(holder);
}

async function openBranch(chat, atSeq, turnId) {
  const device = client.device, previous = current?.id;
  const result = await onSheet(client.fork(chat.id, atSeq, turnId));
  if (client.device !== device || current?.id !== previous) return;
  if ($('drawer').open) $('drawer').close();
  select({ id: result.session, title: '新分支', cwd: chat.cwd });
  notice('已打开新分支');
  await refresh();
  if (current?.id === result.session) {
    current = chats.find(item => item.id === result.session) || current;
    $('title').textContent = current.title;
  }
}
function renderAssistantBody(body,message,cached) {
  markdown.render(body, message.text, 'assistant:' + message.seq);
  for (const m of message.text.matchAll(/!\[([^\]]*)\]\((?:<([^>]+)>|([^\s)]+))\)/g)) {
    const path=m[2]||m[3];
    if (!current?.cwd || /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(path) || !/\.(?:png|jpe?g|gif|webp)$/i.test(path)) continue;
    const el=document.createElement('button'); el.type='button';el.className='local-image';el.textContent=m[1]||'查看图片';body.append(el);
    const cwd=current.cwd;el.onclick=()=>ops.inlineImage(el,path,cwd).catch(failed);
    if (!cached) queueMicrotask(()=>{if(el.isConnected)void ops.inlineImage(el,path,cwd).catch(()=>{});});
  }
}
function addMessage(message, cached = false) {
  if (client.engine === 'codex') {
    if (transcript.add(message,cached)) return;
    if (message.role === 'user') message = {...message, text:codexUserText(message.text)};
  }
  if(message.role==='user' && message.images?.length && nativeTools.supported('codex/image')) {
    closeRun();resetThink();
    for(const {index} of message.images)imageBubble({...message,codexImage:{session:current.id,turnId:message.turnId,itemId:message.itemId,index}});
  }
  if (message.role === 'tool') { stepRow(message); return; }
  if (message.role === 'image') {
    if (message.sender !== 'assistant') { closeRun(); resetThink(); }
    imageBubble(message.generated ? {...message,codexImage:{session:current.id,turnId:message.turnId,itemId:message.itemId,generated:true}} : message); return;
  }
  if (message.role === 'thinking') {
    if (!message.text) return;
    const box = thinkBox || document.createElement('details');
    box.replaceChildren();
    box.className = 'think';
    if (Number.isSafeInteger(message.seq)) box.dataset.seq = message.seq;
    const summary = document.createElement('summary');
    summary.textContent = '思考过程';
    const body = document.createElement('div');
    body.className = 'md';
    markdown.render(body, message.text, 'thinking:' + message.seq);
    box.append(summary, body);
    if (!box.parentNode) runTarget().body.append(box);
    resetThink();
    return;
  }
  if ((!message.text && !message.skills?.length && !message.images?.length) || !['assistant', 'user'].includes(message.role)) return;
  // 中间的助手说明保留在时间线上，同一轮的工具和思考继续写进原来的折叠区。
  if (message.role === 'user') { closeRun(); resetThink(); }
  const row = document.createElement('div');
  row.className = 'bubble ' + message.role;
  if(message.itemId)row.dataset.codexItem=message.itemId;
  if (message.role === 'assistant') {
    const label = document.createElement('span');
    label.className = 'speaker'; label.textContent = client.engine === 'codex' ? 'Codex' : 'DSH'; row.append(label);
    // 助手回复按 Markdown 渲染；用户自己的话保持纯文本，所见即所发。
    const body = document.createElement('div');
    body.className = 'md';
    renderAssistantBody(body,message,cached);
    row.append(body);
    if (!cached && document.hidden && message.phase !== 'commentary') markUnread();
  } else {
    const body = document.createElement('span'); body.textContent = message.text;
    row.append(body);
  }
  for(const name of message.skills || []) {
    const chip=document.createElement('small');chip.className='native-skill';chip.textContent='$'+name;row.append(chip);
  }
  const group = groupFor(message, message.role); group.append(row);
  if (Number.isSafeInteger(message.seq)) row.dataset.seq = message.seq;
  toolbars.attach(group, message);
}
// A history edit stays on the source until Send. Retries use the same durable
// delivery path with the original native input, including retained attachments.
const historyRequests = new Set();
async function historyAction(chat, message, retry) {
  const owner = ownerOf(client.device);
  const visible = () => owner === ownerOf(client.device) && current?.id === chat.id;
  if (!visible() || !db) return;
  const {turnId,itemId} = message, kind = 'fork';
  const key = JSON.stringify([owner,chat.id,turnId,itemId]);
  if (historyRequests.has(key)) return;
  historyRequests.add(key);
  try {
    if (retry && await delivery.hasHistory(owner,chat.id,itemId)) { notice('这次重新回答已在发件箱中'); return; }
    const modern = nativeTools.supported('codex/history-draft');
    const requestId = crypto.randomUUID();
    const data = {session:chat.id,turnId,itemId};
    const draft = modern
      ? await client.call('codex/history-draft',data)
      : await client.call('codex/history-edit',{...data,kind,requestId});
    if (!visible()) return;
    const history = modern ? {turnId,itemId,kind,...(draft.lastTurn ? {expectedLastTurnId:draft.lastTurn} : {})} : null;
    const session = draft.session || chat.id;
    if (!modern && session !== chat.id) select(historyBranch(session,chat));
    if (retry) {
      await delivery.put({owner,session,cwd:chat.cwd,messageId:requestId,created:Date.now(),mode:'queue',
        text:draft.text,images:[],queueDraft:{id:requestId,omit:[]},history,modelSelection:modelSelection()});
      await delivery.paint(); void delivery.flush().catch(failed);
    } else {
      await queueEditor.adopt(owner,session,{...draft,id:requestId,row:itemId,history});
      $('text').focus({preventScroll:true});
    }
  } finally { historyRequests.delete(key); }
}
function historyBranch(id,source) {
  return chats.find(c=>c.id===id) || {id,cwd:source.cwd,title:'新分支',desktopChat:id.startsWith('session-codex-')};
}
function renderHistory(messages, active, cached = false) {
  const list = $('messages');
  // A fresh snapshot can finish a step while the reader has its parent open.
  const openSteps = new Set(Array.from(list.querySelectorAll('.step.open, .think[open]'), el => el.dataset.seq));
  const openRuns = new Set(Array.from(list.querySelectorAll('.run[open] [data-seq]'), el => el.dataset.seq));
  galleryObserver.disconnect(); messageGroups.clear(); toolbars.clear();
  list.replaceChildren();
  stepRows.clear(); resetThink(); openRun = null;
  if (client.engine === 'codex') {
    transcript.resetRows();
    transcript.update(null,active ? activeCodexTurn || messages.at(-1)?.turnId : null);
  }
  messages.forEach(message => addMessage(message, cached));
  if (client.engine==='codex' && historyWindow.older && !cached) transcript.earlier(loadOlder);
  for (const el of list.querySelectorAll('.run [data-seq]')) {
    if (openRuns.has(el.dataset.seq)) el.closest('.run').open = true;
    if (!openSteps.has(el.dataset.seq)) continue;
    if (el.matches('details')) el.open = true;
    else if (el.matches('.step')) { el.classList.add('open'); el.querySelector('.step-detail').hidden = false; }
  }
  if (!cached) toolbars.schedule();
  if (!active) closeRun();
  else if (openRun) summarizeRun(openRun.box, openRun.startedAt, true);
}
function cacheCurrentHistory() {
  if (!db || !current || current.newChat) return;
  try { saveHistory(db, ownerOf(client.device), current.id, historyWindow, client.engine === 'codex'); }
  catch { /* Browsing and delivery still work when browser storage is unavailable. */ }
}
async function showSavedHistory(chat) {
  const owner = ownerOf(client.device), window = historyWindow;
  if (!owner || !db || !chat || chat.newChat) return;
  const rows = await identity('get', null, historyKey(owner, chat.id));
  if (!rows?.length || window !== historyWindow || window.ranges.length || owner !== ownerOf(client.device)) return;
  renderHistory(rows, false, true);
  $('empty').hidden = true; $('history-hint').hidden = false; timeline.update();
}
let readTimer;
function paint(frame) {
  if(['snapshot','working'].includes(frame.type)) activeCodexTurn=frame.busy ? frame.activeTurnId || (frame.type==='working'?activeCodexTurn:null) : null;
  if (client.engine === 'codex' && (frame.turnActivity || frame.type === 'working'))
    transcript.update(frame.turnActivity,activeCodexTurn);
  if (current && Number.isFinite(frame.readAt) && !document.hidden) {
    const c=current,at=frame.readAt;
    clearTimeout(readTimer);readTimer=setTimeout(()=>{if (c===current && keepUnread!==scopeKey(c.id) && !document.hidden) void client.call('session/read',{session:c.id,at}).catch(()=>{});},350);
  }
  const draft = $('draft');
  switch (frame.type) {
    case 'snapshot':
      void syncStats();
      $('history-hint').hidden = true;
      historyWindow.addPage(frame);
      cacheCurrentHistory();
      renderHistory(historyWindow.rows, frame.busy);
      paintQueue(frame.queue || []);
      draftText = frame.draft || ''; draftPhase = frame.draftPhase; paintDraft(); busy = frame.busy;
      if (frame.error) notice(frame.error);
      $('older').hidden = !historyWindow.older;
      if (frame.stop && !frame.stop.confirmed) markUnconfirmed();
      break;
    case 'questions-changed': void pollQuestions(); break;
    case 'message':
      if (frame.replaceStep && (client.engine === 'codex' ? transcript.hasTool(frame) : stepRows.has(frame.callId))) {
        const saved = historyWindow.groups.get(frame.seq)?.find(row => row?.callId === frame.callId);
        if (saved) saved.brief = frame.brief;
        if (client.engine === 'codex') transcript.add(frame); else stepRow(frame);
        break;
      }
      if (!historyWindow.addLive(frame)) break;
      if (['user','assistant'].includes(frame.role)) cacheCurrentHistory();
      if (frame.role === 'assistant') markdown.move('draft', 'assistant:' + frame.seq);
      if (frame.role === 'thinking') markdown.move('live-thinking', 'thinking:' + frame.seq);
      addMessage(frame);
      if (openRun) summarizeRun(openRun.box, openRun.startedAt, busy);
      if (frame.role === 'assistant') { clearDraft(); resetThink(); $('spoken-reply').textContent = frame.text || ''; }
      break;
    case 'feedback-changed': toolbars.schedule(); break;
    case 'model-changed': void loadModels(); break;
    case 'queue': paintQueue(frame.items); break;
    case 'delta': draftText += frame.text; draftPhase=frame.draftPhase; paintDraft(); break;
    case 'draft': draftText = frame.text; draftPhase=frame.draftPhase; paintDraft(); break;
    case 'working':
      if(!frame.busy) { void syncStats(); toolbars.schedule(); }
      if (!frame.busy && client.engine === 'codex') void pollQuestions();
      if (frame.busy && !busy) { closeRun(); resetThink(); turnStarted = Date.now(); }
      busy = frame.busy;
      if (!busy) { clearDraft(); closeRun(); resetThink(); turnStarted = 0; paintStats(); }
      if (frame.error) notice(frame.error);
      break;
    case 'thinking': if(client.engine === 'codex') transcript.thinking(frame); else liveThink(frame.text); break;
    case 'tool-live': status('正在调用 ' + frame.name, true); break;
    case 'error': notice(frame.text); break;
  }
  draft.hidden = !draftText || (client.engine==='codex' && draftPhase==='commentary');
  if (!$('agent-chip').hidden) modePicker.syncAgent();
  $('empty').hidden = Boolean($('messages').childElementCount || draftText || busy);
  status(!navigator.onLine ? '离线 · 等待重新连接' : busy ? (client.engine === 'codex' ? 'Codex 正在回复' : 'DSH 正在回复') : '已连接', navigator.onLine);
  controls(); timeline.update();
}
// 手机拍照动辄 4-12MP，直传既慢又容易撞体积上限。这里按「长边 + 质量」逐档试，
// 直到 base64 落进 1.4MB 这个目标（网关允许 24MB，但小一点发得快、桌面也好看）。
const PHOTO_STEPS = [[1600, 0.82], [1400, 0.72], [1200, 0.66], [1000, 0.6], [800, 0.55]];
const PHOTO_TARGET = 1_400_000;
async function loadBitmap(file) {
  if (typeof createImageBitmap === 'function') {
    try { return await createImageBitmap(file); } catch { /* 某些 HEIC/大图会失败，走下面的回退 */ }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } finally { setTimeout(() => URL.revokeObjectURL(url), 4000); }
}
async function compressPhoto(file, target = PHOTO_TARGET) {
  const source = await loadBitmap(file);
  const sourceW = source.width || source.naturalWidth;
  const sourceH = source.height || source.naturalHeight;
  let best = null;
  for (const [edge, quality] of PHOTO_STEPS) {
    const scale = Math.min(1, edge / Math.max(sourceW, sourceH));
    const width = Math.max(1, Math.round(sourceW * scale));
    const height = Math.max(1, Math.round(sourceH * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width; canvas.height = height;
    canvas.getContext('2d').drawImage(source, 0, 0, width, height);
    const url = canvas.toDataURL('image/jpeg', quality);
    const data = url.slice(url.indexOf(',') + 1);
    best = { data, width, height };
    if (data.length <= target) break;
  }
  source.close?.();
  return best;
}
// 选中的图片先落进「待发送」托盘，等用户按发送才真的发出去 ——
// 之前的做法是一选就发，想配一句话都来不及。
const pendingPhotos = [];
let photoBatch = null;
const maxPhotos = 10;
const queueEditor = queueComposer({
  store:identity,field:$('text'),tray:$('queue-draft'),sender:() => client.forCurrentDevice(),onError:failed,
  read:() => ({text:$('text').value,photos:pendingPhotos.map(({url,...p}) => p)}),
  replace(value) {
    $('text').value = value?.text || '';
    for (const p of pendingPhotos.splice(0)) URL.revokeObjectURL(p.url);
    for (const p of value?.photos || []) pendingPhotos.push({...p,url:'data:'+p.mediaType+';base64,'+p.data});
    renderPending(false); fitText();
  },
  redraw:controls,
  confirmRevert: confirm => openSheet('发送时回退当前会话？',[
    {label:'使用回退模式',hint:'点发送后将移除这轮及之后的会话记录。磁盘文件不回退。',run:async()=>{await confirm();closeSheet();}}
  ]),
  onTaken(owner,chat,row) {
    if (owner === ownerOf(client.device) && chat === current?.id && shownQueue.some(item => item.id === row))
      paintQueue(shownQueue.filter(item => item.id !== row));
  },
});
function renderPending(remember = true) {
  if (remember) queueEditor.remember();
  controls();
  const tray = $('pending');
  tray.replaceChildren();
  if (!pendingPhotos.length) { tray.hidden = true; return; }
  tray.hidden = false;
  pendingPhotos.forEach((photo, index) => {
    const cell = document.createElement('div');
    cell.className = 'thumb';
    const img = document.createElement('img');
    img.src = photo.url; img.alt = photo.name || '待发送图片';
    const remove = document.createElement('button');
    remove.type = 'button'; remove.textContent = '×'; remove.setAttribute('aria-label', '移除这张图片');
    remove.onclick = () => { URL.revokeObjectURL(photo.url); pendingPhotos.splice(index, 1); renderPending(); };
    cell.append(img, remove);
    tray.append(cell);
  });
  const note = document.createElement('span');
  note.className = 'note';
  note.textContent = pendingPhotos.length + ' 张待发送';
  tray.append(note);
}

$('image').addEventListener('change', async event => {
  const files = Array.from(event.target.files || []);
  event.target.value = '';
  if (!files.length || sending || photoBatch) return;
  if (!current) { notice('先选一个对话'); return; }
  const available = maxPhotos - pendingPhotos.length;
  if (!available) { notice('一次最多十张图'); return; }
  const batch = files.slice(0, available);
  photoBatch = batch;
  controls();
  let added = 0, unreadable = 0;
  try {
    for (const [index, file] of batch.entries()) {
      if (photoBatch !== batch) return;
      status('正在处理图片 ' + (index + 1) + ' / ' + batch.length, true);
      try {
        const photo = await compressPhoto(file, pendingPhotos.length >= 4 ? 900_000 : PHOTO_TARGET);
        const bytes = Uint8Array.from(atob(photo.data), ch => ch.charCodeAt(0));
        const hash = b64(await crypto.subtle.digest('SHA-256', bytes));
        if (photoBatch !== batch) return;
        pendingPhotos.push({ ...photo, hash, mediaType: 'image/jpeg', name: file.name,
          url: URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' })) });
        added++;
        renderPending();
      } catch { unreadable++; }
    }
    const notes = ['已加入 ' + added + ' 张待发送图片'];
    if (unreadable) notes.push(unreadable + ' 张无法读取');
    if (files.length > available) notes.push('每条消息最多十张');
    notice(notes.join('，'));
  } finally {
    if (photoBatch === batch) {
      photoBatch = null;
      controls();
      status(busy ? (client.engine === 'codex' ? 'Codex 正在回复' : 'DSH 正在回复') : '已连接', true);
    }
  }
});

async function watch(chat, signal) {
  let delay = 500;
  while (!signal.aborted) {
    let softEnd = false;
    try {
      for await (const frame of client.events(chat.id, signal)) {
        if (signal.aborted) return;
        paint(frame); delay = 500;
      }
      // 正常走完 = 连接是好的，只是服务端主动收尾（心跳上限、宿主重开）。
      softEnd = true;
    } catch (error) {
      if (signal.aborted) return;
      if (error.status === 401) await failed(error);
      if (error.status === 404) { notice('此对话在网关上不存在'); return; }
    }
    if (signal.aborted) return;
    if (softEnd) { await new Promise(resolve => setTimeout(resolve, 300)); continue; }
    status('连接中断 · 正在重连');
    await new Promise(resolve => setTimeout(resolve, delay));
    delay = Math.min(5000, delay * 2);
  }
}
function followCurrent() {
  stream?.abort();
  stream = new AbortController();
  status('正在读取对话');
  void watch(current, stream.signal);
}
function draftKey(chat) { return 'composer:'+JSON.stringify([ownerOf(client.device), chat.cwd || '']); }
function parkDraft(chat, photos, text, selection) {
  if (!db || !chat?.newChat || chat.queued || !client.device) return;
  const key=draftKey(chat);
  if (!text.trim() && !photos.length && !chat.initialModes) {void identity('delete',null,key).catch(()=>{});return;}
  const data={chat,text,selection,photos:photos.map(({url,...p})=>p)};
  void identity('put',data,key).catch(()=>{});
}
window.addEventListener('pagehide',()=>{
  stream?.abort(); statsAbort?.abort();
  parkDraft(current,pendingPhotos,$('text').value,state.explicit);
});
function select(chat) {
  keepUnread='';activeCodexTurn=null;nextMode=null;
  transcript.select(JSON.stringify([ownerOf(client.device),chat?.id]));
  const managed = queueEditor.managesDraft;
  queueEditor.detach();
  document.getElementById('child-view')?.close();
  modePicker.close(); refPicker.close(); markdown.clear();
  modelPopup.close(); toolbars.close(); toolbars.clear(); resetPhotos();
  timeline.reset(); $('spoken-reply').textContent = '';
  nativeStats=null;statsRead++;ops.clearImages();$('stop-summary').hidden=true;
  photoBatch = null;
  if (current && managed) {
    drafts.delete(current.id); localDrafts.delete(current.id);
  } else if (current) {
    drafts.set(current.id, $('text').value);
    if (current.id !== chat?.id) {
      const photos = pendingPhotos.splice(0);
      parkDraft(current,photos,$('text').value,state.explicit);
      if ($('text').value.trim() || photos.length || (current.newChat && current.initialModes)) {
        localDrafts.set(current.id, { chat:current, photos, selection: state.explicit });
      } else { localDrafts.delete(current.id); drafts.delete(current.id); }
    }
  }
  stream?.abort(); current = chat;paintSkills(); state.model = null; state.effort = ''; state.explicit = null; paintModel(); renderApprovals([]); void delivery.paint(); busy = false; turnStarted = 0; controls();
  historyWindow = new HistoryWindow(); loadingPage = null; $('history-hint').hidden = true;
  void showSavedHistory(chat).catch(() => {});
  questionView.show([]); paintQueue([]); $('older').disabled = false; $('older').hidden = true; $('stop').hidden = true;
  $('messages').replaceChildren(); stepRows.clear(); resetThink(); clearDraft(); openRun = null;
  pendingPhotos.forEach(photo => URL.revokeObjectURL(photo.url)); pendingPhotos.length = 0;
  const savedDraft = chat && localDrafts.get(chat.id);
  if (savedDraft) { pendingPhotos.push(...savedDraft.photos); state.explicit = savedDraft.selection; localDrafts.delete(chat.id); }
  renderPending(); $('empty').hidden = false;
  $('title').textContent = chat?.title || '新对话'; $('text').value = chat ? drafts.get(chat.id) || '' : '';
  if (chat && !chat.newChat && client.engine === 'codex' && db) void queueEditor.select(ownerOf(client.device),chat.id);
  fitText(); controls(); paintWorkspace(); paintStats(); modePicker.refresh();
  if (!chat) { status('已连接', true); void loadModels(); return; }
  if (!chat.newChat) sessionStorage.setItem('replica-session', chat.id);
  if (chat.updatedAt && client.info && !document.hidden) void client.call('session/read',{session:chat.id,at:chat.updatedAt}).catch(()=>{});
  if (!chat.newChat && client.device?.id && db) void identity('put', chat, 'chat:' + ownerOf(client.device)).catch(() => {});
  if (!chat.newChat && client.info && navigator.onLine) { followCurrent(); void pollQuestions(); void pollApprovals(); void loadModels(); }
  else if (chat.newChat && client.info && navigator.onLine) { status('已连接', true); void loadModels(); }
  else status('已存到手机 · 等待连接');
}
const notification = notificationOpen({
  ignoreClicksBefore: registryTarget ? Date.now() : 0,
  async prepareHost(host) {
    if (!db || !client.device?.id) return false;
    if (host===hostOf(client.device)) return true;
    const destination=(await hosts()).find(item=>hostOf(item)===host);
    if (!destination) { notice('这条通知来自已移除的电脑'); return 'removed'; }
    await switchHost(destination,null,true);
    return host===hostOf(client.device);
  },
  selectSession(id, host) {
    if (!db || !client.device?.id || (host && host!==hostOf(client.device))) return false;
    const target = chats.find(chat => chat.id === id);
    if (!target) return false;
    for (const dialog of document.querySelectorAll('dialog[open]')) {
      if (dialog.id !== 'plan-review' || current?.id !== id) dialog.close();
    }
    if (current?.id !== id) select(target);
    questionView.revealPlan();
    return true;
  },
  refresh: () => client.info ? refresh() : Promise.resolve(),
  showRecovery(row) {
    const bar = $('notification-return');
    bar.hidden = !row || !client.device?.id || current?.id === row.sessionId && (!row.hostId || row.hostId===hostOf(client.device));
    if (bar.hidden) return;
    const button = bar.firstElementChild;
    const title = (!row.hostId || row.hostId===hostOf(client.device)) && chats.find(chat => chat.id === row.sessionId)?.title;
    button.textContent = (row.review ? '打开计划评审' : '打开通知会话') + (title ? ' · ' + title : '');
    button.onclick = () => { void notification.sync({message:row.sessionId,hostId:row.hostId}).catch(failed); };
    bar.lastElementChild.onclick = notification.dismiss;
  },
});
const resumeNotification = () => { if (!registryTarget) void notification.sync().catch(failed); };
navigator.serviceWorker?.addEventListener('message', event => {
  if (event.data?.kind === 'push-open') {
    const id = event.data.sessionId;
    void notification.sync({message:id,hostId:event.data.hostId}).then(() => {
      if (current?.id === id && (!event.data.hostId || event.data.hostId===hostOf(client.device))) event.ports[0]?.postMessage(id);
    }).catch(failed);
  }
});
window.addEventListener('pageshow', resumeNotification);
window.addEventListener('focus', resumeNotification);
window.addEventListener('hashchange', resumeNotification);
document.addEventListener('visibilitychange', resumeNotification);
async function refresh(sessions) {
  const owner=ownerOf(client.device),result=sessions || await client.call('sessions');
  if(owner!==ownerOf(client.device))return;
  const merged = await listedChats(result.chats, owner);
  if (owner !== ownerOf(client.device)) return;
  chats = merged;
  await identity('put',result.chats,'list:'+owner);
  notification.apply();
}
async function gatewayVersion() {
  try {
    const response = await fetch(client.base+'health', {cache:'no-store',credentials:'omit',redirect:'error',signal:AbortSignal.timeout(5000)});
    const data = await response.json();
    return data.version || '0';
  } catch { return '0'; }
}
// 版本号不能拿来做判断：老的 health 里写死过 0.5.0，会一直误报「网关太旧」。
// 直接问一条新路由在不在：缺路由才回 404「接口不存在」，缺信封只回 400。
async function hasRoute(action, method = 'POST') {
  try {
    const response = await fetch(client.base + action, {
      method, credentials:'omit', redirect:'error', signal:AbortSignal.timeout(5000), headers: { 'content-type': 'application/json' },
      ...(method === 'POST' ? { body: '{}' } : {}), cache: 'no-store',
    });
    if (response.status !== 404) return true;
    const data = await response.json().catch(() => ({}));
    return !String(data.error || '').includes('接口不存在');
  } catch { return true; }
}
async function start(sessions) {
  const device = client.device;
  if (client.info?.engine === 'codex' && device.engine !== 'codex') {
    device.engine = 'codex';
    await saveComputer(db, device);
    if (device !== client.device) return;
  }
  void syncComputer().catch(() => {});
  // 宿主没重启时新路由不存在，先主动提醒一次，省得点了没反应去猜原因。
  // 判断依据是「路由在不在」，不是版本号字符串比较。
  if (client.engine !== 'codex' && !await hasRoute('file/list')) notice('电脑上的网关版本较早，重启 DSH Desktop 后新功能（@引用、图片、命令、审批）才生效。', true);
  view(true); controls(); queueEditor.reconnect(); await refresh(sessions);
  await loadWorkspaces().catch(() => {});
  void foldedProjects.sync();
  if (notification.pending()) { notice('正在查找通知对应的会话'); }
  const target = chats.find(c => c.id === (current?.id || sessionStorage.getItem('replica-session'))) || (current?.newChat ? current : null) || chats[0] || null;
  if ((!current || current.id!==target?.id) && !notification.pending()) select(target);
  else if (target && current?.id === target.id && !target.newChat) { current={...current,...target,newChat:undefined,initialModes:undefined};modePicker.refresh();followCurrent();void pollQuestions();void pollApprovals();void loadModels(); }
  void delivery.flush();
  void incoming.open().catch(failed);
  if (globalThis.Notification?.permission === 'granted') void restorePush();
}
async function createChat(cwd = state.workspace || undefined) {
  if(current?.newChat && !current.queued && current.cwd===cwd)return current;
  const device=client.device;
  let entry=[...localDrafts.values()].find(x=>x.chat.newChat && !x.chat.queued && x.chat.cwd===cwd);
  if(!entry && db) {
    const parked=await identity('get',null,draftKey({cwd}));
    if(device!==client.device)return;
    if(parked?.chat?.newChat) {
      entry={chat:parked.chat,selection:parked.selection,photos:parked.photos.map(p=>({...p,url:'data:'+p.mediaType+';base64,'+p.data}))};
      localDrafts.set(entry.chat.id,entry);drafts.set(entry.chat.id,parked.text);
    }
  }
  const chat=entry?.chat || pendingChat(cwd);
  select(chat);return chat;
}
$('pair-form').onsubmit = async event => {
  event.preventDefault();
  if ($('connect').disabled || $('pair-form').hidden) return;
  if (registryTarget && !tokenPattern.test(registryTarget.get('computer') || '')) return;
  if (!isSecureContext || !crypto.subtle) {
    notice('扫码配对需要 HTTPS，请用 ' + phoneEntry, true); return;
  }
  $('connect').disabled = true;
  try {
    const previousHost = hostOf(client.device);
    const connection=new MobileClient(client.origin);
    if (!registryTarget) await findAdmission().catch(()=>{});
    const device = await connection.pair($('code').value,registryTarget?.get('computer'));
    device.label ||= '电脑 · ' + device.host.slice(0,6);
    device.hid = device.host;
    if (validAdmission(connection.admission)) await identity('put',connection.admission,'directory-admission');
    $('code').value = ''; $('cancel-pair').hidden=true;
    await switchHost(device,connection);
    pairingFromManager = false;
    $('cancel-pair').textContent = '返回原电脑';
    if (registryTarget) enterRegisteredChats();
    else if (previousHost && previousHost !== hostOf(device)) await hostSheet();
  } catch (error) { notice(error.message); }
  finally { $('connect').disabled = false; }
};
$('cancel-pair').onclick=()=>{
  if (pairingFromManager) { location.replace(managerPath); return; }
  $('code').value=''; $('cancel-pair').hidden=true; view(true); resumeConnection();
};
$('saved-computers').onclick=()=>hostSheet().catch(failed);
let creatingChat = false;
async function newChat(project) {
  if (creatingChat) return;
  creatingChat = true; $('new').disabled = true;
  const device = client.device;
  try {
    if (project) await useWorkspace(project);
    if (client.device !== device) return;
    await createChat(project?.path || state.workspace || undefined);
    if ($('drawer').open) $('drawer').close();
    $('text').focus();
  } catch (error) { await failed(error); }
  finally { creatingChat = false; controls(); }
}
$('new').onclick = () => newChat();

async function renameTo(chat, title) {
  const clean = title.trim();
  if (!clean || clean === chat.title) return;
  await client.rename(chat.id, clean);
  const row = chats.find(c => c.id === chat.id);
  if (row) row.title = clean;
  if (current?.id === chat.id) { current.title = clean; $('title').textContent = clean; }
  paintLists(); notice('已改名');
}
function editTitle() {
  const chat = current, title = $('title');
  if (!chat || chat.newChat || chat.readOnly || title.hidden) return;
  const box = document.createElement('input');
  box.value = chat.title; box.className = 'rename-input'; box.setAttribute('aria-label', '对话标题');
  box.maxLength = 160; title.hidden = true; title.after(box); box.focus(); box.select();
  function finish(commit) {
    if (!box.isConnected) return;
    box.onblur = null; box.remove(); title.hidden = false;
    if (commit) void renameTo(chat, box.value).catch(failed);
  }
  box.onkeydown = event => {
    if (event.isComposing) return;
    if (event.key === 'Enter' || event.key === 'Escape') { event.preventDefault(); finish(event.key === 'Enter'); }
  };
  box.onblur = () => finish(false);
}
$('title').onclick = editTitle;

// P2：手机上选文件 → 分片上传到工作区。上传完给一条路径提示，用户可在 Mac 上继续处理。
$('ws-pick').onclick = $('context-workspace').onclick = () => pickWorkspace().catch(failed);
$('context-host').onclick = () => hostSheet().catch(failed);
$('drawer-computer-picker').onclick = () => hostSheet().catch(failed);
$('plan-status').onclick = () => ops.stats().catch(failed);
$('ws-add').onclick = () => addWorkspace();
$('hosts').onclick = () => hostSheet().catch(failed);
$('selfcheck').onclick = () => selfCheck().catch(failed);
let uploadingFile = false;
async function uploadFile(file, workspace) {
  const owner = ownerOf(client.device);
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (!owner || owner !== ownerOf(client.device)) throw new Error('配对设备已变化，请重新选择文件');
  return client.upload(file.name, bytes, { destPath: '.', workspace });
}
const incoming = shareImport({
  target:()=>({device:ownerOf(client.device),workspace:state.workspace,session:current?.id,name:currentWorkspaceName(),
    textOnly:!available('codex/image'),
    otherWorkspace:!!(current?.cwd && state.workspace && current.cwd !== state.workspace)}),
  upload:uploadFile, notice,
  append:async (text, destination, hasFiles)=>{
    if(!current || (hasFiles && destination.otherWorkspace)) await createChat(destination.workspace);
    const field=$('text'),value=[field.value.trimEnd(),text].filter(Boolean).join('\n');
    if(value.length>field.maxLength)throw new Error('导入内容超过输入框字数限制');
    field.value=value;field.dispatchEvent(new Event('input'));field.focus();
  }
});
$('text').addEventListener('paste',event=>incoming.paste(event));
$('file').onchange = async () => {
  const picked = $('file').files?.[0];
  $('file').value = '';
  if (!picked || uploadingFile) return;
  const workspace = state.workspace || undefined;
  uploadingFile = true;
  notice('正在上传 ' + picked.name, true);
  try {
    const saved = await uploadFile(picked, workspace);
    notice('已上传到 ' + workspaceLabelOf(workspace) + '：' + saved.name + '（' + saved.bytes + ' 字节）');
  } catch (error) { await failed(error); }
  finally { uploadingFile = false; }
};

$('menu').onclick = async () => {
  try {
    if ($('drawer').open) return;
    resetSearch(); paintLists(); $('drawer').showModal(); void foldedProjects.sync();
    await showOtherComputers();
    if(client.info && navigator.onLine) await refreshList();
  } catch (error) { await failed(error); }
};
// 侧栏按设备、工作区和会话组织。
const state = { sort: 'updated', tab: 'work', model: null, effort: '', workspaces: [], workspace: null, defaultId: null };
const byUpdated = (a, b) => (b.updatedAt || b.created || 0) - (a.updatedAt || a.created || 0);
const byTitle = (a, b) => String(a.title || '').localeCompare(String(b.title || ''), 'zh-Hans-CN');
const foldedProjects = sidebarFolds(client, paintLists);
const ordered = list => [...list].sort(state.sort === 'title' ? byTitle : byUpdated);

function relTime(at) {
  if (!at) return '';
  const ms = Date.now() - Number(at);
  if (ms < 60_000) return '刚刚';
  if (ms < 3_600_000) return Math.floor(ms / 60_000) + '分钟';
  if (ms < 86_400_000) return Math.floor(ms / 3_600_000) + '小时';
  return Math.floor(ms / 86_400_000) + '天';
}

const expandedPreviews = new Set();
const previewSize = 5;
const pendingRowActions = new Set();
const lineIcon = name => {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg'), use = document.createElementNS(ns, 'use');
  svg.setAttribute('class', 'line-icon'); svg.setAttribute('aria-hidden', 'true');
  use.setAttribute('href', '#i-' + name); svg.append(use); return svg;
};
function drawerButton(icon, label, action, className) {
  const button = document.createElement('button');
  button.type = 'button'; button.className = className;
  button.setAttribute('aria-label', label); button.title = label;
  button.append(lineIcon(icon)); button.onclick = action;
  return button;
}
async function showOtherComputers() {
  const active = client.device;
  const list = await hosts();
  if (client.device !== active || !$('drawer').open) return;
  $('hosts').textContent = '切换电脑 · ' + list.length + ' 台';
  const box = $('other-computers');
  box.replaceChildren();
  for (const device of list) {
    if (hostOf(device) === hostOf(active)) continue;
    const row = document.createElement('button'), name = document.createElement('span');
    row.type = 'button';
    name.textContent = computerName(device, list);
    row.setAttribute('aria-label', '切换到 ' + name.textContent);
    const action = document.createElement('small');
    action.textContent = '切换';
    row.append(lineIcon('display'), name, action);
    row.onclick = async () => {
      box.inert = true;
      try { await switchHost(device); } catch (error) { notice(explain(error)); }
      finally { box.inert = false; }
    };
    box.append(row);
  }
  box.hidden = !box.childElementCount;
}
function paintDevice() {
  const device = client.device;
  const name = device?.label || (hostOf(device) ? '电脑 · ' + hostOf(device).slice(0, 6) : '我的电脑');
  $('device-label').textContent = name;
  $('drawer-computer-picker').setAttribute('aria-label', '切换电脑，当前是' + name);
  const live = !!client.info && !client.needsProbe && navigator.onLine && $('dot').classList.contains('live');
  const route = client.entries.find(entry => entry.origin === client.activeOrigin);
  const host = client.activeOrigin && new URL(client.activeOrigin).hostname;
  let network = route?.name;
  if (!network && host) {
    if (host === 'localhost' || host === '[::1]' || /^127(?:\.\d+){3}$/.test(host)) network = '本机';
    else if (isLanOrigin(client.activeOrigin) || /^(?:169\.254\.|\[fe[89ab])/i.test(host)) network = '局域网';
  }
  const routeName = live ? network || '已连接' : navigator.onLine ? '连接中' : '离线';
  const timing = live && Number.isFinite(client.handshakeMs) ? client.handshakeMs + ' ms' : '';
  $('route-name').textContent = routeName;
  $('route-time').textContent = timing; $('route-time').hidden = !timing;
  $('drawer-route').classList.toggle('live', live);
  $('drawer-route').title = routeName + (timing ? ' · 上次网关握手 ' + timing : '') + '，查看连接线路';
  $('drawer-route').setAttribute('aria-label', $('drawer-route').title);
}
function deviceFoldKey() { return 'replica-sidebar-device:' + ownerOf(client.device); }
function paintDeviceGroups() {
  const visible = !$('drawer-search').hidden || localStorage.getItem(deviceFoldKey()) !== 'closed';
  $('device-groups').hidden = !visible;
  $('device-toggle').setAttribute('aria-expanded', String(visible));
}
$('device-toggle').onclick = () => {
  const wasOpen = !$('device-groups').hidden;
  resetSearch(); localStorage.setItem(deviceFoldKey(), wasOpen ? 'closed' : 'open'); paintLists();
};
$('drawer-route').onclick = () => ops.services();

async function changeChatFlag(chat, flag) {
  const owner = ownerOf(client.device), key = JSON.stringify([owner, chat.id, flag]);
  if (pendingRowActions.has(key)) return;
  const next = !chat[flag]; pendingRowActions.add(key);
  try {
    if (flag === 'pinned') await client.pin(chat.id, next);
    else await client.archive(chat.id, next);
    if (owner !== ownerOf(client.device)) return;
    await refresh();
    if (owner !== ownerOf(client.device)) return;
    paintLists();
    notice((next ? '已' : '已取消') + (flag === 'pinned' ? '置顶' : '归档'));
  } finally { pendingRowActions.delete(key); }
}
function chatRow(chat, showProject = false) {
  const active = current?.id === chat.id;
  const unread = !active && (chat.nativeUnread ?? (chat.readAt && chat.updatedAt > chat.readAt));
  const row = document.createElement('div');
  row.className = 'chat-row'; row.dataset.chat = chat.id;
  row.classList.toggle('on', active); row.classList.toggle('unread', Boolean(unread)); row.classList.toggle('running', !!chat.running);
  const main = document.createElement('button'); main.className = 'chat-main';
  main.dataset.drawerKey = 'select:' + chat.id;
  if (active) main.setAttribute('aria-current', 'true');
  const title = document.createElement('b'); title.textContent = chat.title || '新对话'; main.title = title.textContent; main.append(title);
  const meta = [chat.running ? '正在回复…' : unread ? '未读' : '', showProject ? workspaceLabelOf(chat.cwd) : ''].filter(Boolean);
  if (meta.length) { const sub = document.createElement('i'); sub.textContent = meta.join(' · '); main.append(sub); }
  main.onclick = () => { $('drawer').close(); if (!active) select(chat);
    if(chat.searchTerm)nativeTools.matches(chat.id,chat.searchTerm).catch(failed); };
  row.append(main);
  const when = document.createElement('span'); when.className = 'chat-when'; when.textContent = relTime(chat.updatedAt || chat.created);
  if (chat.newChat || (chat.readOnly && !(chat.archived && nativeTools.supported('session/archive')))) { row.append(when); return row; }
  const more = drawerButton('more', '更多操作：' + title.textContent, () => sessionMenu(chat), 'icon-button more');
  more.dataset.drawerKey = 'more:' + chat.id;
  if (!active && when.textContent) { more.classList.add('with-time'); more.append(when); }
  row.append(more);
  if (active) {
    for (const [flag, icon, label] of [['archived', 'archive', '归档'], ['pinned', 'pin', '置顶']]) {
      const quick = drawerButton(icon, (chat[flag] ? '取消' : '') + label, () => changeChatFlag(chat, flag).catch(failed), 'icon-button row-' + icon);
      quick.dataset.drawerKey = flag + ':' + chat.id;
      quick.setAttribute('aria-pressed', String(!!chat[flag]));
      row.append(quick);
    }
  }
  return row;
}

function basename(path) {
  return String(path || '').split('/').filter(Boolean).pop() || '';
}
function workspaceTitle(item) {
  return item.id === state.defaultId && item.name === 'default-workspace' ? '默认工作区' : item.name;
}
function workspaceLabelOf(cwd) {
  const match = state.workspaces.find(item => item.path === cwd);
  if (match) return workspaceTitle(match);
  const name = basename(cwd);
  if (name) return name;
  const fallback = state.workspaces.find(item => item.id === state.defaultId);
  return fallback ? workspaceTitle(fallback) : '默认工作区';
}
function currentWorkspaceName() {
  const match = state.workspaces.find(item => item.path === state.workspace);
  return match ? workspaceTitle(match) : (state.workspace ? basename(state.workspace) : '默认工作区');
}
function paintWorkspace() {
  const name = currentWorkspaceName();
  $('ws-label').textContent = name; $('context-name').textContent = name;
  $('chat-project').hidden = !current?.cwd;
  $('chat-project').textContent = current?.cwd ? workspaceLabelOf(current.cwd) : '';
  $('context-workspace').setAttribute('aria-label', '新对话和上传使用 ' + name + '，选择工作区');
}
let workspaceRevision = 0;
async function loadWorkspaces() {
  const revision = ++workspaceRevision;
  const device = client.device, owner = ownerOf(device);
  const data = await client.workspaces();
  if (client.device !== device || revision !== workspaceRevision) return;
  const saved = await identity('get', null, 'selected-project:' + owner);
  if (client.device !== device || revision !== workspaceRevision) return;
  const remembered = sessionStorage.getItem('replica-workspace:' + hostOf(device)) || saved;
  state.workspaces = data.items || [];
  state.defaultId = data.defaultId || null;
  state.workspace = state.workspaces.find(item => item.path === remembered)?.path
    || state.workspaces.find(item => item.default)?.path || null;
  paintWorkspace();
  await identity('put', data, 'projects:' + owner);
}
async function useWorkspace(item) {
  workspaceRevision++;
  const device = client.device;
  state.workspace = item.path;
  sessionStorage.setItem('replica-workspace:' + hostOf(device), item.path);
  paintLists();
  await identity('put', item.path, 'selected-project:' + ownerOf(device));
}
const addWorkspace = workspacePicker({ client, failed,
  selected: async (registered, created) => {
    const owner = ownerOf(client.device);
    let item = state.workspaces.find(w => w.id === registered.workspaceId);
    if (!item) {
      item = { id: registered.workspaceId, name: registered.title || basename(registered.path),
        path: registered.path, sessionIds: registered.sessionIds || [] };
      state.workspaces.unshift(item);
    }
    await useWorkspace(item);
    if (owner !== ownerOf(client.device)) return;
    await identity('put', { items: state.workspaces, defaultId: state.defaultId }, 'projects:' + owner);
    notice((created ? '已添加并选用 ' : '已选用 ') + item.name);
  },
});
function workspaceShortcuts(project) {
  const codex = client.engine === 'codex';
  openSheet(workspaceTitle(project), [
    { label: codex ? '用于新对话' : '用于新对话和上传', hint: project.path, selected: project.path === state.workspace, run: () => useWorkspace(project) },
    ...(codex ? [
      ...(nativeTools.supported('file/list') ? [{label:'浏览工作区文件',run:()=>ops.files('.',project.path)}] : []),
      ...(project.nativeProject && nativeTools.supported('codex/project-roots') ? [{label:'管理项目',run:()=>nativeTools.project(project)}] : []),
    ] : [{ label: '浏览工作区文件', run: () => ops.files('.', project.path) },
      { label: '管理工作区', run: () => ops.workspaceMenu() }]),
  ]);
}
async function pickWorkspace() {
  const codex = client.engine === 'codex';
  const items = state.workspaces.filter(item => !item.readOnly).map(item => ({
    label: workspaceTitle(item), hint: item.path, selected: item.path === state.workspace,
    run: async () => { await useWorkspace(item); notice((codex ? '新对话将使用 ' : '新对话和上传文件将使用 ') + item.name); },
  }));
  if (available('workspace/register')) items.push({ label: '添加工作区', run: addWorkspace });
  openSheet(codex ? '新对话的工作区' : '新对话与上传的工作区', items);
}

function renderInto(box, list, emptyText) {
  box.replaceChildren();
  if (!list.length && emptyText) {
    const tip = document.createElement('p'); tip.className = 'hint'; tip.textContent = emptyText; box.append(tip); return;
  }
  for (const chat of list) box.append(chatRow(chat, true));
}

// 关注（置顶）+ 工作区 / 已归档 两个分区，和 App 的层级一致。
function paintLists() {
  const key = document.activeElement?.dataset.drawerKey;
  paintWorkspace(); paintDevice(); paintDeviceGroups(); drawChats();
  if (key && (document.activeElement === document.body || document.activeElement === $('drawer')))
    $('drawer').querySelector('[data-drawer-key="' + CSS.escape(key) + '"]')?.focus({ preventScroll: true });
}
function drawChats() {
  const archived = state.tab === 'archived', searching = !!$('find').value.trim();
  for (const tab of document.querySelectorAll('.tab')) {
    const on = tab.dataset.tab === state.tab; tab.classList.toggle('on', on); tab.setAttribute('aria-pressed', String(on));
  }
  const pins = archived || searching ? [] : ordered(chats.filter(chat => chat.pinned && !chat.archived));
  $('focus-toggle').hidden = pins.length === 0;
  renderInto($('focus-list'), pins, '');
  if (searching) { searchChats(); return; }
  const base = chats.filter(chat => archived ? chat.archived : !chat.archived && !chat.pinned);
  const sections=new Map();
  const list = $('chats'); list.replaceChildren();
  const projects = state.workspaces.map(w => ({ ...w, rows: [] })), other = { name: '其他会话', rows: [] };
  for (const chat of ordered(base)) {
    if(client.engine==='codex' && chat.section && chat.section.name!=='Pinned') {
      const {id,name}=chat.section;
      if(!sections.has(id)) sections.set(id,{id:'section-'+id,name,rows:[]});
      sections.get(id).rows.push(chat);
    }
    const group = projects.find(w => w.sessionIds?.includes(chat.id)) || projects.find(w => w.path === chat.cwd) || other;
    group.rows.push(chat);
    const recent = chat.desktopChat && projects.find(w => w.recent);
    if (recent && recent !== group) recent.rows.push(chat);
  }
  for (const project of [...sections.values(),...projects, other]) {
    if (!project.rows.length && (archived || !project.path)) continue;
    const name = project.path ? workspaceTitle(project) : project.name;
    const key = JSON.stringify([state.tab, project.id || project.path || null]);
    const previewKey = JSON.stringify([ownerOf(client.device), key]);
    const folded = foldedProjects.has(key);
    const head = document.createElement('div'); head.className = 'workspace-group';
    const toggle = drawerButton(folded ? 'folder' : 'folder-open', name, () => {
      foldedProjects.set(key, !folded); paintLists();
    }, 'group-toggle');
    const heading = document.createElement('span'); heading.textContent = name; toggle.append(heading);
    toggle.dataset.drawerKey = 'folder:' + key; toggle.setAttribute('aria-expanded', String(!folded));
    head.append(toggle);
    if (project.path && !archived) {
      const options = drawerButton('more', name + '的工作区操作', () => workspaceShortcuts(project), 'icon-button group-menu');
      options.dataset.drawerKey = 'options:' + key; head.append(options);
      const add = drawerButton('chat-add', '在' + name + '新建对话', () => newChat(project), 'group-new');
      add.append(document.createTextNode('对话')); add.dataset.drawerKey = 'create:' + key; head.append(add);
    }
    list.append(head);
    if (folded) continue;
    if (state.sort === 'workspace') project.rows.sort((a,b) => (project.sessionIds?.indexOf(a.id) ?? 0) - (project.sessionIds?.indexOf(b.id) ?? 0));
    const expanded = expandedPreviews.has(previewKey);
    // Keep the open conversation visible even if it is older than the five most recent.
    const rows = expanded ? project.rows : project.rows.filter((chat, index) => index < previewSize || chat.id === current?.id);
    for (const chat of rows) list.append(chatRow(chat));
    const extra = project.rows.slice(previewSize).filter(chat => chat.id !== current?.id).length;
    if (extra) {
      const more = drawerButton('down', expanded ? '收起会话列表' : '显示其余 ' + extra + ' 个会话', () => {
        if (expanded) expandedPreviews.delete(previewKey); else expandedPreviews.add(previewKey);
        paintLists();
      }, 'group-preview');
      more.dataset.drawerKey = 'preview:' + key; more.setAttribute('aria-expanded', String(expanded)); list.append(more);
    }
  }
  if (!base.length && !pins.length) {
    const tip = document.createElement('p'); tip.className = 'hint';
    tip.textContent = archived ? '还没有归档的会话' : '还没有对话'; list.append(tip);
  }
}

function sessionMenu(chat) {
  const isCurrent = current?.id === chat.id;
  openSheet(chat.title || '当前会话', [
    ...(chat.sideParent?[{label:'回到主会话',run:()=>{closeSheet();select(chat.sideParent);}}]:[]),
    ...(nativeTools.supported('codex/read-state') && !chat.newChat?[{label:chat.nativeUnread?'标为已读':'标为未读',run:async()=>{
      const read=!!chat.nativeUnread,host=client.device;
      if(isCurrent&&!read){keepUnread=scopeKey(chat.id);clearTimeout(readTimer);}
      try {
        const r=await client.call('codex/read-state',{session:chat.id,read});
        if(r.supported===false) throw new Error('这条会话还没有桌面阅读状态');
        if(host===client.device) {chat.nativeUnread=!read;await refreshList();}
      } catch(e){if(isCurrent) keepUnread='';throw e;}
    }}]:[]),
    ...(isCurrent ? [{ label: '重命名对话', leave: true, run: () => { if ($('drawer').open) $('drawer').close(); editTitle(); } }] : []),
    { label: chat.pinned ? '取消置顶' : '置顶', run: () => changeChatFlag(chat, 'pinned') },
    ...(nativeTools.supported('session/fork') ? [{label:'复制出分支',run:()=>openBranch(chat)}] : []),
    ...(isCurrent && nativeTools.supported('codex/progress') ? [{label:'Codex 会话工具',run:toolsMenu}] : []),
    ...(client.engine === 'codex' ? [] : [{ label: '导出完整会话日志', run: () => ops.exportChat(chat) },
    { label: '复制出分支', hint: '从当前进度开始', run: () => openBranch(chat) },
    { label: '调整工作区内顺序', run: () => ops.placeChat(chat) }]),
    ...(isCurrent && client.engine !== 'codex' ? [
      { group: '工具', label: '会话统计与待办', hint: statsSummary(), run: () => ops.stats() },
      { group: '工具', label: '工作区与会话工具', run: () => ops.menu() },
    ] : []),
    { label: chat.archived ? '取消归档' : '归档', run: () => changeChatFlag(chat, 'archived') },
  ]);
}
let searchNumber=0;
function resetSearch() {
  ++searchNumber; clearTimeout($('find').timer); $('find').value = '';
  $('drawer-search').hidden = true; $('find-toggle').setAttribute('aria-expanded', 'false');
}
$('find-toggle').onclick = () => {
  if (!$('drawer-search').hidden) { resetSearch(); paintLists(); return; }
  $('drawer-search').hidden = false; $('find-toggle').setAttribute('aria-expanded', 'true');
  paintDeviceGroups(); $('find').focus();
};
$('find').onkeydown = event => {
  if (event.key !== 'Escape') return;
  event.preventDefault(); event.stopPropagation(); resetSearch(); paintLists(); $('find-toggle').focus();
};
function searchChats() {
  const query=$('find').value.trim(), number=++searchNumber;
  clearTimeout($('find').timer);
  if (!query) {paintLists();return;}
  const scope = chats.filter(chat => Boolean(chat.archived) === (state.tab === 'archived'));
  const hits = new Map(scope.filter(c => String(c.title || '').toLocaleLowerCase().includes(query.toLocaleLowerCase())).map(c => [c.id,c]));
  const byId = new Map(scope.map(c => [c.id,c]));
  if (!available('session/search')) return renderInto($('chats'),[...hits.values()],'没有匹配的对话');
  renderInto($('chats'),[...hits.values()],'正在检索正文');
  $('find').timer=setTimeout(async()=>{
    let after;
    try {
      do {
        const found=await client.call('session/search',{query,after,archived:state.tab==='archived'});
        if (number!==searchNumber) return;
        for(const hit of found.items) if(byId.has(hit.sessionId)) hits.set(hit.sessionId,nativeTools.supported('codex/occurrences') ?
          {...byId.get(hit.sessionId),searchTerm:query} : byId.get(hit.sessionId));
        const next=found.hasMore?found.after:null;
        renderInto($('chats'),[...hits.values()],next?'正在检索更早的会话':'没有匹配的对话');
        if (!next || next===after) break;
        after=next;
      } while(number===searchNumber);
    } catch(error){if(number===searchNumber)renderInto($('chats'),[...hits.values()],explain(error));}
  },250);
}
$('find').oninput = paintLists;
$('drawer').addEventListener('close', () => { resetSearch(); document.querySelector('.list-tools').open = false; });
$('close').onclick = () => $('drawer').close();
const drawerTools = document.querySelector('.list-tools');
$('drawer').addEventListener('click', event => {
  if (drawerTools.open && !drawerTools.querySelector('summary').contains(event.target)) drawerTools.open = false;
});
let dismissedWorker;
navigator.serviceWorker?.ready.then(reg => {
  const updateHint = () => {
    $('drawer-update').hidden = !reg.waiting || reg.waiting === dismissedWorker || !reg.active;
  };
  $('update-dismiss').onclick = () => { dismissedWorker = reg.waiting; updateHint(); };
  $('update-details').onclick = () => selfCheck().catch(failed);
  const watch = () => reg.installing?.addEventListener('statechange', updateHint);
  reg.addEventListener('updatefound', watch);
  navigator.serviceWorker.addEventListener('controllerchange', updateHint);
  watch(); updateHint();
}).catch(() => {});
$('forget').onclick = () => removeHostSheet().catch(failed);
// ── P3：扩展页 ────────────────────────────────────────────────
// 扩展页跑在 sandbox iframe 里（allow-scripts 不给 allow-same-origin），它拿不到本页的
// 设备密钥与 localStorage；所有能力调用都回到这里，用已鉴权的 client 兑现。
const extStorage = {
  get: key => localStorage.getItem(key), set: (key, value) => localStorage.setItem(key, value),
  delete: key => localStorage.removeItem(key), keys: () => Object.keys(localStorage),
};
let extBridge = null, extCards = [];

function renderCards() {
  const box = $('ext-cards'); box.replaceChildren();
  for (const card of extCards.slice(-6)) {
    const article = document.createElement('article'); article.className = 'ext-card';
    if (card.title) { const h = document.createElement('h3'); h.textContent = card.title; article.append(h); }
    if (card.text) { const p = document.createElement('p'); p.textContent = card.text; article.append(p); }
    box.append(article);
  }
}

function pickFile(accept) {
  return new Promise(resolve => {
    const input = $('ext-file');
    input.value = ''; input.accept = accept || ''; input.hidden = false;
    input.onchange = async () => {
      const picked = input.files?.[0];
      input.hidden = true;
      if (!picked) { resolve(null); return; }
      const bytes = new Uint8Array(await picked.arrayBuffer());
      let binary = '';
      for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
      resolve({ name: picked.name, bytes: bytes.length, data: btoa(binary) });
    };
    input.click();
  });
}

function saveFile({ name, data }) {
  const binary = atob(data); const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  const url = URL.createObjectURL(new Blob([bytes]));
  const link = document.createElement('a'); link.href = url; link.download = name || 'download.bin';
  link.click(); setTimeout(() => URL.revokeObjectURL(url), 4000);
  return { saved: true, name: name || 'download.bin', bytes: bytes.length };
}

async function openExtension(slug) {
  if(!$('ext').open)$('ext').showModal();
  const meta = await client.extMeta(slug);
  $('ext-name').textContent = meta.name + ' · ' + meta.version;
  const missing = meta.consent.filter(cap => !meta.granted.includes(cap));
  if (missing.length) {
    const ok = window.confirm(`${meta.name} 申请这些需要你同意的能力：\n\n${missing.join('\n')}\n\n允许吗？`);
    if (ok) { await client.grant(slug, missing); meta.granted = [...meta.granted, ...missing]; }
  }
  extCards = []; renderCards();
  extBridge = createBridge({ slug, version: meta.version, declared: meta.capabilities, granted: meta.granted,
    device: client.device?.id || null, session: current?.id || null, client, storage: extStorage, pickFile, saveFile, cards: extCards });
  const hint = $('ext-hint');
  hint.hidden = !meta.consent.length;
  hint.textContent = meta.consent.length
    ? `已授权：${meta.granted.join(', ') || '（无）'}；需要同意但未授予：${meta.consent.filter(c => !meta.granted.includes(c)).join(', ') || '（无）'}`
    : '';
  const frame = $('ext-frame'); frame.hidden = false;
  const url = new URL(meta.url, client.activeOrigin || location.origin);
  if (url.origin !== (client.activeOrigin || location.origin) || !url.pathname.startsWith('/ext/')) throw new Error('扩展地址无效');
  url.searchParams.set('t',Date.now());
  frame.src = url.href;
  frame.onload = () => frame.contentWindow?.postMessage({ kind: 'ready', context: extBridge.context() }, '*');
  notice('扩展已加载：' + meta.name);
}

$('extensions').onclick = async () => {
  const list = $('ext-list'); list.replaceChildren();
  $('ext-frame').hidden = true; $('ext-cards').replaceChildren();
  $('ext').showModal();
  try {
    const desk=document.createElement('button'); desk.className='ext-open';desk.textContent='查看桌面已安装插件';
    desk.onclick=()=>ops.plugins().catch(failed);list.append(desk);
    const [mobile,inventory]=await Promise.all([client.extensions(),client.call('plugins/list').catch(()=>({entries:[]}))]);
    const items=mobile.items;
    for (const entry of inventory.entries.filter(e=>e.moduleName&&!e.moduleName.startsWith('@deepseek-ai/')&&!e.moduleName.startsWith('cordis:'))) {
      const item=document.createElement('button');item.type='button';item.className='ext-open';
      item.textContent=(entry.moduleName.includes('purge-community')?'Purge · ':'')+entry.moduleName+' · '+(entry.enabled===false?'已停用':'桌面插件');
      const page=items.find(p=>p.packageName===entry.moduleName);
      item.onclick=()=>page?openExtension(page.slug).catch(failed):ops.pluginDetail(entry,items).catch(failed);
      list.append(item);
    }
    if (!items.length) { const p = document.createElement('p'); p.className = 'hint';
      p.textContent = '尚未安装声明手机页面的扩展。'; list.append(p); return; }
    for (const item of items) {
      const row = document.createElement('div'); row.className = 'ext-row';
      const open = document.createElement('button'); open.className = 'ext-open'; open.textContent = `${item.name} · ${item.version}`;
      open.onclick = () => openExtension(item.slug).catch(failed);
      row.append(open); list.append(row);
    }
  } catch (error) { await failed(error); }
};
$('ext-close').onclick = () => { $('ext-frame').src = 'about:blank'; $('ext-frame').hidden = true; $('ext').close(); };

window.addEventListener('message', async event => {
  const frame = $('ext-frame');
  if (!extBridge || !frame || event.source !== frame.contentWindow) return;
  const message = event.data;
  if (!message || typeof message !== 'object' || typeof message.kind !== 'string') return;
  const reply = await extBridge.dispatch(message);
  if (reply.kind === 'reply' && message.kind === 'request') frame.contentWindow.postMessage(reply, '*');
  if (reply.kind === 'ready') frame.contentWindow.postMessage(reply, '*');
  if (reply.kind === 'closed') $('ext-close').onclick();
  if (message.cap === 'card.write' && reply.ok) renderCards();
});

const refPicker=referencePicker($('text'),$('references'),query=>!available('references/search') ? {} : client.call('references/search',{
  session:current?.newChat?undefined:current?.id,workspace:current?.cwd || state.workspace || undefined,query
}),()=>[ownerOf(client.device),current?.id,state.workspace].join('|'));
const ops = operations({ client, openModes:modePicker.open, canPickAgent:modePicker.canPickAgent, startWorktreeChat:async path=>{
  await client.call('workspace/register',{path});await loadWorkspaces();
  const project=state.workspaces.find(w=>w.path===path);if(!project)throw new Error('工作树登记未完成');
  if($('sheet').open)$('sheet').close();await newChat(project);
}, client, viewImage: (url,anchor) => viewer.show(url,anchor), addWorkspace, chat:()=>current, workspace:()=>state.workspace, workspaces:()=>state.workspaces, sheet:openSheet, onSheet, openExtension,
  refresh:refreshList, openChat:(id,read) => { const c=chats.find(v=>v.id===id); if (!read && c) select(c); return c; },
  compose:value=>{ $('text').value=value; fitText(); controls(); $('text').focus(); }, notice, failed });
$('stop-summary').onclick=()=>ops.stopSummary().catch(failed);
$('operations').onclick=()=>{ if ($('drawer').open) $('drawer').close(); toolsMenu(); };
const delivery = phoneDelivery({ client, database: () => db, current: () => current, box: $('outbox'), onAuth: failed, onError: failed,
  onSent: async (row, result) => {
    const parked=localDrafts.get(row.session);if(parked){delete parked.chat.newChat;delete parked.chat.initialModes;}
    if (current?.id !== row.session) { await refreshList(); return; }
    if (result.historySession) {
      if (result.historySession !== row.session) select(historyBranch(result.historySession,current));
      else followCurrent();
      void refreshList().catch(failed);
      return;
    }
    if (current.newChat) {
      current={...current};delete current.newChat;delete current.initialModes;modePicker.refresh();
      sessionStorage.setItem('replica-session',current.id);
      void identity('put',current,'chat:'+ownerOf(client.device)).catch(()=>{});
      followCurrent();void loadModels();void pollQuestions();void pollApprovals();
    }
    if (result.command) notice(result.result?.result?.text || result.error?.message || '宿主已处理命令');
    else if (row.mode === 'steer') notice('插话已送达');
  },
});
let lastEnqueue = 0;
$('composer').onsubmit = async event => {
  event.preventDefault();
  if (current?.readOnly) return;
  const input = $('text').value, text = input.trim();
  const skillKey=scopeKey(),skills=client.engine==='codex'?skillDraft().map(s=>s.key):[];
  if ((!text && !pendingPhotos.length && !queueEditor.attached && !skills.length) || sending || queueEditor.locked || photoBatch || !client.device?.id) return;
  if (new TextEncoder().encode(input).length > 24000) { notice('消息过长，请缩短后发送'); return; }
  const edit = queueEditor.checkout();
  const legacySteer = client.engine === 'codex' && client.info && !client.info.capabilities?.nativeQueue && busy && !current?.desktopChat;
  const guide=!edit?.history && client.engine==='codex' && busy && nativeTools.supported('codex/side-transfer') && (nextMode || responseMode())==='steer';
  if(guide && !activeCodexTurn){notice('当前轮次暂不可引导，可在会话工具中改为排队');return;}
  const mode = !edit?.history && (event.submitter?.id === 'steer' || legacySteer || guide) ? 'steer' : 'queue';
  const images = pendingPhotos.map(({ mediaType, data }) => ({ mediaType, data }));
  const command = client.engine !== 'codex' && !images.length && text.startsWith('/');
  if ((mode === 'steer' || command) && (!navigator.onLine || !client.info)) { notice('插话和命令需要连接电脑，内容已保留'); return; }
  sending = true; controls();
  const owner = ownerOf(client.device);
  try {
    let chat = current;
    if (!chat) {
      chat = pendingChat(state.workspace || undefined);
    }
    const messageId = edit?.ref?.id || crypto.randomUUID(), selection = modelSelection();
    lastEnqueue = Math.max(Date.now(), lastEnqueue + 1);
    await delivery.put({ owner, session: chat.id, cwd: chat.cwd, newChat: chat.newChat, created: lastEnqueue,
      messageId, mode, command, ...(edit?.history?{history:edit.history}:{}), ...(guide?{expectedTurn:activeCodexTurn}:{}),...(skills.length?{skills}:{}),text:edit?.ref ? input : text, images, modelSelection: selection, ...(edit?.ref ? {queueDraft:edit.ref} : {}),
      ...(chat.newChat && chat.initialModes ? {initialModes:{...chat.initialModes}} : {}) },edit);
    edit?.finish();if(owner===ownerOf(client.device) && chat.id===current?.id)nextMode=null;if(skills.length)setSkillDraft([],skillKey);
    if (owner !== ownerOf(client.device)) return;
    if(chat.newChat){chat.queued=true;modePicker.syncAgent();void identity('delete',null,draftKey(chat)).catch(()=>{});}
    if (!current) select(chat);
    if (current.id === chat.id) {
      if (!edit) {
        if ($('text').value === input) $('text').value = '';
        pendingPhotos.forEach(photo => URL.revokeObjectURL(photo.url)); pendingPhotos.length = 0; renderPending(); fitText();
      }
      drafts.set(chat.id, $('text').value); timeline.toLatest();
      if (chat.newChat || chat.title === '新对话') { chat.title = Array.from(text || '图片消息').slice(0, 28).join(''); $('title').textContent = chat.title; }
    }
    await delivery.paint(); void delivery.flush().catch(failed);
  } catch (error) { await failed(error); }
  finally { sending = false; controls(); }
};
setInterval(() => { void delivery.flush().catch(failed); }, 2500);
let queuePaint = 0, shownQueue = [];
function paintQueue(items) {
  shownQueue = items;
  ++queuePaint;
  const session = current?.id;
  const owner = ownerOf(client.device);
  const visible = () => session && session === current?.id && owner === ownerOf(client.device);
  renderQueue($('queue'), items, async (id, action) => {
    if (!visible()) return;
    const sender = client.forCurrentDevice();
    try { await sender.queue(session, id, action); }
    catch (error) {
      if (visible()) await failed(error);
      if (error.status !== 409) return;
    }
    if (!sender.info?.capabilities?.nativeQueue || !visible()) return;
    // Refresh before re-enabling the edited row, even if its stream frame is still in transit.
    const before = queuePaint;
    const latest = await sender.messages(session,{limit:1}).catch(() => null);
    if (visible() && queuePaint === before && latest?.queue) paintQueue(latest.queue);
  }, client.info?.capabilities?.queueDrafts ? async item => {
    if (!visible() || sending || photoBatch) return;
    await queueEditor.take(item);
    const before = queuePaint;
    if (!visible()) return;
    const latest = await client.messages(session,{limit:1}).catch(() => null);
    if (visible() && queuePaint === before && latest?.queue) paintQueue(latest.queue);
  } : undefined,nativeTools.supported('codex/side-transfer') ? {
    mode:chooseResponseMode,side:async item=>{
      if(!visible()) return;
      const parent=current;
      try {const result=await client.call('codex/side-transfer',{session,itemId:item.id,revision:item.revision});
        if(visible()) openNativeSide(result.session,item.text?.slice(0,60),parent);
      }catch(e){if(visible()) await failed(e);}
    },
  } : undefined);
}

async function loadOlder() {
  const window = historyWindow;
  const position = window.older;
  if (!current || !position || loadingPage === window) return;
  loadingPage = window;
  const button = $('older'); button.disabled = true;
  try {
    const result = await client.messages(current.id, { ...position, limit: 60 });
    if (window !== historyWindow) return;
    if (result.hasMore && !(Number.isSafeInteger(result.beforeSeq) && result.beforeSeq < position.beforeSeq)) {
      throw new Error('宿主没有返回更早的历史位置，请重新打开会话');
    }
    const thread = $('thread'), before = thread.scrollHeight, top = thread.scrollTop;
    window.addPage(result, position.beforeSeq);
    if (client.engine === 'codex') transcript.update(result.turnActivity);
    cacheCurrentHistory();
    renderHistory(window.rows, busy);
    button.hidden = !window.older;
    thread.scrollTop = top + (thread.scrollHeight - before);
  } catch (error) { if (window === historyWindow) await failed(error); }
  finally { if (loadingPage === window) { loadingPage = null; button.disabled = false; } }
}
$('older').onclick = () => { void loadOlder(); };
$('stop').onclick = async () => {
  if (!current || !busy || $('stop').disabled) return;
  const request = {chat:current.id,owner:ownerOf(client.device)};
  const visible = () => request.chat === current?.id && request.owner === ownerOf(client.device);
  stopping = request;
  controls();
  try {
    const result = await client.stop(request.chat);
    if (!visible()) return;
    if (result.stopped) {notice('已请求停止，等待电脑结束本轮。'); $('stop-summary').hidden=false;}
    else { markUnconfirmed(); notice(result.hint || '未确认中断，已放行继续发送。'); }
  } catch (error) { if (visible()) await failed(error); }
  finally { if (stopping === request) stopping = undefined; controls(); }
};
$('text').onkeydown = event => {
  if (event.key === 'Enter' && !event.isComposing && !event.shiftKey && (event.ctrlKey || event.metaKey)) {
    event.preventDefault(); $('composer').requestSubmit();
  }
};
window.addEventListener('offline', () => {
  if (client.engine === 'codex') { questionPoll++; questionView.show([]); }
  status('离线 · 等待重新连接'); controls();
});
async function checkHomeNetwork() {
  if (document.hidden || !navigator.onLine || $('chat').hidden) return;
  if (await client.preferLan()) {
    paintDevice(); resumeConnection();
  }
}
function resumeConnection() {
  controls();
  if (!client.device?.id || !navigator.onLine || document.hidden || $('chat').hidden) return;
  modePicker.refresh(); void delivery.flush().catch(failed); void checkHomeNetwork();
  if (current && !current.newChat && client.info) { followCurrent(); void pollQuestions(); void pollApprovals(); void loadModels(); }
  else if (client.info && !$('chat').hidden) void refreshList().catch(failed);
}
window.addEventListener('online', () => { client.needsProbe = true; resumeConnection(); });
window.addEventListener('online',syncFleet);
window.addEventListener('replica-route-changed', resumeConnection);
navigator.connection?.addEventListener?.('change',resumeConnection);
setInterval(checkHomeNetwork,30000);
window.addEventListener('pageshow', event => { if (event.persisted) resumeConnection(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) resumeConnection(); });
setInterval(()=>{if (!document.hidden && navigator.onLine && client.device?.discovery && !client.device.directoryEnrolled) void syncComputer().catch(()=>{});},30000);
function enterRegisteredChats() {
  registryTarget = null;
  history.replaceState(null,'','/m/');
  for (const id of ['pair-target','target-retry','admin-back']) $(id).hidden = true;
  $('scan-pair').hidden = $('pair-form').hidden = false;
  $('pair-description').hidden = false;
  $('paired-manager').hidden = false;
  $('saved-computers').hidden = false;
  $('drawer').querySelector('a.fleet-entry').href = '/admin';
  notice('');
  $('menu').click();
}
async function openRegisteredService() {
  const host = registryTarget.get('computer'), slot = registryTarget.get('registration');
  const label = registryTarget.get('label')?.slice(0,120) || '所选网关';
  const target = $('pair-target'), retry = $('target-retry');
  target.hidden = $('admin-back').hidden = false;
  $('pair-description').hidden = $('paired-manager').hidden = true;
  $('saved-computers').hidden = $('scan-pair').hidden = $('pair-form').hidden = retry.hidden = true;
  if (!tokenPattern.test(slot || '') || (host !== null && !tokenPattern.test(host))) {
    target.textContent = '服务链接无效，请返回管理后台重新选择。';
    return;
  }
  target.textContent = label + ' · ' + (host || slot).slice(0,12);
  const saved = (await hosts()).find(device => host ? hostOf(device) === host : device.discovery?.id === slot);
  if (saved) {
    status('正在连接所选网关');
    notice('正在打开这台电脑的会话…',true);
    try {
      await switchHost(saved);
      enterRegisteredChats();
      return;
    } catch (error) {
      retry.hidden = false;
      notice(explain(error),true);
    }
  }
  if (host) {
    $('pair-description').hidden = false;
    $('scan-pair').hidden = $('pair-form').hidden = false;
  } else if (!saved) {
    notice('这条登记尚未上报电脑编号。请在已配对的浏览器打开管理后台补全编号，再进入会话。',true);
  }
}
$('target-retry').onclick = () => openRegisteredService().catch(failed);
async function boot() {
  if (!isSecureContext || !crypto.subtle) throw new Error('请通过受信任的 HTTPS 地址或电脑本机 localhost 打开。');
  db = await openMobileDb();
  syncFleet();
  $('saved-computers').hidden = !(await hosts()).length;
  if (registryTarget) { await openRegisteredService(); return; }
  if (location.hash === '#add-computer') {
    history.replaceState(null,'',location.pathname);
    $('cancel-pair').hidden = false;
    $('cancel-pair').textContent = '返回电脑管理';
    pairingFromManager = true;
    $('scan-pair').focus({preventScroll:true});
    return;
  }
  // 扫 Mac 设置页的二维码进来：形如 /m/#pair=<配对码>，填好直接配，不用手输。
  const ticket = new URLSearchParams(location.hash.slice(1)).get('pair');
  if (ticket) {
    $('code').value = ticket;
    history.replaceState(null, '', location.pathname);
    $('pair-form').requestSubmit();
    return;
  }
  // 逃生口：?reset=1 一律清掉本地绑定回到配对页（换过数据根、换过 Mac、缓存顽固时用）。
  if (new URLSearchParams(location.search).has('reset')) {
    await forget(); view(false); status(''); notice('已清除本机配对状态，请用新的配对码重新配对', true);
    return;
  }
  const saved = await currentComputer(db);
  if (saved) await restoreComputer(saved);
}
async function restoreComputer(saved) {
  const generation = authGeneration;
  await saveComputer(db, saved);
  if (generation !== authGeneration) return;
  client.loadRoutes(hostOf(saved));
  client.device = saved; view(true); controls();
  const owner=ownerOf(saved);
  const [last,savedList,projects,chosen]=await Promise.all(['chat:','list:','projects:','selected-project:'].map(k=>identity('get',null,k+owner)));
  if (generation !== authGeneration) return;
  state.workspaces=projects?.items || [];state.defaultId=projects?.defaultId || null;
  state.workspace=state.workspaces.find(w=>w.path===chosen)?.path || state.workspaces.find(w=>w.default)?.path || null;
  const cachedChats = await listedChats((savedList || []).filter(c=>!c.newChat),owner);
  if (generation !== authGeneration) return;
  chats = cachedChats;
  await notification.sync({reload:false});
  if (generation !== authGeneration) return;
  if (!current && !notification.pending() && last && (!last.newChat || chats.some(c=>c.id===last.id))) {
    if (!chats.some(c=>c.id===last.id)) chats.unshift(last);
    select(last);
  }
  status('正在连接');
  while (generation === authGeneration) {
    try { await client.resume(saved); if (generation === authGeneration) await start(); return; }
    catch (error) {
      if (generation !== authGeneration) return;
      if (error.status === 401) {
        await failed(error);
        if (generation !== authGeneration || client.device !== saved) return;
      }
      if (error.message.includes('身份不符')) {
        client.device = null; client.info = null; view(false); status('');
        notice('当前地址的网关身份不同。原配对已保留，可以重新打开重试，或输入这台电脑的配对码。', true);
        return;
      }
      status('网关暂不可达 · 正在重连');
      await new Promise(resolve => setTimeout(resolve, 2500));
    }
  }
}
boot().catch(error => {
  // 不要留下一个点了没反应的按钮：把原因和正确地址挂在屏幕上。
  $('connect').disabled = false;
  notice(error.message + ' · 手机入口 ' + phoneEntry, true);
});
$('notify').onclick = () => pushSettings().catch(failed);


async function refreshList() { await refresh(); await loadWorkspaces().catch(() => {}); paintLists(); }

// ——— @ 引用工作区文件
const joinPath = (base, name) => (!base || base === '.' ? name : base.replace(/\/+$/, '') + '/' + name);
const parentOf = base => { const cut = base.replace(/\/+$/, '').split('/'); cut.pop(); return cut.join('/') || '.'; };
function insertAtCursor(text) {
  const box = $('text');
  box.value = box.value.replace(/@[^\s]*$/, '') + text + ' ';
  fitText(); controls(); box.focus();
  box.setSelectionRange(box.value.length, box.value.length);
}
async function browse(path = '.') {
  const data = await onSheet(client.listDir(path, (client.engine==='codex' && current?.cwd) || state.workspace || undefined));
  const items = [];
  if (path !== '.') items.push({ label: '⬆︎ 上一级', hint: path, run: () => browse(parentOf(path)) });
  for (const entry of data.entries) {
    items.push({
      label: (entry.dir ? '📁  ' : '📄  ') + entry.name,
      leave: !entry.dir, run: () => (entry.dir ? browse(joinPath(path, entry.name)) : insertAtCursor('@' + joinPath(path, entry.name))),
    });
  }
  openSheet('引用文件 · ' + path, items);
}

// ——— 斜杠命令：输入框里单独一个 / 时给出常用命令提示（命令本身交给 Mac 上的宿主执行）
$('text').addEventListener('input', () => {
  if ($('text').value === '/' && current && client.engine!=='codex') void ops.commands().catch(failed);
});

// ——— 未读角标：页面在后台时来消息，标题上加计数
const baseTitle = document.title;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  unread = 0; document.title = baseTitle;
});
let unread = 0, webPushActive=false;
function markUnread() {
  unread += 1;
  document.title = '(' + unread + ') ' + baseTitle;
  // 系统通知：iOS 16.4+ 装到主屏后才有 Notification；没授权就只留角标。
  try {
    if (webPushActive || typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    const latest = $('messages').lastElementChild?.innerText?.slice(0, 120) || '电脑上有新回复';
    new Notification('DSH Mobile', { body: latest, tag: 'dsh-reply', icon: '/m/icon-192.png?v=whale', badge: '/m/whale-badge.png' });
  } catch { /* 通知不可用就当没有 */ }
}
// ——— 审批卡：手机在看时由手机作答（网关握着宿主的 approval/request 钩子）
const questionView = questionCards($('questions'), async (id, answers) => {
  const chat = current;
  try { await client.answer(chat.id, id, answers); if (chat === current) notice(client.engine === 'codex' ? '提问已处理' : '回答已提交'); }
  catch (error) {
    if (chat !== current || error.status !== 409 || client.engine !== 'codex') throw error;
    questionPoll++; questionView.show([]); notice('这道提问已结束');
  }
  finally { if (chat === current) await pollQuestions(); }
}, $('plan-review'));
let questionPoll = 0;
async function pollQuestions() {
  const chat = current;
  if (!chat || chat.newChat || document.hidden || !client.info || !client.device?.id) return;
  const sequence = ++questionPoll;
  try {
    const { items } = await client.questions(chat.id);
    if (chat === current && sequence === questionPoll) questionView.show(items);
  } catch (error) {
    if (chat !== current || sequence !== questionPoll) return;
    if (client.engine === 'codex') questionView.show([]);
    if (error.status === 401) await failed(error);
  }
}
let approvalRead = 0;
async function pollApprovals() {
  const chat = current;
  if (document.hidden || !chat || chat.newChat || !client.info) return;
  const revision = ++approvalRead;
  try {
    const { items } = await client.approvals(chat.id);
    if (chat === current && revision === approvalRead) renderApprovals(items);
  } catch (error) { if (error.status === 401 && chat === current) await failed(error); }
}
function renderApprovals(items) {
  let card = $('approval');
  if (!items.length) { card?.remove(); return; }
  if (!card) {
    card = document.createElement('div'); card.id = 'approval'; card.className = 'approval-card';
    $('composer').before(card);
  }
  card.replaceChildren();
  for (const item of items) {
    const title = document.createElement('p');
    title.className = 'approval-title';
    title.textContent = (item.tool ? item.tool : '工具') + ' 想在你电脑上执行一次';
    const why = document.createElement('p');
    why.className = 'hint';
    why.textContent = item.reason || 'DSH 需要你的确认才能继续';
    const row = document.createElement('div'); row.className = 'approval-actions';
    const yes = document.createElement('button'); yes.className = 'quiet small'; yes.textContent = item.onceLabel || '允许一次';
    const sessionYes = document.createElement('button'); sessionYes.className='quiet small';sessionYes.textContent='本会话允许';
    const no = document.createElement('button'); no.className = 'quiet small danger'; no.textContent = '拒绝';
    const decide = async outcome => {
      if (current?.id !== item.session) return;
      yes.disabled = sessionYes.disabled = no.disabled = true;
      try { await client.respond(item.id, outcome, item.session); notice(outcome === 'rejected' ? '已拒绝' : outcome==='allowed-session'?'已在本会话允许':'已允许'); }
      catch (error) { await failed(error); }
      finally { void pollApprovals(); }
    };
    yes.onclick = () => decide('allowed-once'); no.onclick = () => decide('rejected');
    if(item.allowOnce!==false)row.append(yes);
    if(item.allowSession){sessionYes.onclick=()=>decide('allowed-session'); row.append(sessionYes);}
    row.append(no);
    card.append(title, why, row);
  }
}
setInterval(() => { void pollQuestions(); pollApprovals().catch(() => {}); }, 4000);

function pushTestLabel(test) {
  if (test.state === 'scheduled') return Date.now() - test.at < 90000 ? '等待网关发送' : '未取得投递回执，请重试';
  if (test.state === 'accepted') return '推送服务已接受' + (test.status ? ' · HTTP ' + test.status : '');
  if (test.state === 'expired') return '订阅已失效，请重新开启';
  return test.status ? '推送服务拒绝 · HTTP ' + test.status + (test.reason ? ' · ' + test.reason : '') : '网关未取得推送服务回执';
}

function samePushKey(subscription, key) {
  const saved = subscription?.options?.applicationServerKey;
  return !!saved && b64(saved) === key;
}

async function pushWorkerVersion(registration) {
  const reg = registration || await navigator.serviceWorker?.getRegistration('/m/');
  if (!reg?.active) return '';
  const channel = new MessageChannel();
  return new Promise(resolve => {
    const finish = version => { clearTimeout(timer); channel.port1.close(); resolve(version); };
    const timer = setTimeout(() => finish(''),700);
    channel.port1.onmessage = e => finish(typeof e.data === 'string' ? e.data : '');
    try { reg.active.postMessage({kind:'push-worker-version'},[channel.port2]); } catch { finish(''); }
  });
}
async function registerPush(subscription, generation) {
  if (generation !== authGeneration) return;
  const {endpoint, keys} = subscription.toJSON();
  await client.pushSubscribe({ endpoint, keys, agent: navigator.userAgent.slice(0,120) });
  if (generation === authGeneration) webPushActive = true;
}

async function pushRegistration(key, create = false) {
  return computerPushRegistration(navigator.serviceWorker,hostOf(client.device),key,
    async (sub,pub) => sub.options?.applicationServerKey ? samePushKey(sub,pub) :
      (await client.call('push/status',{endpoint:sub.endpoint})).subscriptions>0,create);
}
async function restorePush() {
  const generation = authGeneration;
  try {
    const {publicKey} = await client.pushKey();
    if (generation !== authGeneration) return;
    const reg = await pushRegistration(publicKey);
    const local = await reg?.pushManager.getSubscription();
    if (!local || generation !== authGeneration) return;
    const status = await client.call('push/status', {endpoint:local.endpoint});
    if (generation !== authGeneration || status.lastTest?.state === 'expired') return;
    if (status.subscriptions) { webPushActive = true; return; }
    if (samePushKey(local,publicKey)) await registerPush(local,generation);
  } catch { /* Opening notification settings offers an explicit retry. */ }
}

navigator.serviceWorker?.addEventListener('controllerchange', () => {
  if (client.info && globalThis.Notification?.permission === 'granted') void restorePush();
});

async function pushSettings() {
  const generation = authGeneration;
  const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  const key = supported && (await client.pushKey()).publicKey;
  if (generation !== authGeneration) return;
  const reg = key ? await pushRegistration(key,true) : null;
  const local = await reg?.pushManager.getSubscription();
  const result = await client.call('push/status',local ? {endpoint:local.endpoint} : {});
  if (generation !== authGeneration) return;
  const matchingKey = samePushKey(local,key) || (!local?.options?.applicationServerKey && !!result.subscriptions);
  const enrolled = !!local && matchingKey && Notification.permission === 'granted' && result.subscriptions > 0;
  webPushActive = enrolled;
  const items = [];
  if (result.lastTest) {
    const test = result.lastTest, time = new Date(test.at).toLocaleTimeString();
    items.push({label:pushTestLabel(test), hint:'最近测试 · ' + time + ' · 点按刷新', leave:true, run:pushSettings});
  }
  if (!supported) items.push({label:'在 iPhone 上，请从主屏幕图标打开通知设置'});
  else if (Notification.permission === 'denied') items.push({label:'请在系统通知设置中允许 DSH Mobile'});
  else if (!result.available || !key || !reg) items.push({label:!reg ? '页面正在准备推送，请稍后再打开' : '这台电脑尚未配置后台推送'});
  else if (local && (!matchingKey || result.lastTest?.state === 'expired')) {
    items.push({label:'重置本机失效的订阅', leave:true, run:async () => {
      await local.unsubscribe();
      await client.pushUnsubscribe(local.endpoint);
      webPushActive = false;
      await pushSettings();
    }});
  } else {
    const applicationServerKey = Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
    items.push({label:enrolled ? '重新登记本机订阅' : '开启这台设备的后台推送', leave:true, run:async () => {
      // In Safari subscribe must start in the tap handler. Fetch the key and registration before drawing the button.
      const subscription = local || await reg.pushManager.subscribe({userVisibleOnly:true, applicationServerKey});
      await registerPush(subscription, generation);
      if (generation === authGeneration) notice('本机已登记后台推送');
    }});
    if (enrolled) items.push({label:'发送测试通知到这台设备', hint:'10 秒后发送，可以先关闭窗口或锁屏', leave:true, run:async () => {
      const delivery = await client.call('push/test',{endpoint:local.endpoint,delaySeconds:10,session:current?.newChat ? undefined : current?.id});
      notice(delivery.scheduled ? '已安排，10 秒后发送。可回到通知设置查看回执' : delivery.sent ? '推送服务已接受' : '推送未送达，请查看回执');
    }});
  }
  openSheet(enrolled ? '后台推送已登记' : '后台推送未登记', items);
}

// ——— 主题：跟随系统 / 手动亮暗（对应 App 头部那颗太阳）
const THEMES = ['system', 'light', 'dark'];
const THEME_NAME = { system: '跟随系统', light: '浅色', dark: '深色' };
function applyTheme(value) {
  const mode = THEMES.includes(value) ? value : 'system';
  localStorage.setItem('replica-theme', mode);
  const dark = mode === 'dark'
    || (mode === 'system' && window.matchMedia?.('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.documentElement.dataset.themeMode = mode;
  document.querySelector('meta[name="theme-color"]').content = dark ? '#151619' : '#ffffff';
  for (const button of document.querySelectorAll('[data-theme-control]')) {
    if (button.id === 'theme') button.replaceChildren(lineIcon(dark ? 'moon' : 'sun'));
    else button.textContent = '主题 · ' + THEME_NAME[mode];
    button.title = '主题 · ' + THEME_NAME[mode];
    button.setAttribute('aria-label', '主题：' + THEME_NAME[mode]);
  }
}
for (const button of document.querySelectorAll('[data-theme-control]')) button.onclick = () => {
  const now = document.documentElement.dataset.themeMode || 'system';
  applyTheme(THEMES[(THEMES.indexOf(now) + 1) % THEMES.length]);
  notice('主题：' + THEME_NAME[localStorage.getItem('replica-theme')]);
};
applyTheme(localStorage.getItem('replica-theme') || 'system');
window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', () => {
  if ((document.documentElement.dataset.themeMode || 'system') === 'system') applyTheme('system');
});

// ——— 排序：最近更新 / 标题
$('sort').onclick = () => {
  openSheet('会话排序',Object.entries({updated:'最近更新',title:'标题',workspace:'工作区手动顺序'}).map(([key,label])=>({
    label,hint:key===state.sort?'当前':'',run:()=>{state.sort=key;paintLists();}
  })));
};

// ——— 工作区 / 已归档
for (const tab of document.querySelectorAll('.tab')) {
  tab.onclick = () => { state.tab = tab.dataset.tab; resetSearch(); paintLists(); };
}

// ——— 关注会话可折叠
$('focus-toggle').onclick = () => {
  const box = $('focus-list');
  box.hidden = !box.hidden;
  $('focus-toggle').setAttribute('aria-expanded', String(!box.hidden));
};

// ——— 模型条：显示当前模型与推理等级，点开可换
let modelRead = 0;
const modelSelection = () => (!current || current.newChat || !navigator.onLine) && state.explicit ? { ...state.explicit } : undefined;
function paintModel() {
  const model = state.model, levels = model?.reasoning?.efforts || [];
  $('model-name').textContent = model?.name || model?.model || '选择模型';
  const level = levels.find(e => e.id === state.effort);
  $('effort-name').textContent = level?.name || level?.id || '';
  $('effort-name').hidden = !level;
  $('model-chip').setAttribute('aria-label', '模型与思考等级，当前 ' + $('model-name').textContent + (level ? '，' + $('effort-name').textContent : ''));
}
function setModel(catalog, selected) {
  const provider = catalog.groups?.find(g => (g.id || g.provider) === selected?.provider);
  const model = provider?.models?.find(m => (m.id || m.model) === selected?.model);
  state.model = selected ? { ...model, ...selected } : null;
  state.effort = selected?.reasoningEffort || model?.reasoning?.defaultEffort || ''; paintModel();
}
async function readCatalog(chat) {
  if (!client.info || !navigator.onLine) throw new Error('连接电脑后可以更改模型和强度');
  const catalog = await client.models(chat && !chat.newChat ? chat.id : undefined);
  if ((!chat || chat.newChat) && state.explicit && chat === current) return { ...catalog, current: state.explicit };
  return catalog;
}
function cachedPickerCatalog(chat) {
  if (navigator.onLine && client.info && lastModelCatalog?.device === client.device &&
      lastModelCatalog?.chat === chat && !modelWrites.has(chat?.id)) return lastModelCatalog?.data;
}
async function readPickerCatalog(chat) {
  const pending = modelWrites.get(chat?.id);
  if (pending) await pending.catch(() => {});
  return readCatalog(chat);
}
async function chooseModel(chat, selection) {
  if (chat !== current) throw new DOMException('会话已切换','AbortError');
  const device = client.device, key = chat?.id;
  // Order writes per session and skip intermediate choices still waiting to be sent.
  const previous = modelWrites.get(key) || Promise.resolve();
  const write = previous.catch(() => {}).then(async () => {
    if (device !== client.device || modelWrites.get(key) !== write) return;
    const selected = chat && !chat.newChat ? await client.selectModel(chat.id, selection) : selection;
    if (chat !== current || device !== client.device || modelWrites.get(key) !== write) return;
    state.explicit = {provider:selected.provider,model:selected.model,...(selected.reasoningEffort ? {reasoningEffort:selected.reasoningEffort} : {})};
    return loadModels(true);
  });
  modelWrites.set(key, write);
  try { return await write; }
  finally { if (modelWrites.get(key) === write) modelWrites.delete(key); }
}
$('model-chip').onclick = modelPopup.open;
async function loadModels(propagate = false) {
  const chat = current, n = ++modelRead;
  if (!client.info || !navigator.onLine) return;
  try {
    const catalog = await readCatalog(chat);
    if (chat !== current) return;
    if (n !== modelRead) return catalog;
    const selected = catalog.current || catalog.default;
    setModel(catalog, selected);
    const saved = state.explicit;
    if (saved && (saved.model !== selected?.model || saved.provider !== selected?.provider ||
       (saved.reasoningEffort && saved.reasoningEffort !== selected?.reasoningEffort))) state.explicit = null;
    lastModelCatalog = {chat, device:client.device, data:catalog};
    modelPopup.refresh(chat, catalog);
    return catalog;
  } catch (error) {
    if (chat === current && error.status === 401) await failed(error);
    if (propagate) throw error;
  }
}
// ——— 底部统计：条数 / 步骤 / 用时（App 底部那行灰字）
let statsAbort;
async function syncStats() {
  const c=current, n=++statsRead;
  if (!c || !client.info || c.newChat || !available('session/stats')) return;
  statsAbort?.abort();statsAbort=new AbortController();
  try {const value=await client.call('session/stats',{session:c.id},{signal:statsAbort.signal});if(c===current && n===statsRead){nativeStats=value;paintStats();}} catch {}
}
function paintStats() {
  $('plan-status').hidden = !nativeStats?.plan?.active;
}
function statsSummary() {
  const s=nativeStats?.sessionStats,t=nativeStats?.tokenUsage,p=nativeStats?.contextPressure;
  const parts=[];
  if(s)parts.push(s.turns+' 轮',s.steps+' 步');
  if(t)parts.push(((t.uncachedInputTokens||0)+(t.outputTokens||0)+(t.cacheReadTokens||0)+(t.cacheWriteTokens||0)).toLocaleString()+' tokens');
  if(p?.contextWindow)parts.push('上下文 '+Math.round(100*(p.pressureTokens??p.projectedTokens??0)/p.contextWindow)+'%');
  if(nativeStats?.plan?.active)parts.push('计划模式');
  const todos=nativeStats?.todos;if(Array.isArray(todos)&&todos.length)parts.push('待办 '+todos.filter(x=>x.status==='completed').length+'/'+todos.length);
  return parts.join(' · ');
}
// ——— ＋ 面板：添加（图片 / 文件 / 引用）与指令，合成一个面板
$('plus').onclick = () => {
  openSheet('添加', [
    { group: '添加', leave: true, label: '发图片', hint: '相册或相机', run: () => $('image').click() },
    { group: '添加', icon: '@', label: '引用工作区文件', hint: '插入 @路径', run: () => browse('.') },
    ...(available('upload/begin')?[{ group: '添加', leave: true, label: '上传文件到工作区', run: () => uploadingFile ? notice('正在上传，请稍候') : $('file').click() }]:[]),
    ...(busy && nativeTools.supported('codex/side-transfer')?[{group:'发送方式',label:(nextMode || responseMode())==='queue'?'仅这条引导当前回复':'仅这条排到下一轮',run:()=>{
      nextMode=(nextMode || responseMode())==='queue'?'steer':'queue';notice(nextMode==='steer'?'下次发送会引导当前回复':'下次发送将进入队列');
    }}]:[]),
    ...(nativeTools.supported('codex/skills')?[{group:'添加',label:'选择技能',run:()=>{if(!current)select(pendingChat(state.workspace));return nativeTools.skills();}}]:[]),
    { group:'工具', label:'工作区与会话工具', run:toolsMenu },
    ...(client.engine==='codex'?[]:[{ group:'指令', icon:'/', label:'命令面板', run:()=>ops.commands() }]),
    { group:'指令', label:'模型与思考等级', leave:true, run:modelPopup.open },
  ]);
};

// ——— 功能自检：一条条问「这个路由在不在」，不靠版本号猜
const FEATURES = [
  ['图片读取', 'attachment/get', 'POST'],
  ['上传与 @ 引用', 'file/list', 'POST'],
  ['选择工作区目录', 'workspace/directories', 'POST'],
  ['新建工作区文件夹', 'workspace/create-directory', 'POST'],
  ['命令面板', 'command/run', 'POST'],
  ['审批卡', 'approval/list', 'GET'],
  ['提问和计划评审', 'question/list', 'GET'],
  ['运行中插话', 'session/queue', 'POST'],
  ['历史分页', 'session/messages', 'GET'],
  ['指定消息分支', 'session/fork', 'POST'],
  ['模型目录与切换', 'models', 'GET'],
  ['扩展宿主', 'ext/list', 'POST'],
];
async function selfCheck() {
  const version = await gatewayVersion();
  const [paired, visited] = await Promise.all([hosts(), visitedComputers(db)]);
  const shortIds = ids => ids.map(id => id.slice(0, 6)).join('、');
  const rows = [
    { label:'当前页面入口', hint:location.origin + ' · ' + (navigator.standalone || matchMedia('(display-mode: standalone)').matches ? '主屏幕' : '浏览器') },
    { label:'本图标已配对 ' + paired.length + ' 台', hint:shortIds(paired.map(hostOf)) || '暂无配对', run:hostSheet },
  ];
  const missing = visited.filter(id => !paired.some(device => hostOf(device) === id));
  if (missing.length) rows.push({label:'有会话缓存、缺少配对的电脑', hint:shortIds(missing)});
  const registration = await navigator.serviceWorker?.getRegistration('/m/');
  if (registration) {
    const worker = await pushWorkerVersion(registration);
    rows.push({ label:'后台通知版本', hint:worker || '当前后台版本未提供版本号' });
    if (registration.waiting) rows.push({ label:'加载已下载的手机更新', run:() => {
      navigator.serviceWorker.addEventListener('controllerchange', () => location.reload(), {once:true});
      registration.waiting?.postMessage({kind:'apply-shell-update'});
    } });
  }
  for (const [label, action, method] of FEATURES) {
    const ok = await hasRoute(action, method);
    rows.push({ icon: ok ? '✓' : '✗', label, hint: ok ? '已生效' : '要重启 DSH Desktop' });
  }
  const pageVersion = new URL(document.querySelector('script[type="module"][src]').src).searchParams.get('v');
  openSheet('功能自检 · 网关 ' + version + (pageVersion ? ' · 手机页面 ' + pageVersion : ''), rows);
}

// ——— 输入框跟着行数长高（手机上占位文字会折行，固定一行会被裁掉）
function fitText() {
  const box = $('text');
  if (!box.clientWidth) return;
  box.style.height = 'auto';
  box.style.height = box.scrollHeight + 'px';
}
$('text').addEventListener('input', () => { queueEditor.remember(); fitText(); controls(); });
composeViewport($('chat'), $('text'), fitText);
drawerSwipe($('thread'), $('drawer'), () => $('menu').click());
$('open-more').onclick = () => {
  if (current && !current.newChat && (!current.readOnly || (current.archived && nativeTools.supported('session/archive'))))
    sessionMenu(chats.find(chat => chat.id === current.id) || current);
  else openSheet('对话操作', [
    { label: '新建对话', leave: true, run: () => newChat() },
    { label: '选择工作区', run: pickWorkspace },
    ...(client.engine === 'codex' ? [] : [{ label: '工作区与会话工具', run: () => ops.menu() }]),
  ]);
};

paintModel();
paintStats();
