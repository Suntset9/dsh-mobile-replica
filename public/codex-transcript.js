// Codex publishes user-facing summaries, commentary and tool items in native turn order.
import { commandPreview } from './codex-command.js';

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
    command:'M6 3.5h12a3 3 0 0 1 3 3v11a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3v-11a3 3 0 0 1 3-3Zm1 5 3 3-3 3m6 0h3', folder:'M3 7V5h6l2 2h10v12H3Z',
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
    box.dataset.preference = key;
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
  function rememberBatch(batch, open) {
    // Pages can begin halfway through a group. Any member still in view can
    // restore the reader's choice after earlier history or a snapshot arrives.
    for (const member of batch.lastElementChild.children) remember(choiceKey('batch',member.dataset.member),open);
  }
  function appendActivity(message, row) {
    const group = groupFor(message.turnId);
    if (message.childActivity) {
      group.segment = null;
      group.body.append(row.box);
      return;
    }
    const segment = group.segment ||= {};
    row.segment = segment;
    row.box.dataset.member = keyOf(message);
    if (!segment.first) {
      segment.first = row;
      group.body.append(row.box);
    } else {
      if (!segment.batch) {
        const batch = element('details','codex-batch'), head = element('summary');
        const title = element('span','codex-label'), body = element('div','codex-batch-body');
        head.append(title); batch.append(head,body);
        const first = segment.first.box, focus = first.contains(document.activeElement) && document.activeElement;
        first.before(batch); body.append(first);
        batch.open = choices.get(choiceKey('batch',first.dataset.member)) ?? first.open;
        if (focus && batch.open) focus.focus({preventScroll:true});
        head.addEventListener('click',()=>{
          reading(); rememberBatch(batch,!batch.open);
          if (!batch.open && group.box.dataset.mode==='live') remember(group.box.dataset.preference,true);
        });
        Object.assign(segment,{batch,head,title,body});
      }
      segment.body.append(row.box);
      const saved = choices.get(choiceKey('batch',row.box.dataset.member));
      if (saved !== undefined) segment.batch.open = saved;
    }
    if (row.icon==='thought') segment.thought = row;
    else segment.tool = row;
    if (message.callId) segment.hasCommand = true;
  }
  function paintActivity(segment) {
    if (!segment?.batch) return;
    const icon = segment.hasCommand ? 'command' : segment.tool?.icon || 'thought';
    if (segment.icon !== icon) {
      segment.head.querySelector('svg')?.remove();
      segment.head.prepend(glyph(icon)); segment.icon = icon;
    }
    const label = segment.thought?.headline || segment.tool?.caption || '活动';
    if (segment.title.textContent !== label) segment.title.textContent = label;
  }
  function thought(text, message, streaming) {
    if (!text) return;
    const key = keyOf(message);
    let row = rows.get(key);
    if (!row && liveThought && liveThought.turn === (message.turnId || active || latest) &&
        (!message.itemId || !liveThought.itemId || liveThought.itemId === message.itemId)) row=liveThought;
    if (!row) {
      const box=element('details','codex-thought'), head=element('summary'), title=element('span'), body=element('div','md');
      head.append(glyph('thought'),title); box.append(head,body);
      bindDetail(box,head,choiceKey('thought',key));
      head.addEventListener('click', e => { if (box.dataset.plain==='true') e.preventDefault(); });
      row={box,title,body,text:'',icon:'thought',turn:message.turnId || active || latest,itemId:message.itemId};
      appendActivity(message,row);
    }
    rows.set(key,row); identify(row.box,message);
    row.text=streaming ? row.text+text : text;
    const [first,...rest]=row.text.trim().split('\n');
    const line=first.replace(/^#{1,6}\s+/, '').replace(/^\*\*/, '').replace(/\*\*$/, '');
    const split = line.length > 140 ? (line.slice(0,140).match(/^.{24,}?[。！？.!?](?:\s|$)?/u)?.[0].length || 120) : line.length;
    row.title.textContent=line.slice(0,split) + (split<line.length ? '…' : '');
    // One native item can publish several summary paragraphs as the turn advances.
    const heading = rest.filter(s=>/^(?:\*\*.+\*\*|#{1,6}\s+.+)$/.test(s.trim())).at(-1);
    row.headline = heading ? heading.trim().replace(/^(?:\*\*|#{1,6}\s+)|\*\*$/g,'') : row.title.textContent;
    const detail=[line.slice(split),...rest].join('\n').trim();
    row.box.dataset.plain=String(!detail);
    row.box.querySelector('summary').tabIndex=detail?0:-1;
    if (detail) markdown.render(row.body,detail,'codex-thought:'+key);
    else row.body.replaceChildren();
    paintActivity(row.segment);
    liveThought=streaming ? row : null;
  }
  function tool(message) {
    const key = keyOf(message);
    let row=rows.get(key);
    if (!row) {
      const box=element('details','codex-tool'), head=element('summary'), title=element('span','codex-label');
      const content=element('div','codex-tool-body'), output=element('pre','codex-output'), links=element('div','codex-sources');
      const kind=message.commandKind, icon=kind==='read'?'file':kind==='listFiles'?'folder':kind==='search'||message.search?'search':message.callId?'command':'tool';
      head.append(glyph(icon),title); content.append(output,links); box.append(head,content);
      for (const [enabled,label,action] of [[message.callId && inspectCommand,'完整参数与结果',()=>inspectCommand(message.callId)],[message.childActivity && showChildren,'查看子任务',showChildren]]) {
        if (!enabled) continue;
        const button=element('button','quiet small'); button.type='button';button.textContent=label;button.onclick=action;content.append(button);
      }
      bindDetail(box,head,choiceKey('tool',key));
      head.addEventListener('click',e=>{if(box.dataset.plain==='true')e.preventDefault();});
      row={box,head,title,output,links,icon};rows.set(key,row);
      appendActivity(message,row);
    }
    identify(row.box,message);
    const done=message.phase==='end', labels=commandLabels[message.commandKind] || commandLabels.command;
    const action = message.name || '工具';
    row.caption = message.callId ? (message.isError ? '命令执行失败' : labels[done?1:0] +
      (!message.commandKind || message.commandKind==='command' ? '命令' : '')) : action + (message.isError ? '失败' : '');
    if (message.callId) {
      // Older gateways sent a classified target or a clipped launcher in commandLabel.
      const label = message.commandLabel;
      const fullLabel = (!message.commandKind || message.commandKind==='command') && label && !label.includes('\n… 已省略中间部分 …\n');
      const legacy = fullLabel ? label : message.brief?.split('\n')[0] || label;
      const cmd = message.commandPreview || commandPreview(legacy).replace(/\r?\n/g,' ').trim() || label;
      if (!cmd) row.title.textContent = row.caption;
      else if (message.isError) row.title.textContent = '命令执行失败（' + cmd + '）';
      else row.title.textContent = done ? cmd : '正在运行 ' + cmd;
    } else {
      row.title.textContent = [row.caption,message.search?.query].filter(Boolean).join(' ');
    }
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
    paintActivity(row.segment);
  }
  function appendComment(row,turn) {
    const group = groupFor(turn);
    group.segment = null; liveThought = null;
    group.body.append(row);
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
        if (!row.parentNode) appendComment(row,turn);
        return true;
      }
      if(message.role==='assistant' && !message.persistent) answer(turn);
      if(message.role==='user' || message.role==='assistant' || message.role==='image') boundary(message);
      return false;
    },
    thinking(frame) {thought(frame.text,frame,true);},
    draft(text,phase,turn) {
      if (text && phase==='commentary') {
        if (!liveComment) {liveComment=element('div','codex-commentary md');appendComment(liveComment,turn);}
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
        if(box.classList.contains('codex-batch'))rememberBatch(box,true);
        box.open=true;
      }
    }
  };
}
