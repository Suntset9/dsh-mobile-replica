// A native queue edit is a withdrawal followed by a fresh, explicit send.
// Persist the withdrawal ID before asking Codex to remove anything.
export function queueComposer({store, field, tray, read, replace, redraw, sender, onTaken, confirmRevert, onError}) {
  let slot;
  function save(s) {
    return s.head ? store('put',s.head,s.key) : store('delete',null,s.key);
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
          head.omit.push(a.index); void save(slot).catch(onError); paint();
        });
        remove.setAttribute('aria-label','移除'+a.name); chip.append(remove); tray.append(chip);
      }
      tray.append(button('放弃编辑',() => void discard()));
    }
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
      const ready = {...h,phase:'ready',text:result.text,attachments:result.attachments,omit:[],photos:[]};
      await store('put',ready,s.key);
      s.head = ready;
      show(s); onTaken(s.owner,s.chat,h.row);
      if (slot === s && document.activeElement === field) field.setSelectionRange(field.value.length,field.value.length);
      if (slot === s && result.notice) onError(new Error(result.notice));
    } catch (error) {
      if (error.status === 409 || error.status === 404 || error.status === 400) {
        s.head = h.previous;
        await save(s); show(s);
      }
      if (slot === s) onError(error);
    } finally {
      s.pending = false;
      if (slot === s) paint();
    }
  }
  async function discard() {
    const s = slot, h = s?.head;
    if (!h?.id || h.phase !== 'ready' || s.pending) return;
    s.pending = true;
    try {
      if (!h.history) await s.sender.queue(s.chat,h.row,{kind:'discardDraft',draftId:h.id});
      s.head = h.previous;
      await save(s); show(s);
    } catch (error) { if (slot === s) onError(error); }
    finally { s.pending = false; if (slot === s) paint(); }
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
        s.loaded = store('get',null,key).then(head => { s.head = head; }).finally(() => { s.loading=false; });
      } else if (!s.pending) s.sender = sender();
      slot = s; paint();
      try { await s.loaded; }
      catch (error) { sessions.delete(key); if (slot === s) onError(error); return; }
      if (slot !== s) return;
      if (s.head) show(s);
      else paint();
      if (s.head?.phase === 'taking') void retrieve(s);
    },
    detach() {
      if (slot && !slot.pending && slot.head?.phase !== 'taking') sessions.delete(slot.key);
      slot = null; tray.replaceChildren(); tray.hidden = true;
    },
    reconnect() {
      if (!slot || slot.pending) return;
      slot.sender = sender();
      if (slot.head?.phase === 'taking') void retrieve(slot);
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
      try { await save(s); }
      catch (error) { s.head = previous; if (slot === s) { paint(); onError(error); } return; }
      await retrieve(s);
    },
    async adopt(owner,chat,draft) {
      if(slot?.owner!==owner || slot.chat!==chat) await this.select(owner,chat);
      const s=slot;
      if(!s || s.owner!==owner || s.chat!==chat) return;
      await s.loaded;
      if(slot!==s || s.pending || s.head?.phase==='taking') throw new Error('请先完成当前草稿的取回');
      const contents=read();
      const previous=s.head || (contents.text || contents.photos.length ? contents : null);
      s.head={id:draft.id,row:draft.row,phase:'ready',text:draft.text,attachments:draft.attachments,photos:[],omit:[],previous,...(draft.history?{history:draft.history}:{})};
      await save(s);show(s);
    },
    remember() {
      const s = slot;
      if (!s?.head || s.loading || s.pending || s.head.phase === 'taking') return;
      Object.assign(s.head,read());
      void save(s).catch(onError);
    },
    get locked() { return !!(slot?.loading || slot?.pending || slot?.head?.phase === 'taking'); },
    get attached() { const h = slot?.head; return !!h?.attachments?.some(a => !h.omit.includes(a.index)); },
    checkout() {
      const s = slot, h = s?.head;
      if (!h || this.locked) return;
      return {key:s.key,previous:h.previous || null,history:h.history,ref:h.id ? {id:h.id,omit:[...h.omit]} : null,finish() {
        if (s.head !== h) return;
        s.head = h.previous || null; show(s);
      }};
    },
  };
}
