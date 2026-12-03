import { AdminChatClient } from './admin-chat-client.js';
import { HistoryWindow } from './history.js';
import { markdownView } from './markdown-controls.js';
import { messageTools } from './message-tools.js';
import { composeViewport, messageScroll } from './mobile-ui.js?v=0.24.5';
import { codexTranscript } from './codex-transcript.js';
import { codexUserText } from './codex-message.js';
import { preparePhoto, photoTray, maxPhotos } from './chat-photos.js';
import { messageBubble, deepseekActivity } from './chat-content.js';
import { bindChatTheme, chatSidebar, setChatEngine, fitText, lineIcon, relTime } from './chat-layout.js';

const $ = id => document.getElementById(id);
const node = (tag, className, text) => {
  const el = document.createElement(tag); el.className = className;
  if (text) el.textContent = text;
  return el;
};
const projectName = path => path?.split(/[\\/]/).filter(Boolean).at(-1) || '';
let connection, selected, stream, pending, chats = [], ready = false, saving = false, busy = false;
let history = new HistoryWindow(), tab = 'work', draft = '', phase, turn, drawFrame = 0, toast;
const folded = new Set(), unsent = new Map();
const draftsWithPhotos = new Map();
let photos = [], photoBatch;
const screen = $('chat'), list = $('messages'), title = node('span',''), service = node('span','');
title.id = 'title'; $('title').replaceWith(title);
service.id = 'service';
const serviceChip = node('div','admin-service'); serviceChip.append(lineIcon('display'),service);
screen.querySelector('.context-bar').replaceChildren(serviceChip);
const device = node('strong',''), deviceLabel = node('div','admin-device');
deviceLabel.append(lineIcon('display'),device); $('drawer').querySelector('.device-row').replaceChildren(deviceLabel);
const engineLabel = node('span','admin-model');
$('model-chip').replaceWith(engineLabel);
for (const id of ['open-more','access-chip','ws-pick','sort']) $(id).hidden = true;
$('drawer').querySelector('.list-tools').hidden = true;
$('drawer').querySelector('.fleet-entry').href = '/admin';
$('back-to-admin').hidden = false;
$('plus').setAttribute('aria-label','添加图片');
$('plus').removeAttribute('aria-haspopup'); $('plus').title = '添加图片';
$('pair').hidden = true; screen.hidden = false;
$('text').maxLength = 24000;
const reconnect = $('chat-reconnect'), retry = reconnect.querySelector('button');
const timeline = messageScroll($('thread'),$('latest'));
const markdown = markdownView(screen,notice);
const activity = deepseekActivity(list,markdown);
const transcript = codexTranscript(list,{markdown,renderComment:renderBody,reading:timeline.hold});
const tools = messageTools({client:{get engine() { return connection?.engine; }},chat:()=>selected,failed,notice,readTurns:false});
const sidebar = chatSidebar(() => paintList());
bindChatTheme(notice);
composeViewport(screen,$('text'),fitText);

