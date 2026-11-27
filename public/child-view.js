import { HistoryWindow } from './history.js';

export async function showChild(client,parent,child,title) {
  if (document.getElementById('child-view')) return;
  const dialog = document.createElement('dialog');
  dialog.id = 'child-view';
  dialog.setAttribute('aria-labelledby','child-title');
  dialog.innerHTML = '<header><h2 id="child-title"></h2><button class="quiet" type="button">关闭</button></header><p class="hint" role="status"></p><div id="child-log"><button class="quiet" hidden>更早的消息</button><div class="child-messages"></div><article class="child-draft"></article></div>';
  document.body.append(dialog);
  const state = dialog.querySelector('[role=status]'), log = dialog.querySelector('#child-log');
  const older = log.querySelector('button'), messages = log.querySelector('.child-messages'), draft = log.querySelector('.child-draft');
  const history = new HistoryWindow(), abort = new AbortController();
  const labels = {user:'用户',assistant:'子代理',thinking:'思考',tool:'工具'};
  dialog.querySelector('h2').textContent = title;
  dialog.querySelector('header button').onclick = () => dialog.close();
  dialog.addEventListener('close', () => { abort.abort(); dialog.remove(); },{once:true});
  const closed = () => dialog.close();
  window.addEventListener('pagehide',closed,{once:true,signal:abort.signal});
  function draw(rows) {
    for (const m of rows) {
      const el = document.createElement('article'), label = document.createElement('b');
      label.textContent = labels[m.role] || m.role || '事件';
      el.append(label, document.createTextNode(m.text || m.name || (m.role === 'image' ? '图片附件' : '')));
      messages.append(el);
    }
  }
  function redraw() { messages.replaceChildren(); draw(history.rows); older.hidden = !history.older; }
  older.onclick = async () => {
    const pos = history.older;
    if (!pos) return;
    older.disabled = true;
    try {
      const page = await client.messages(child,{...pos,parent,signal:abort.signal});
      const height = log.scrollHeight, top = log.scrollTop;
      history.addPage(page,pos.beforeSeq); redraw();
      log.scrollTop = top + log.scrollHeight - height;
    } catch (error) { if (!abort.signal.aborted) state.textContent = error.message; }
    finally { older.disabled = false; }
  };
  dialog.showModal();
  let delay = 500;
  while (!abort.signal.aborted) {
    state.textContent = '正在连接子代理';
    try {
      for await (const f of client.events(child,abort.signal,parent)) {
        if (abort.signal.aborted) return;
        const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 45;
        if (f.type === 'snapshot') {
          history.addPage(f); redraw(); draft.textContent = f.draft || '';
          state.textContent = f.busy ? '正在回复' : '已连接';
        } else if (f.type === 'message' && history.addLive(f)) {
          draw([f]); if (f.role === 'assistant') draft.textContent = '';
        } else if (f.type === 'delta') draft.append(document.createTextNode(f.text || ''));
        else if (f.type === 'draft') draft.textContent = f.text || '';
        else if (f.type === 'working') state.textContent = f.busy ? '正在回复' : '已连接';
        else if (f.type === 'error') throw new Error(f.text);
        if (atEnd) log.scrollTop = log.scrollHeight;
        delay = 500;
      }
    } catch (error) {
      if (abort.signal.aborted) return;
      state.textContent = error.message;
      if ([401,403,404,501].includes(error.status)) return;
    }
    if (!abort.signal.aborted) {
      state.textContent = '正在重新连接子代理';
      await new Promise(resolve => setTimeout(resolve,delay));
      delay = Math.min(delay*2,5000);
    }
  }
}
