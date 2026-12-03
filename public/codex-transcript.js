// Codex publishes user-facing summaries, commentary and tool items in native turn order.
const commandLabels = {
  command: ['正在运行', '已运行'], read: ['正在读取', '已读取'],
  listFiles: ['正在列出', '已列出'], search: ['正在搜索', '已搜索'],
};

function element(tag, className) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  return node;
}

function duration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  const seconds = Math.floor(ms / 1000);
  const units = [];
  if (seconds >= 3600) units.push(Math.floor(seconds / 3600) + ' 小时');
  if (seconds >= 60 && Math.floor(seconds / 60) % 60) units.push(Math.floor(seconds / 60) % 60 + ' 分');
  if (seconds % 60 || !units.length) units.push(seconds % 60 + ' 秒');
  return units.join(' ');
}

function glyph(name) {
  const shapes = {
    thought:'M7 11a5 5 0 1 1 9 3l-2 2H10l-2-2a5 5 0 0 1-1-3Zm3 8h4',
    command:'m5 7 4 4-4 4m7 1h6', folder:'M3 7V5h6l2 2h10v12H3Z',
    search:'M16 15l5 5m-4-10a6 6 0 1 1-12 0 6 6 0 0 1 12 0Z',
    file:'M6 3h8l4 4v14H6Zm7 1v4h4M9 12h6m-6 4h5',
    tool:'M6 6h12M6 12h8M6 18h10',
  };
  const ns = 'http://www.w3.org/2000/svg', svg = document.createElementNS(ns,'svg');
  svg.setAttribute('viewBox','0 0 24 24'); svg.setAttribute('aria-hidden','true');
  const path = document.createElementNS(ns,'path'); path.setAttribute('d',shapes[name]);
  svg.append(path); return svg;
}