function notice(text) {
  clearTimeout(toast); $('notice').textContent = text; $('notice').hidden = !text;
  if (text) toast = setTimeout(() => { $('notice').hidden = true; },4000);
}
function status(text, live = false) {
  $('status').textContent = text; $('dot').classList.toggle('live',live);
}
function controls() {
  const writable = ready && selected && !selected.readOnly && !selected.archived;
  const hasInput = !!($('text').value.trim() || photos.length);
  $('plus').disabled = !writable || saving || !!photoBatch;
  $('new').disabled = !ready || saving;
  $('composer').hidden = !ready || !selected;
  $('send').disabled = !writable || saving || !!photoBatch || !hasInput;
  $('stop').hidden = !writable || !busy || hasInput;
  $('send').hidden = !$('stop').hidden;
  $('text').disabled = !writable || saving;
  $('text').placeholder = selected?.archived ? '已归档的会话' : selected?.readOnly ? '此会话为只读' : '发消息…';
}
function resetTranscript() {
  cancelAnimationFrame(drawFrame); drawFrame = 0; draft = ''; phase = turn = null;
  history = new HistoryWindow(); activity.stop(); activity.reset(); transcript.select(selected ? JSON.stringify([connection.device.host,selected.id]) : '');
  tools.clear(); markdown.clear(); list.replaceChildren(); $('draft-body').replaceChildren();
  $('draft').hidden = true; $('older').hidden = true; $('older').disabled = false;
  $('spoken-reply').textContent = ''; $('empty').hidden = false; timeline.reset();
}
function clearPage() {
  for (const group of new Set([photos,...draftsWithPhotos.values()])) for (const p of group) URL.revokeObjectURL(p.url);
  photos = []; draftsWithPhotos.clear(); photoBatch = null; $('image').value = ''; paintPhotos();
  ready = saving = busy = false; stream?.abort(); connection = selected = pending = null; chats = [];
  unsent.clear(); folded.clear(); tab = 'work'; sidebar.enable(false); resetTranscript();
  $('chats').replaceChildren(); $('find').value = $('text').value = '';
  $('drawer-search').hidden = true; $('find-toggle').setAttribute('aria-expanded','false');
  title.textContent = '选择会话'; title.removeAttribute('title'); $('empty').hidden = true; document.title = '网关会话'; service.textContent = device.textContent = '';
  $('chat-project').textContent = ''; $('chat-project').hidden = true;
  engineLabel.textContent = ''; reconnect.hidden = true; notice(''); controls();
}
function failed(error) {
  if (error.status === 401 || error.status === 403) { clearPage(); status('连接已结束'); }
  else if (ready && saving) { notice(error.message || '发送失败，可以再次发送'); return; }
  reconnect.querySelector('span').textContent = error.message || '连接中断，请重试。';
  reconnect.hidden = false;
}
function sessionRow(chat) {
  const active = selected?.id === chat.id;
  const row = node('div','chat-row'); row.classList.toggle('on',active); row.classList.toggle('running',!!chat.running);
  const button = node('button','chat-main'); button.type = 'button'; button.dataset.chat = chat.id;
  button.setAttribute('aria-current',String(active)); button.disabled = saving;
  button.title = chat.title || '新对话'; button.append(node('b','',button.title));
  button.onclick = () => { if (!active) select(chat); else sidebar.dismissOverlay(); };
  const when = node('span','chat-when',relTime(chat.updatedAt || chat.created));
  row.append(button,when); return row;
}
function paintList() {
  const query = $('find').value.trim().toLocaleLowerCase(), sections = new Map();
  for (const el of document.querySelectorAll('[data-tab]')) {
    const on = el.dataset.tab === tab; el.classList.toggle('on',on); el.setAttribute('aria-pressed',String(on));
  }
  for (const chat of chats) {
    if (!!chat.archived !== (tab === 'archived') || !String(chat.title || '新对话').toLocaleLowerCase().includes(query)) continue;
    const key = chat.pinned ? 'pinned' : chat.section?.id || chat.cwd || '';
    if (!sections.has(key)) sections.set(key,{name:chat.pinned ? '置顶会话' : chat.section?.name || projectName(chat.cwd) || '其他会话',rows:[]});
    sections.get(key).rows.push(chat);
  }
  const content = document.createDocumentFragment();
  for (const [key,{name,rows}] of [...sections].sort(([a],[b])=>Number(b==='pinned')-Number(a==='pinned'))) {
    const head = node('div','workspace-group'), button = node('button','group-toggle');
    const expanded = !!query || !folded.has(key);
    button.type = 'button'; button.dataset.group = key; button.setAttribute('aria-expanded',String(expanded));
    button.append(lineIcon(key === 'pinned' ? 'pin' : expanded ? 'folder-open' : 'folder'),node('span','',name));
    button.onclick = () => { if (expanded) folded.add(key); else folded.delete(key); paintList(); };
    head.append(button); content.append(head);
    if (expanded) for (const chat of rows) content.append(sessionRow(chat));
  }
  if (!sections.size) content.append(node('p','hint',query ? '没有匹配的会话' : tab === 'archived' ? '还没有已归档的会话' : '还没有会话'));
  const active = document.activeElement?.dataset, restore = active?.chat !== undefined ? ['chat',active.chat] : active?.group !== undefined ? ['group',active.group] : null;
  $('chats').replaceChildren(content);
  if (restore) $('chats').querySelector('[data-'+restore[0]+'="'+CSS.escape(restore[1])+'"]')?.focus({preventScroll:true});
}
function renderBody(body,message) { markdown.render(body,message.text,'assistant:'+message.seq); }
function addMessage(row) {
  const engine = connection.engine;
  if (engine === 'codex') {
    if (transcript.add(row)) return;
    if (row.role === 'user') row = {...row,text:codexUserText(row.text)};
  }
  if (row.role === 'tool') { activity.step(row); return; }
  if (row.role === 'thinking') { activity.thought(row); return; }
  if (row.role === 'user' || (row.role === 'image' && row.sender !== 'assistant')) activity.finish();
  const role = row.role === 'image' ? row.sender === 'assistant' ? 'assistant' : 'user' : row.role;
  if (!['user','assistant'].includes(role)) return;
  const group = node('div','message-group '+role+'-group');
  if (row.role === 'image' || row.images?.length) group.append(node('span','admin-media','图片附件 · 可在已配对的工作台查看'));
  if (row.role !== 'image' && (row.text || row.skills?.length)) {
    group.append(messageBubble(row,engine,renderBody)); tools.attach(group,row);
  }
  if (group.childElementCount) list.append(group);
}
function paintHistory() {
  activity.rebuild(() => {
    list.replaceChildren(); tools.clear(); transcript.resetRows();
    for (const row of history.rows) addMessage(row);
    if (connection.engine === 'codex' && history.older) transcript.earlier(loadOlder);
  },busy);
  $('older').hidden = !history.older; $('empty').hidden = !!(list.childElementCount || draft || busy);
}
function paintDraft() {
  if (drawFrame) return;
  drawFrame = requestAnimationFrame(() => {
    drawFrame = 0;
    const inline = connection?.engine === 'codex' && transcript.draft(draft,phase,turn);
    $('draft').hidden = !draft || inline;
    if (!inline) markdown.render($('draft-body'),draft,'draft');
    $('empty').hidden = !!(list.childElementCount || draft || busy); timeline.update();
  });
}
function paint(frame) {
  if (frame.type === 'snapshot' || frame.type === 'working') {
    if (frame.busy && !busy) activity.start();
    busy = !!frame.busy; turn = busy ? frame.activeTurnId || turn : null;
    if (!busy) { activity.stop(); draft = ''; }
  }
  if (frame.turnActivity || frame.type === 'working' || frame.type === 'snapshot') transcript.update(frame.turnActivity,turn);
  switch (frame.type) {
    case 'snapshot':
      history.addPage(frame); draft = frame.draft || ''; phase = frame.draftPhase; paintHistory(); break;
    case 'message': {
      if (frame.replaceStep && (connection.engine === 'codex' ? transcript.hasTool(frame) : activity.hasTool(frame))) {
        const saved = history.groups.get(frame.seq)?.find(row=>row?.callId === frame.callId);
        if (saved) saved.brief = frame.brief;
        addMessage(frame); break;
      }
      if (!history.addLive(frame)) break;
      if (frame.role === 'assistant') {
        markdown.move('draft','assistant:'+frame.seq); draft = ''; $('spoken-reply').textContent = frame.text || '';
      }
      addMessage(frame); activity.update(busy); break;
    }
    case 'thinking': if (connection.engine === 'codex') transcript.thinking(frame); else activity.thinking(frame.text); break;
    case 'delta': draft += frame.text; phase = frame.draftPhase; break;
    case 'draft': draft = frame.text || ''; phase = frame.draftPhase; break;
    case 'error': notice(frame.text); break;
  }
  status(busy ? (connection.engine === 'codex' ? 'Codex' : 'DSH')+' 正在回复' : '已连接',true);
  controls(); paintDraft();
}
async function follow(client, chat, signal) {
  let delay = 800;
  while (!signal.aborted) {
    try {
      const page = await client.messages(chat.id,{signal});
      if (signal.aborted) return;
      paint({...page,type:'snapshot'});
      for await (const frame of client.events(chat.id,signal)) {
        if (signal.aborted) return;
        paint(frame); delay = 800;
      }
    } catch (error) {
      if (signal.aborted) return;
      if ([401,403,404].includes(error.status)) { failed(error); return; }
      status('连接中断，正在重连'); client.needsProbe = true; delay = Math.min(delay * 2,5000);
    }
    if (!signal.aborted) await new Promise(resolve=>setTimeout(resolve,delay));
  }
}
function select(chat) {
  if (saving) return;
  photoBatch = null;
  if (selected) {
    if (photos.length) draftsWithPhotos.set(selected.id || '',photos);
    else draftsWithPhotos.delete(selected.id || '');
    if ($('text').value) unsent.set(selected.id || '',$('text').value);
    else unsent.delete(selected.id || '');
  }
  stream?.abort(); stream = new AbortController(); selected = chat; pending = null; busy = false;
  resetTranscript(); reconnect.hidden = true;
  title.textContent = chat.title || '新对话'; title.title = title.textContent;
  document.title = title.textContent+' · '+(connection.engine === 'codex' ? 'Codex' : 'DeepSeek Harness');
  $('chat-project').textContent = projectName(chat.cwd); $('chat-project').hidden = !chat.cwd;
  photos = draftsWithPhotos.get(chat.id || '') || []; paintPhotos();
  $('text').value = unsent.get(chat.id || '') || ''; sidebar.dismissOverlay(); paintList(); controls(); fitText();
  if (chat.id) { status('正在读取会话'); void follow(connection,chat,stream.signal); }
  else { status('已连接',true); $('text').focus(); }
}
async function refreshList(client) {
  const {chats:rows} = await client.call('sessions');
  if (client !== connection) return;
  chats = rows;
  const current = selected?.id && rows.find(chat=>chat.id === selected.id);
  if (current) {
    Object.assign(selected,current); title.textContent = title.title = selected.title || '新对话'; controls();
  }
  paintList();
}
async function start() {
  const target = new URLSearchParams(location.hash.slice(1));
  clearPage(); status('正在连接');
  let client;
  try {
    client = new AdminChatClient(target.get('registration'),target.get('computer')); connection = client;
    await client.open(); if (connection !== client) return;
    setChatEngine(client.engine);
    service.textContent = device.textContent = target.get('label')?.slice(0,120) || (client.engine === 'codex' ? 'Codex' : 'DeepSeek Harness');
    engineLabel.textContent = client.engine === 'codex' ? 'Codex' : 'DeepSeek Harness';
    await refreshList(client); if (connection !== client) return;
    ready = true; sidebar.enable(true);
    select(chats.find(chat=>!chat.archived) || {title:'新对话'});
  } catch (error) { if (!client || connection === client) { status('无法连接'); failed(error); } }
}
async function loadOlder() {
  const chat = selected, position = history.older; if (!chat || !position || $('older').disabled) return;
  $('older').disabled = true;
  try {
    const page = await connection.messages(chat.id,{...position,signal:stream.signal});
    if (chat !== selected) return;
    const el = $('thread'), before = el.scrollHeight, top = el.scrollTop;
    timeline.hold(); history.addPage(page,position.beforeSeq); transcript.update(page.turnActivity,turn);
    paintHistory(); el.scrollTop = top + el.scrollHeight - before;
  } catch (error) { if (chat === selected) failed(error); }
  finally { if (chat === selected) $('older').disabled = false; }
}
$('older').onclick = loadOlder;
retry.onclick = start;
$('new').onclick = () => { tab = 'work'; select({title:'新对话'}); };
for (const el of document.querySelectorAll('[data-tab]')) el.onclick = () => { tab = el.dataset.tab; paintList(); };
$('find-toggle').onclick = () => {
  const field = $('drawer-search'); field.hidden = !field.hidden;
  $('find-toggle').setAttribute('aria-expanded',String(!field.hidden));
  if (field.hidden) { $('find').value = ''; paintList(); } else $('find').focus();
};
$('find').oninput = paintList;
function paintPhotos() {
  photoTray($('pending'),photos,index=>{
    if (saving) return;
    URL.revokeObjectURL(photos[index].url); photos.splice(index,1); paintPhotos(); controls();
  });
}
$('plus').onclick = () => $('image').click();
$('image').onchange = async () => {
  const files = Array.from($('image').files), batch = files.slice(0,maxPhotos-photos.length);
  $('image').value = '';
  if (!ready || !selected || saving || photoBatch || !files.length) return;
  if (!batch.length) { notice('一次最多十张图'); return; }
  photoBatch = batch; controls();
  let unreadable = 0;
  for (const file of batch) {
    if (batch !== photoBatch) return;
    try {
      const photo = await preparePhoto(file,photos.length);
      if (batch !== photoBatch) { URL.revokeObjectURL(photo.url); return; }
      photos.push(photo); paintPhotos();
    } catch { unreadable++; }
  }
  if (batch !== photoBatch) return;
  photoBatch = null; controls();
  if (unreadable) notice(unreadable+' 张图片无法读取');
  else if (batch.length < files.length) notice('每条消息最多十张图');
};
$('text').oninput = () => { controls(); fitText(); };
$('text').onkeydown = event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && !matchMedia('(pointer:coarse)').matches) {
    event.preventDefault(); $('composer').requestSubmit();
  }
};
$('composer').onsubmit = async event => {
  event.preventDefault(); if ($('send').disabled) return;
  const chat = selected, client = connection, text = $('text').value;
  const images = photos.map(({mediaType,data})=>({mediaType,data})), photoKey = photos.map(p=>p.hash).join('.');
  if (pending?.text !== text || pending.photoKey !== photoKey) pending = {id:crypto.randomUUID(),text,photoKey};
  const item = pending; saving = true; controls();
  try {
    if (!chat.id) {
      chat.requestId ||= crypto.randomUUID();
      const created = await client.newSession(undefined,chat.requestId);
      if (chat !== selected) return;
      chat.id = created.id; unsent.delete(''); draftsWithPhotos.delete('');
    }
    await client.send(chat.id,text,item.id,images);
    if (chat !== selected) return;
    pending = null; reconnect.hidden = true; $('text').value = ''; unsent.delete(chat.id);
    for (const p of photos) URL.revokeObjectURL(p.url);
    photos = []; draftsWithPhotos.delete(chat.id); paintPhotos(); fitText();
    if (!chats.some(row=>row.id === chat.id)) {
      chat.title = Array.from(text.trim()).slice(0,28).join('') || '图片消息'; chats.unshift(chat); title.textContent = chat.title;
      stream?.abort(); stream = new AbortController(); void follow(client,chat,stream.signal);
    }
    void refreshList(client).catch(error=>{ if (client === connection) failed(error); });
  } catch (error) { if (chat === selected) failed(error); }
  finally { if (client === connection) { saving = false; controls(); paintList(); } }
};
$('stop').onclick = async () => {
  const chat = selected; if (!chat?.id || $('stop').hidden) return;
  try { await connection.stop(chat.id); }
  catch (error) { if (chat === selected) failed(error); }
};
if (typeof BroadcastChannel === 'function') new BroadcastChannel('dsh-admin-session').onmessage = event => {
  if (event.data === 'logout') { clearPage(); location.replace('/admin'); }
};
async function checkAccess() {
  const client = connection;
  if (!ready || !client || document.hidden) return;
  try { await refreshList(client); } catch (error) { if (connection === client) failed(error); }
}
document.addEventListener('visibilitychange',checkAccess);
setInterval(checkAccess,30000);
addEventListener('pagehide',clearPage);
addEventListener('hashchange',start);
addEventListener('pageshow',event=>{ if (event.persisted) void start(); });
void start();
