import { copyPlainText } from './markdown-controls.js?v=0.16.0-ui.1';

const paths = {
  edit: 'M14.5 5.5l4 4 M3 21l4.6-1 12-12a2.8 2.8 0 0 0-4-4l-12 12L3 21Z',
  retry: 'M4 10a8 8 0 1 1 .8 7 M4 4v6h6',
  save: 'M12 3v12m-5-5 5 5 5-5 M4 16v5h16v-5',
  copy: 'M8 6V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2 M5 6h10a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2Z',
  like: 'M3 10h4v11H3z M7 10c4-3 5-6 5-8 2-1 4 1 3 5l-.5 2H19c2 0 3 1.5 2.5 3.5l-1.5 6C19.6 20 19 21 17 21h-7l-3-1',
  context: 'M3 5h18 M3 12h13 M3 19h7',
  branch: 'M2 12h6c4 0 6-7 9-7m-9 7c4 0 6 7 9 7 M22 5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0 M22 19a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0',
  usage: 'M3 5c0-5 18-5 18 0s-18 5-18 0zm0 0v14c0 5 18 5 18 0V5 M3 12c0 5 18 5 18 0',
  check: 'm3 12 6 6L21 5'
};
const categories = [['task-result','任务结果'],['instruction-following','指令理解与遵循'],['product-interaction','产品功能与交互'],['service-stability','稳定性和速度'],['resource-cost','资源使用与费用'],['security-privacy-permission','安全隐私与权限'],['other','其他']];
function icon(name) {
  const ns = 'http://www.w3.org/2000/svg', svg = document.createElementNS(ns, 'svg'), path = document.createElementNS(ns, 'path');
  svg.setAttribute('viewBox','0 0 24 24'); svg.setAttribute('aria-hidden','true');
  path.setAttribute('d', paths[name === 'dislike' ? 'like' : name]);
  if (name === 'dislike') path.setAttribute('transform','rotate(180 12 12)');
  svg.append(path); return svg;
}
function timeLabel(at) {
  if (!Number.isFinite(at)) return '';
  return new Intl.DateTimeFormat(undefined,{hour:'2-digit',minute:'2-digit',hour12:false}).format(at);
}
function compact(n) { return n >= 1e6 ? +(n/1e6).toFixed(1)+'M' : n >= 1000 ? +(n/1000).toFixed(1)+'K' : String(n); }
export function messageTools({ client, chat, fork, history, save, failed, notice, readTurns = true }) {
  const detail = document.getElementById('response-detail'), body = document.getElementById('response-body'), title = document.getElementById('response-title');
  const assistants = new Map();
  let revision = 0, timer, pending = new Set(), read = 0, screen = 0;
  function close() { screen++; if (detail.open) detail.close(); }
  function panel(name) {
    screen++; title.textContent = name; body.replaceChildren();
    if (!detail.open) detail.showModal(); title.focus({preventScroll:true}); return screen;
  }
  document.getElementById('response-close').onclick = close;
  detail.addEventListener('cancel', event => { event.preventDefault(); close(); });
  function line(parent, label, text) {
    const row=document.createElement('div'), h=document.createElement('b'), p=document.createElement('span');
    row.className='response-line'; h.textContent=label; p.textContent=text; row.append(h,p); parent.append(row);
  }
  function usagePanel(turn) {
    panel('本轮用量'); const u=turn.usage;
    const routes=(u.routes || []).map(r=>r.provider+' / '+r.model).join('、');
    if (routes) line(body,'提供方 / 模型',routes);
    for (const [key,label] of [['totalTokens','合计'],['uncachedInputTokens','未缓存输入'],['cacheReadTokens','缓存读取'],['cacheWriteTokens','缓存写入'],['outputTokens','输出'],['reasoningTokens','其中推理']]) {
      if (Number.isFinite(u[key])) line(body,label,u[key].toLocaleString()+' tok');
    }
  }
  async function contextPanel(owner, turn) {
    const v=panel('第 '+turn.turn+' 轮上下文');
    async function load(offset) {
      const data=await client.call('session/turn-context',{session:owner.id,seq:turn.seq,offset});
      if (screen!==v || !detail.open || chat()?.id!==owner.id) return;
      body.querySelector('.context-next')?.remove();
      for(const item of data.rows) line(body,item.label,item.text+(item.truncated?'…':''));
      if (data.next!=null) {
        const more=document.createElement('button'); more.type='button'; more.className='quiet context-next'; more.textContent='继续查看本轮';
        more.onclick=async()=>{more.disabled=true; try{await load(data.next);}catch(e){await failed(e);}finally{more.disabled=false;}}; body.append(more);
      }
    }
    await load(0);
  }
  function feedbackForm(owner, record, rating) {
    const turn=record.turn, original=turn.feedback, v=panel(rating==='positive'?'好的回答':'有问题的回答');
    const form=document.createElement('form'), choices=document.createElement('div'), note=document.createElement('textarea'), hint=document.createElement('p'), submit=document.createElement('button');
    choices.className='feedback-categories'; choices.setAttribute('role','group');choices.setAttribute('aria-label','反馈分类');
    let category=original?.category || null;
    function paint() { for (const b of choices.children) b.setAttribute('aria-pressed',String(b.value===category)); }
    for(const [id,label] of categories) {
      const b=document.createElement('button'); b.type='button'; b.value=id; b.textContent=label;
      b.onclick=()=>{category=category===id?null:id;paint();}; choices.append(b);
    }
    paint(); note.placeholder='反馈详情（选填）'; note.setAttribute('aria-label','反馈详情'); note.maxLength=4000; note.value=original?.note || '';
    hint.className='hint'; hint.textContent='提交给 Mac 上的 Harness。宿主的反馈设置可能附带本次对话日志。';
    submit.className='primary';submit.textContent='提交反馈';
    form.append(choices,note,hint,submit);body.append(form);
    form.onsubmit=async e=>{
      e.preventDefault();if(submit.disabled)return; submit.disabled=true;
      try { await rate(owner,record,rating,original?.version ?? null,{category,note:note.value}); if(v===screen)close(); }
      catch(error){ if(v===screen && error.status===409) close(); await failed(error); }
      finally{submit.disabled=false;}
    };
  }
  async function rate(owner,record,rating,version,extra={}) {
    try {
      const result=await client.call('session/feedback',{session:owner.id,seq:record.message.seq,rating,ifVersion:version,...extra});
      if(owner.id===chat()?.id && record.turn) { record.turn.feedback=result.feedback; draw(record); notice(rating?'已保存反馈':'已撤回反馈'); }
    } finally { if(owner.id===chat()?.id) schedule([record.message.seq]); }
  }
  function action(box,name,label,run) {
    const b=document.createElement('button'); b.type='button'; b.className='message-action'; b.title=label; b.setAttribute('aria-label',label); b.append(icon(name));
    b.onclick=async()=>{ if(b.disabled)return; b.disabled=true;try{await run(b);}catch(e){await failed(e);}finally{b.disabled=false;} };box.append(b);return b;
  }
  function draw(record) {
    const {box,message,turn,owner}=record; box.replaceChildren();
    if (message.text) action(box,'copy','复制',async b=>{
      await copyPlainText(message.text);
      b.replaceChildren(icon('check')); b.setAttribute('aria-label','已复制');
      setTimeout(()=>{if(b.isConnected){b.replaceChildren(icon('copy')); b.setAttribute('aria-label','复制');}},1000);
    });
    if(history && !message.questionAnswers?.length && client.allows?.('codex/history-edit') !== false && client.info?.capabilities?.codexActions?.includes('codex/history-edit') &&
        owner && !owner.readOnly && !owner.archived && !['readonly','approve'].includes(client.device?.tier) && message.turnId && message.itemId &&
        (message.role === 'user' || (message.role === 'assistant' && message.phase !== 'commentary' && !message.persistent && message.retryable !== false))) {
      const retry = message.role === 'assistant';
      action(box, retry ? 'retry' : 'edit', retry ? '重新回答' : '编辑消息', () => history(owner,message,retry));
    }
    if(fork && client.allows?.('session/fork') !== false && client.info?.capabilities?.codexActions?.includes('session/fork') && message.role==='assistant' &&
        message.phase!=='commentary' && message.turnId && !owner?.readOnly) {
      action(box,'branch','从这一轮创建分支',()=>fork(owner,message.seq,message.turnId));
    }
    if (turn) {
      if(record.write && message.text && save) action(box,'save','保存回复到项目文件',()=>save(owner,message));
      if(record.feedback && turn.messageId && record.write) for(const [rating,name,label] of [['positive','like','好的回答'],['negative','dislike','有问题的回答']]){
        const picked=turn.feedback?.rating===rating;
        const b=action(box,name,picked?'撤回'+label:label,()=>picked?rate(owner,record,null,turn.feedback.version):feedbackForm(owner,record,rating));
        b.setAttribute('aria-pressed',String(picked));
      }
      action(box,'context','在上下文视图中查看此轮',()=>contextPanel(owner,turn));
      if(record.write && Number.isSafeInteger(turn.branchSeq)) action(box,'branch','在新对话中分支',()=>fork(owner,turn.branchSeq));
    }
    const meta = document.createElement('span'); meta.className = 'turn-meta';
    if (turn?.usage) {
      const usage = action(meta,'usage','本轮用量',()=>usagePanel(turn)); usage.classList.add('usage-action');
      usage.append(document.createTextNode(compact(turn.usage.totalTokens)+' tok'));
    }
    const at = turn?.time ?? message.at, stamp = timeLabel(at);
    if (stamp) {
      const t = document.createElement('time'); t.textContent = stamp; t.dateTime = new Date(at).toISOString(); meta.append(t);
    }
    if (meta.childElementCount) box.append(meta);
  }
  function attach(group,message) {
    const box=document.createElement('div');box.className='message-tools '+message.role+'-tools';group.append(box);
    const record={box,message,owner:chat(),turn:null};
    draw(record);
    if(readTurns && client.allows?.('session/turns') !== false && client.engine !== 'codex' && message.role==='assistant' && Number.isSafeInteger(message.seq)) {assistants.set(message.seq,record);pending.add(message.seq);}
    return () => draw(record);
  }
  async function sync() {
    const keys=[...pending], owner=chat(), rev=revision, request=++read; pending.clear();
    if(!owner || !keys.length || !navigator.onLine)return;
    for(let i=0;i<keys.length;i+=100){
      const seqs=keys.slice(i,i+100);
      if(rev!==revision || chat()?.id!==owner.id)return;
      for(const seq of seqs){
        const record=assistants.get(seq);
        if(record) record.lastRead=Math.max(record.lastRead || 0,request);
      }
      try {
        const data=await client.call('session/turns',{session:owner.id,seqs});
        if(rev!==revision || chat()?.id!==owner.id)return;
        for(const turn of data.items) {
          const r=assistants.get(turn.seq);if(!r || r.lastRead!==request)continue;
          r.turn=turn;r.feedback=data.feedbackAvailable;r.write=data.canWrite!==false;draw(r);
        }
      } catch(error) { if(rev===revision && error.status===401)await failed(error); }
    }
  }
  function schedule(keys=assistants.keys()) { for(const k of keys)pending.add(k);clearTimeout(timer);timer=setTimeout(sync,80); }
  function clear() {revision++;clearTimeout(timer);assistants.clear();pending.clear();}
  return {attach,schedule,clear,close};
}
