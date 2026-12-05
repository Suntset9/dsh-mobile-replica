// A native queue edit is a withdrawal followed by a fresh, explicit send.
// Persist the withdrawal ID before asking Codex to remove anything.
export function queueComposer({store, changeDraft, field, tray, read, replace, redraw, sender, otherInput, onTaken, confirmRevert, onError}) {
  let slot;
  function save(s) {
    const h = s.head;
    return changeDraft(s.key,{expected:h?.id || null,next:h}).then(live => {
      if (s.head === h && live?.id !== h?.id) { s.head = live; show(s); }
    });
  }
  // Older shells stacked the input that preceded an edit. Drop that stack
  // once the replacement is ready, and release any withdrawn attachments.
  function releases(head) {
    const items = [];
    for (let h = head; h; h = h.previous) if (h.id) items.push({id:h.id,row:h.row});
    return items;
  }
  function button(label, action) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'quiet small'; b.textContent = label; b.onclick = action;
    return b;
  }
  function paint() {
    const head = slot?.head;
    tray.replaceChildren();
    tray.hidden = !head?.id;
    if (head?.phase === 'taking') {
      const state = document.createElement('span');
      state.textContent = slot.pending ? '正在取回排队消息…' : '等待取回排队消息';
      tray.append(state);
      if (!slot.pending) tray.append(button('重试',() => void retrieve(slot)));
    } else if (head?.id) {
      if (head.history) {
        const s = slot, label = document.createElement('span');
        label.textContent = head.history.kind === 'revert' ? '发送时回退本轮及之后的记录' : '编辑历史消息 · 发送后创建分支';
        tray.append(label);
        if (head.history.expectedLastTurnId && head.history.kind !== 'revert')
          tray.append(button('回退当前会话…', () => confirmRevert(async () => {
            if (slot !== s || s.head !== head) throw new Error('当前草稿已变化');
            head.history.kind = 'revert'; await save(s); paint();
          })));
      }
      for (const a of head.attachments.filter(a => !head.omit.includes(a.index))) {
        const chip = document.createElement('span'); chip.className = 'queue-attachment';
        if (a.preview) {
          const img = document.createElement('img'); img.alt = a.name; img.src = a.preview; chip.append(img);
        } else chip.textContent = a.name;
        const remove = button('×',() => {
          if (slot?.head !== head || slot.pending) return;
          head.omit.push(a.index); remember(); paint();
        });
        remove.setAttribute('aria-label','移除'+a.name); chip.append(remove); tray.append(chip);
      }
    }
    tray.hidden = !tray.childElementCount;
    redraw();
  }
  function show(s) {
    if (slot !== s) return;
    replace(s.head?.phase === 'taking' ? s.head.previous : s.head);
    paint();
  }
  async function retrieve(s) {
    if (!s || s.pending || s.head?.phase !== 'taking') return;
    const h = s.head;
    if (slot === s) s.sender = sender();
    s.pending = true; if (slot === s) paint();
    try {
      const result = await s.sender.queue(s.chat,h.row,{kind:'take',revision:h.revision,draftId:h.id});
      const ready = {id:h.id,row:h.row,phase:'ready',text:result.text,attachments:result.attachments,omit:[],photos:[]};
      s.head = await changeDraft(s.key,{expected:h.id,next:ready,release:releases(h.previous)});
      void clean(s);
      show(s); onTaken(s.owner,s.chat,h.row);
      if (slot === s && document.activeElement === field) field.setSelectionRange(field.value.length,field.value.length);
      if (slot === s && result.notice) onError(new Error(result.notice));
    } catch (error) {
      if (error.status === 409 || error.status === 404 || error.status === 400) {
        s.head = await changeDraft(s.key,{expected:h.id,next:h.previous}); show(s);
      }
      if (slot === s) onError(error);
    } finally {
      s.pending = false;
      if (slot === s) paint();
    }
  }
  async function clean(s) {
    if (s.cleaning || !navigator.onLine) return;
    s.cleaning = true;
    try {
      for (;;) {
        const [draft] = await store('get',null,s.key+'/cleanup') || [];
        if (!draft) return;
        await s.sender.queue(s.chat,draft.row,{kind:'discardDraft',draftId:draft.id});
        await changeDraft(s.key,{acknowledged:draft.id});
      }
    } catch { /* Keep the ID for the next connection. The unsent edit is already closed. */ }
    finally { s.cleaning = false; }
  }
  const emptyEdit = h => h?.id && h.phase === 'ready' && !h.text && !h.photos?.length &&
    !h.attachments.some(a => !h.omit.includes(a.index)) && !otherInput();
  async function discard(s) {
    const h = s.head;
    s.pending = true;
    paint();
    try {
      s.head = await changeDraft(s.key,{expected:h.id,release:releases(h)});
      show(s); void clean(s);
    } catch (error) { if (slot === s) onError(error); }
    finally { s.pending = false; if (slot === s) paint(); }
  }
  function remember(composing = false) {
    const s = slot;
    if (!s?.head || s.loading || s.pending || s.head.phase === 'taking') return;
    if (composing) return;
    Object.assign(s.head,read());
    if (emptyEdit(s.head)) { void discard(s); return; }
    void save(s).catch(onError);
  }
  const sessions = new Map();
  return {
    async select(owner, chat) {
      slot = null;
      if (!owner || !chat) { paint(); return; }
      const key = 'queue-composer:'+JSON.stringify([owner,chat]);
      let s = sessions.get(key);
      if (!s) {
        s = {key,owner,chat,sender:sender(),head:null,loading:true,pending:false};
        sessions.set(key,s);
        s.loaded = store('get',null,key).then(async head => {
          if (head?.phase === 'ready' && head.previous) {
            const {previous,...current} = head;
            head = await changeDraft(key,{expected:current.id,next:current,release:releases(previous)});
          }
          s.head = head;
        }).finally(() => { s.loading=false; });
      } else if (!s.pending) s.sender = sender();
      slot = s; paint();
      try { await s.loaded; }
      catch (error) { sessions.delete(key); if (slot === s) onError(error); return; }
      if (slot !== s) return;
      if (s.head) show(s);
      else paint();
      if (s.head?.phase === 'taking') void retrieve(s);
      else if (!s.pending && emptyEdit(s.head)) void discard(s);
      void clean(s);
    },
    detach() {
      if (slot && !slot.pending && slot.head?.phase !== 'taking') sessions.delete(slot.key);
      slot = null; tray.replaceChildren(); tray.hidden = true;
    },
    reconnect() {
      if (!slot || slot.pending) return;
      slot.sender = sender();
      if (slot.head?.phase === 'taking') void retrieve(slot);
      void clean(slot);
    },
    get managesDraft() { return !!slot?.head; },
    async take(item) {
      const s = slot;
      if (!s || s.loading || s.pending || s.head?.phase === 'taking') return;
      field.focus({preventScroll:true});
      const contents = read();
      const previous = s.head || (contents.text || contents.photos.length ? contents : null);
      const h = {id:crypto.randomUUID(),row:item.id,revision:item.revision,phase:'taking',previous};
      s.head = h;
      paint();
      try {
        s.head = await changeDraft(s.key,{expected:previous?.id || null,next:h});
        if (s.head?.id !== h.id) { show(s); return; }
      }
      catch (error) { s.head = previous; if (slot === s) { paint(); onError(error); } return; }
      await retrieve(s);
    },
    async adopt(owner,chat,draft) {
      if(slot?.owner!==owner || slot.chat!==chat) await this.select(owner,chat);
      const s=slot;
      if(!s || s.owner!==owner || s.chat!==chat) return;
      await s.loaded;
      if(slot!==s || s.pending || s.head?.phase==='taking') throw new Error('请先完成当前草稿的取回');
      const next={id:draft.id,row:draft.row,phase:'ready',text:draft.text,attachments:draft.attachments,photos:[],omit:[],...(draft.history?{history:draft.history}:{})};
      s.pending=true; paint();
      try {
        s.head=await changeDraft(s.key,{expected:s.head?.id || null,next,release:releases(s.head)});
        show(s); void clean(s);
      } finally { s.pending=false; if(slot===s)paint(); }
    },
    remember,
    get locked() { return !!(slot?.loading || slot?.pending || slot?.head?.phase === 'taking'); },
    get attached() { const h = slot?.head; return !!h?.attachments?.some(a => !h.omit.includes(a.index)); },
    checkout() {
      const s = slot, h = s?.head;
      if (!h || this.locked) return;
      return {key:s.key,history:h.history,ref:h.id ? {id:h.id,omit:[...h.omit]} : null,finish() {
        if (s.head !== h) return;
        s.head = null; show(s);
      }};
    },
  };
}