export function codexTranscript(list, {markdown, renderComment, inspectCommand, showChildren, reading}) {
  const turns = new Map(), choices = new Map(), rows = new Map();
  let groups = [], section, latest, active, answering, anchor = '', scope = '', liveThought, liveComment;
  const choiceKey = (type, id) => JSON.stringify([scope,type,id]);
  function remember(key, open) {
    choices.delete(key); choices.set(key, open);
    if (choices.size > 512) choices.delete(choices.keys().next().value);
  }
  function bindDetail(box, summary, key) {
    box.open = choices.get(key) === true;
    summary.addEventListener('click', () => {
      if (box.dataset.plain === 'true') return;
      reading(); remember(key,!box.open);
      // Keep the command the reader opened visible when the final answer arrives.
      const parent = box.closest('.codex-work');
      if (!box.open && parent?.dataset.mode === 'live') remember(parent.dataset.preference,true);
    });
  }
  function paintGroup(group) {
    const info = turns.get(group.turn) || {};
    const stopped = info.status === 'interrupted', failed = info.status === 'failed';
    const working = active === group.turn && answering !== group.turn && !group.answer && !stopped && !failed && info.status !== 'completed';
    const elapsed = duration(info.durationMs ?? (info.completedAt != null && info.startedAt != null ? info.completedAt - info.startedAt : undefined));
    const open = choices.get(group.box.dataset.preference) ?? (working || stopped || failed || !group.answer);
    group.box.dataset.mode = working ? 'live' : 'finished';
    group.box.open = open;
    group.title.textContent = stopped ? '你已停止' + (elapsed ? '，已用时 ' + elapsed : '') :
      failed ? '未完成' + (elapsed ? ' · 用时 ' + elapsed : '') :
      working ? '处理中' : elapsed ? '用时 ' + elapsed : info.status === 'completed' || group.answer ? '已完成' : '活动';
  }
  function boundary(message) {
    section = null; liveThought = null; liveComment?.remove(); liveComment = null;
    anchor = message.itemId || String(message.seq ?? '');
    latest = message.turnId || 'user-' + anchor;
  }
  function groupFor(turnId) {
    const turn = turnId || active || latest || 'live';
    if (section?.turn === turn) return section;
    latest = turn;
    const box = element('details','codex-work'), title = element('summary','codex-work-summary'), body = element('div','codex-work-body');
    box.dataset.turn = turn;
    // Native turn identity stays stable when loading the preceding history page.
    const key = choiceKey('work', [turn, groups.some(g=>g.turn===turn) ? anchor : '']);
    box.dataset.preference = key;
    title.addEventListener('click', () => {reading();remember(key,!box.open);});
    box.append(title,body); list.append(box);
    section = {turn,box,body,title,answer:false}; groups.push(section); paintGroup(section);
    return section;
  }
  function keyOf(message) {
    return message.callId || JSON.stringify([message.turnId || active || latest, message.itemId || message.seq]);
  }
  function identify(node, message) {
    if (Number.isSafeInteger(message.seq)) node.dataset.seq=message.seq;
    if (message.itemId) node.dataset.codexItem=message.itemId;
  }
  // Only adjacent finished calls of the same kind form a group. A live command,
  // an error, a thought or a progress message keeps its own position.
  function groupTools(box, kind, label) {
    if (!box.parentElement?.classList.contains('codex-work-body')) return;
    box.dataset.toolKind = kind;
    const siblings = [box.previousElementSibling,box.nextElementSibling];
    const matching = siblings.filter(el => el?.dataset.toolKind === kind);
    if (!matching.length) return;
    let batch = matching.find(el => el.classList.contains('codex-batch'));
    if (!batch) {
      batch=element('details','codex-batch');
      const head=element('summary'), body=element('div','codex-batch-body');
      batch.append(head,body);batch.dataset.toolKind=kind;
      (matching.includes(siblings[0]) ? siblings[0] : box).before(batch);
      head.addEventListener('click',()=>{
        reading();
        for (const member of body.children) remember(choiceKey('batch',member.dataset.member),!batch.open);
        if(!batch.open && batch.closest('.codex-work').dataset.mode==='live')
          remember(batch.closest('.codex-work').dataset.preference,true);
      });
    }
    const body=batch.lastElementChild, after=matching.includes(siblings[1]) && siblings[1]===batch;
    const members=[...(matching.includes(siblings[0])?[siblings[0]]:[]),box,...(matching.includes(siblings[1])?[siblings[1]]:[])];
    const added=members.filter(el=>el!==batch).flatMap(el=>el.classList.contains('codex-batch')?[...el.lastElementChild.children]:[el]);
    if(after) body.prepend(...added); else body.append(...added);
    for(const el of matching) if(el!==batch && el.classList.contains('codex-batch')) el.remove();
    if(added.some(el=>el.open || choices.get(choiceKey('batch',el.dataset.member)))) batch.open=true;
    batch.firstElementChild.textContent=label+' · '+body.childElementCount+' 次调用';
  }
  function thought(text, message, streaming) {
    if (!text) return;
    const key = keyOf(message);
    let row = rows.get(key);
    if (!row && liveThought && (!message.itemId || !liveThought.itemId || liveThought.itemId === message.itemId)) row=liveThought;
    if (!row) {
      const box=element('details','codex-thought'), head=element('summary'), title=element('span'), body=element('div','md');
      head.append(glyph('thought'),title); box.append(head,body); groupFor(message.turnId).body.append(box);
      bindDetail(box,head,choiceKey('thought',key));
      head.addEventListener('click', e => { if (box.dataset.plain==='true') e.preventDefault(); });
      row={box,title,body,text:'',itemId:message.itemId};
    }
    rows.set(key,row); identify(row.box,message);
    row.text=streaming ? row.text+text : text;
    const [first,...rest]=row.text.trim().split('\n');
    const line=first.replace(/^#{1,6}\s+/, '').replace(/^\*\*/, '').replace(/\*\*$/, '');
    const split = line.length > 140 ? (line.slice(0,140).match(/^.{24,}?[。！？.!?](?:\s|$)?/u)?.[0].length || 120) : line.length;
    row.title.textContent=line.slice(0,split) + (split<line.length ? '…' : '');
    const detail=[line.slice(split),...rest].join('\n').trim();
    row.box.dataset.plain=String(!detail);
    row.box.querySelector('summary').tabIndex=detail?0:-1;
    if (detail) markdown.render(row.body,detail,'codex-thought:'+key);
    else row.body.replaceChildren();
    liveThought=streaming ? row : null;
  }
  function tool(message) {
    const key = keyOf(message);
    let row=rows.get(key);
    if (!row) {
      const box=element('details','codex-tool'), head=element('summary'), title=element('span'), target=element('span','codex-target');
      box.dataset.member=key;
      const content=element('div','codex-tool-body'), output=element('pre','codex-output'), links=element('div','codex-sources');
      const kind=message.commandKind, icon=kind==='read'?'file':kind==='listFiles'?'folder':kind==='search'||message.search?'search':message.callId?'command':'tool';
      head.append(glyph(icon),title,target); content.append(output,links); box.append(head,content);
      for (const [enabled,label,action] of [[message.callId && inspectCommand,'完整参数与结果',()=>inspectCommand(message.callId)],[message.childActivity && showChildren,'查看子任务',showChildren]]) {
        if (!enabled) continue;
        const button=element('button','quiet small'); button.type='button';button.textContent=label;button.onclick=action;content.append(button);
      }
      groupFor(message.turnId).body.append(box);
      bindDetail(box,head,choiceKey('tool',key));
      head.addEventListener('click',e=>{if(box.dataset.plain==='true')e.preventDefault();});
      row={box,head,title,target,output,links};rows.set(key,row);
    }
    identify(row.box,message);
    const done=message.phase==='end', labels=commandLabels[message.commandKind] || commandLabels.command;
    row.title.textContent=message.callId ? (message.isError?'命令失败':labels[done?1:0]) :
      (message.name || '工具') + (message.isError?'失败':'');
    const subject = message.commandLabel || (message.callId ? message.brief?.split('\n')[0] : message.search?.query) || '';
    row.target.textContent=subject;row.target.hidden=!subject;
    row.box.classList.toggle('failed',!!message.isError);
    if (message.brief !== undefined && row.output.textContent!==message.brief) row.output.textContent=message.brief;
    row.output.hidden=!row.output.textContent;
    if (message.search) {
      row.links.replaceChildren();
      for (const hit of message.search.links || []) {
        let url; try {url=new URL(hit.url);} catch {continue;}
        if (!['http:','https:'].includes(url.protocol))continue;
        const result=element('div'), link=element('a'); link.href=url.href;link.target='_blank';link.rel='noopener noreferrer';link.textContent=hit.title || url.hostname;
        result.append(link);if(hit.snippet)result.append(document.createTextNode(' · '+hit.snippet));row.links.append(result);
      }
    }
    row.box.dataset.plain=String(!row.box.querySelector('button') && !row.output.textContent && !row.links.childElementCount);
    row.head.tabIndex=row.box.dataset.plain==='true'?-1:0;
    if (done && !message.isError && !message.childActivity)
      groupTools(row.box,message.callId ? message.commandKind || 'command' : 'tool/'+message.name,
        message.callId ? labels[1]+(message.commandKind==='command' || !message.commandKind ? '命令' : '') : message.name || '工具');
  }
  function answer(turn) {
    for (const group of groups) if (group.turn===turn) {group.answer=true;paintGroup(group);}
  }
  function resetRows() {rows.clear();groups=[];section=null;latest=null;anchor='';liveComment=null;liveThought=null;answering=null;}
  return {
    select(value) {scope=value;turns.clear();active=null;resetRows();},
    resetRows,
    earlier(load) {
      const first = groups[0];
      if (!first || list.firstElementChild!==first.box) return;
      const button=element('button','quiet small codex-earlier');
      button.type='button';button.textContent='查看更早的活动';
      button.onclick=async()=>{reading();button.disabled=true;try{await load();}finally{button.disabled=false;}};
      first.body.prepend(button);
    },
    update(meta, turn=active) {
      active=turn;
      for(const next of meta || []) {
        if(!next?.id)continue;
        const prior=turns.get(next.id) || {};
        // Older pages can carry only the start of an already completed turn.
        const status=next.status==='inProgress' && prior.status ? prior.status : next.status;
        turns.set(next.id,{...prior,...next,status:status || prior.status});
      }
      groups.forEach(paintGroup);
    },
    add(message,cached) {
      const turn=message.turnId || active || latest;
      if(message.role==='tool') {tool(message);return true;}
      if(message.role==='thinking') {thought(message.text,message,false);return true;}
      if(message.role==='assistant' && message.phase==='commentary' && !message.persistent) {
        const row=liveComment || element('div','codex-commentary md');liveComment=null;
        identify(row,message);renderComment(row,message,cached);
        if (!row.parentNode) groupFor(turn).body.append(row);
        return true;
      }
      if(message.role==='assistant' && !message.persistent) answer(turn);
      if(message.role==='user' || message.role==='assistant' || message.role==='image') boundary(message);
      return false;
    },
    thinking(frame) {thought(frame.text,frame,true);},
    draft(text,phase,turn) {
      if (text && phase==='commentary') {
        if (!liveComment) {liveComment=element('div','codex-commentary md');groupFor(turn).body.append(liveComment);}
        markdown.render(liveComment,text,'draft');return true;
      }
      liveComment?.remove();liveComment=null;
      if (text && phase==='final_answer') {answering=turn || active;answer(answering);}
      return false;
    },
    hasTool(message) {return rows.get(keyOf(message))?.box.classList.contains('codex-tool');},
    reveal(node) {
      for(let box=node.closest('details');box;box=box.parentElement.closest('details')) {
        if(box.dataset.preference)remember(box.dataset.preference,true);
        box.open=true;
      }
    }
  };
}
