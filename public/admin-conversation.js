import { AdminChatClient } from './admin-chat-client.js';
import { HistoryWindow } from './history.js';
import { markdownView } from './markdown-controls.js';

const $ = id => document.getElementById(id);
const notice = text => { $('notice').textContent = text; };
const markdown = markdownView($('messages'), notice);
let connection, chats = [], selected, stream, pending, saving = false, busy = false, ready = false;
let history = new HistoryWindow();
function controls() {
  $('new').disabled = !ready || saving;
  $('composer').hidden = !ready || !selected;
  $('send').disabled = !ready || saving || !selected || selected.readOnly || !($('text').value.trim());
  $('stop').hidden = !ready || !busy || selected?.readOnly;
  $('text').disabled = saving || !!selected?.readOnly;
}
function clearPage() {
  ready = false; stream?.abort(); connection = null; selected = pending = null; chats = [];
  history = new HistoryWindow(); markdown.clear(); busy = false; saving = false;
  for (const id of ['threads','messages','draft']) $(id).replaceChildren();
  $('title').textContent = '选择会话'; $('search').value = $('text').value = ''; $('older').hidden = true;
  document.body.classList.remove('list-open'); controls();
}
function failed(error) {
  if (error.status === 401 || error.status === 403) clearPage();
  $('retry').hidden = false; notice(error.message || '连接中断，请重试。');
}
function paintList() {
  const rows = chats.filter(c => c.title?.toLowerCase().includes($('search').value.trim().toLowerCase()));
  const list = document.createDocumentFragment();
  for (const chat of rows) {
    const button = document.createElement('button'); button.textContent = chat.title || '新对话';
    button.setAttribute('aria-current', String(selected?.id === chat.id));
    button.onclick = () => select(chat); list.append(button);
  }
  $('threads').replaceChildren(list);
  if (!rows.length) $('threads').textContent = $('search').value ? '没有匹配的会话' : '还没有会话';
}
function paintHistory() {
  const content = document.createDocumentFragment();
  for (const row of history.rows) {
    if (!['assistant','user'].includes(row.role) || !row.text) continue;
    const article = document.createElement('article'); article.className = row.role;
    if (row.role === 'assistant') markdown.render(article, row.text, row.seq + '/' + (row.part || 0));
    else article.textContent = row.text;
    content.append(article);
  }
  $('messages').replaceChildren(content); $('older').hidden = !history.older;
}
async function follow(client, chat, signal) {
  let initial = true;
  while (!signal.aborted) {
    try {
      const page = await client.messages(chat.id, {signal});
      if (signal.aborted) return;
      history.addPage(page); paintHistory(); notice('已连接');
      if (initial) { $('scroll').scrollTop = $('scroll').scrollHeight; initial = false; }
      for await (const frame of client.events(chat.id, signal)) {
        if (signal.aborted) return;
        const list = $('scroll'), atEnd = list.scrollHeight - list.clientHeight - list.scrollTop < 80;
        if (frame.type === 'snapshot') {
          history.addPage(frame); paintHistory(); busy = !!frame.busy; $('draft').textContent = frame.draft || '';
        } else if (frame.type === 'message' && history.addLive(frame)) {
          paintHistory(); if (frame.role === 'assistant') $('draft').textContent = '';
        } else if (frame.type === 'delta') $('draft').textContent += frame.text;
        else if (frame.type === 'draft') $('draft').textContent = frame.text;
        else if (frame.type === 'working') { busy = !!frame.busy; if (!busy) $('draft').textContent = ''; }
        if (frame.type === 'error') notice(frame.text);
        else notice(busy ? '正在回复…' : '已连接');
        controls(); if (atEnd) list.scrollTop = list.scrollHeight;
      }
    } catch (error) {
      if (signal.aborted) return;
      if (error.status === 401 || error.status === 403) { failed(error); return; }
      notice('连接中断，正在重连…'); client.needsProbe = true;
    }
    if (!signal.aborted) await new Promise(resolve => setTimeout(resolve, 800));
  }
}
function select(chat) {
  if (saving) return;
  stream?.abort(); stream = new AbortController(); selected = chat; pending = null; busy = false;
  history = new HistoryWindow(); markdown.clear(); $('messages').replaceChildren(); $('draft').textContent = $('text').value = '';
  $('title').textContent = chat.title || '新对话'; $('older').hidden = true;
  document.body.classList.remove('list-open'); paintList(); controls();
  if (chat.id) void follow(connection, chat, stream.signal); else $('text').focus();
}
async function refreshList(client) {
  const {chats:rows} = await client.call('sessions');
  if (connection === client) { chats = rows; paintList(); }
}
async function start() {
  const target = new URLSearchParams(location.hash.slice(1));
  clearPage(); $('retry').hidden = true; notice('正在核对后台登录和本机授权…');
  $('service').textContent = target.get('label')?.slice(0,120) || '网关';
  let client;
  try {
    client = new AdminChatClient(target.get('registration'), target.get('computer')); connection = client;
    await client.open(); if (client !== connection) return;
    await refreshList(client); if (client !== connection) return;
    ready = true; controls(); notice('已连接');
    if (matchMedia('(max-width:680px)').matches && chats.length) document.body.classList.add('list-open');
    else if (chats.length) select(chats[0]); else select({title:'新对话'});
  } catch (error) { if (!client || connection === client) failed(error); }
}
$('new').onclick = () => select({title:'新对话'});
$('search').oninput = paintList;
$('toggle').onclick = () => { if (ready) document.body.classList.add('list-open'); };
$('retry').onclick = start; $('text').oninput = controls;
$('older').onclick = async () => {
  const chat = selected, position = history.older; if (!chat || !position) return;
  $('older').disabled = true;
  try {
    const result = await connection.messages(chat.id, position);
    if (selected === chat) {
      const list = $('scroll'), before = list.scrollHeight;
      history.addPage(result, position.beforeSeq); paintHistory(); list.scrollTop += list.scrollHeight - before;
    }
  } catch (error) { if (selected === chat) failed(error); }
  finally { $('older').disabled = false; }
};
$('composer').onsubmit = async event => {
  event.preventDefault(); if ($('send').disabled) return;
  const chat = selected, client = connection, text = $('text').value;
  if (pending?.text !== text) pending = {id:crypto.randomUUID(), text};
  chat.requestId ||= crypto.randomUUID();
  const item = pending; saving = true; controls();
  try {
    if (!chat.id) {
      const created = await client.newSession(undefined, chat.requestId);
      if (chat !== selected) return;
      chat.id = created.id;
    }
    await client.send(chat.id, text, item.id);
    if (chat !== selected) return;
    pending = null; $('text').value = ''; notice('已发送');
    if (!chats.some(c => c.id === chat.id)) {
      chat.title = Array.from(text.trim()).slice(0,28).join(''); chats.unshift(chat); paintList(); $('title').textContent = chat.title;
      stream?.abort(); stream = new AbortController(); void follow(client, chat, stream.signal);
    }
    void refreshList(client).catch(error => { if (client === connection) failed(error); });
  } catch (error) { if (chat === selected) failed(error); }
  finally { if (client === connection) { saving = false; controls(); } }
};
$('text').onkeydown = event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && !matchMedia('(pointer:coarse)').matches) {
    event.preventDefault(); $('composer').requestSubmit();
  }
};
$('stop').onclick = async () => {
  const chat = selected;
  try { await connection.stop(chat.id); }
  catch (error) { if (chat === selected) failed(error); }
};
if (typeof BroadcastChannel === 'function') new BroadcastChannel('dsh-admin-session').onmessage = event => {
  if (event.data === 'logout') { clearPage(); location.replace('/admin'); }
};
async function checkAccess() {
  const client = connection;
  if (!ready || !client || document.hidden) return;
  try { await refreshList(client); }
  catch (error) { if (client === connection) failed(error); }
}
document.addEventListener('visibilitychange', checkAccess);
setInterval(checkAccess, 30000);
addEventListener('pagehide', clearPage);
addEventListener('hashchange', start);
addEventListener('pageshow', event => { if (event.persisted) void start(); });
void start();
