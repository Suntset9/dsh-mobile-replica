import {quotedAnswers} from './codex-message.js?v=0.24.13';

// An answered desktop question is one user message, at the position of its reply.
export function renderQuestionReply(bubble, answers) {
  if (!answers?.length) return;
  bubble.classList.add('codex-question-reply');
  bubble.replaceChildren();
  for (const {question,answer} of answers) {
    const pair = document.createElement('div');
    if (question) {
      const quote = document.createElement('blockquote');
      quote.textContent = question;
      pair.append(quote);
    }
    const body = document.createElement('p');
    body.textContent = answer || '已跳过';
    pair.append(body);
    bubble.append(pair);
  }
}

// 0.4.3 flattened the native reply; 0.4.4 kept its question ID. Their existing
// draft-preview operation reads the original input without opening a draft or editing the chat.
export function legacyQuestionQuotes(scroller, readPreview) {
  let targets = new WeakMap();
  const visible = new Set(), results = new Map(), life = new AbortController();
  let reading = false;
  const observer = new IntersectionObserver(entries => {
    for (const {target,isIntersecting} of entries) {
      if (isIntersecting) visible.add(target); else visible.delete(target);
    }
    void drain();
  }, {root:scroller});
  async function drain() {
    if (reading) return;
    reading = true;
    try {
      for (const element of visible) {
        visible.delete(element);
        const entry = targets.get(element);
        if (life.signal.aborted || !entry || !element.isConnected) continue;
        const {key, message, paint} = entry;
        let answers = results.get(key);
        if (!answers) {
          try {
            const preview = await readPreview(message,life.signal);
            answers = quotedAnswers(preview.text);
            // Never associate an ordinary user message by its position or by an option label.
            if (answers.map(row=>row.answer || '已跳过').join('\n') !== message.text) answers = [];
            if (life.signal.aborted) return;
            if (results.size >= 256) results.delete(results.keys().next().value);
            results.set(key, answers);
          } catch { continue; }
        }
        if (answers.length && element.isConnected && targets.has(element)) paint(answers);
        observer.unobserve(element);
      }
    } finally { reading = false; }
  }
  function reset() { observer.disconnect(); visible.clear(); targets = new WeakMap(); }
  return {
    watch(element,message,paint) {
      const key = JSON.stringify([message.turnId,message.itemId]);
      if (results.has(key)) {
        const answers = results.get(key);
        if (answers.length) paint(answers);
        return;
      }
      targets.set(element,{key,message,paint}); observer.observe(element);
    },
    reset,
    close() {life.abort(); reset(); results.clear();},
  };
}

// Shared message and activity views. Host operations are supplied only by clients that support them.
export function messageBubble(message, engine, renderAssistantBody, cached = false) {
  const row = document.createElement('div');
  row.className = 'bubble ' + message.role;
  if(message.itemId)row.dataset.codexItem=message.itemId;
  if (message.role === 'assistant') {
    const label = document.createElement('span');
    label.className = 'speaker'; label.textContent = engine === 'codex' ? 'Codex' : 'DSH'; row.append(label);
    // 助手回复按 Markdown 渲染；用户自己的话保持纯文本，所见即所发。
    const body = document.createElement('div');
    body.className = 'md';
    renderAssistantBody(body,message,cached);
    row.append(body);
  } else if (engine === 'codex' && message.questionAnswers?.length) {
    renderQuestionReply(row,message.questionAnswers);
  } else {
    const body = document.createElement('span'); body.textContent = message.text;
    row.append(body);
  }
  for(const name of message.skills || []) {
    const chip=document.createElement('small');chip.className='native-skill';chip.textContent='$'+name;row.append(chip);
  }
  if (Number.isSafeInteger(message.seq)) row.dataset.seq = message.seq;
  return row;
}

function elapsed(ms) {
  const seconds = Math.max(1, Math.floor(ms / 1000));
  const h = Math.floor(seconds / 3600), m = Math.floor(seconds / 60) % 60;
  return (h ? h + ' 小时 ' : '') + (h || m ? m + ' 分 ' : '') + (seconds % 60) + ' 秒';
}

// Older gateways expose native turn boundaries through session/insights.
export function deepseekClock(element, insights) {
  let active = false, startedAt, timer, generation = 0, looking = false;
  function paint() {
    element.hidden = !active;
    if (active) element.lastElementChild.textContent = '深度求索中' +
      (startedAt ? '，用时 ' + elapsed(Date.now() - startedAt) : '') + '…';
  }
  function stop() {
    generation++; active = false; looking = false; startedAt = undefined;
    clearInterval(timer); timer = undefined; paint();
  }
  async function recover(session, epoch) {
    let beforeSeq;
    try {
      for (;;) {
        const page = await insights(session, beforeSeq);
        if (epoch !== generation) return;
        const edge = page.items.findLast(e => e.kind === 'turn/start' || e.kind === 'turn/end');
        if (edge) { if (edge.kind === 'turn/start' && Number.isFinite(edge.time)) startedAt = edge.time; break; }
        const first = page.items[0]?.seq;
        if (!page.hasMore || !Number.isSafeInteger(first) || (beforeSeq !== undefined && first >= beforeSeq)) break;
        beforeSeq = first;
      }
      paint();
    } catch { /* Older and chat-only connections can lack timing data. */ }
  }
  return {stop, frame(frame, session) {
    if (!frame.busy) { stop(); return; }
    const boundary = frame.turnBoundaries?.at(-1);
    const start = frame.type === 'working' ? frame.readAt : boundary?.kind === 'turn/start' ? boundary.time : undefined;
    if (frame.type === 'working' || !active) { generation++; looking = false; startedAt = undefined; }
    active = true;
    if (Number.isFinite(start) && start > 0) { generation++; startedAt = start; }
    if (!startedAt && !looking && session) { looking = true; void recover(session, generation); }
    if (!timer) timer = setInterval(paint, 1000);
    paint();
  }};
}

export function deepseekActivity(list, markdown, {inspectCommand, showChildren} = {}) {
  // One DeepSeek activity group per turn, even with interleaved assistant commentary.
  let openRun = null;
  const boundaries = new Map();
  let edges = [];
  function runTarget(seq) {
    if (!openRun) {
      const box = document.createElement('details');
      box.className = 'run';
      const body = document.createElement('div');
      body.className = 'run-body';
      box.append(document.createElement('summary'), body);
      list.append(box);
      const index = Number.isSafeInteger(seq) ? edges.findLastIndex(e => e.seq <= seq) : -1;
      const edge = edges[index];
      openRun = { box, body, startedAt: edge?.kind === 'turn/start' ? edge.time : (Number.isSafeInteger(seq) ? undefined : turnStarted) };
      if (edge?.kind === 'turn/start' && edges[index + 1]?.kind === 'turn/end') box.dataset.finishedAt = edges[index + 1].time;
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
  // 工具行按 callId 配对：先到的「调用」建行，后到的「结果」把状态补上。
  const stepRows = new Map();
  // 本轮开始时间：收起执行链时算「用时」。
  let turnStarted;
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
      if (message.callId && inspectCommand) {
        const more=document.createElement('button'); more.type='button'; more.className='quiet small'; more.textContent='完整参数与结果';
        more.onclick=()=>inspectCommand(message.callId);row.append(more);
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
      if(message.childActivity && showChildren) {
        const show=document.createElement('button');show.type='button';show.className='quiet small';show.textContent='查看子任务';
        show.onclick=showChildren;row.append(show);
      }
      head.addEventListener('click', () => { detail.hidden = !detail.hidden; row.classList.toggle('open', !detail.hidden); });
      row.prepend(head, detail);
      runTarget(message.seq).body.append(row);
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
  function summarizeRun(box, startedAt, running = false) {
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
    const mark = startedAt, end = running ? Date.now() : Number(box.dataset.finishedAt);
    if (Number.isFinite(mark) && Number.isFinite(end) && end >= mark) parts.push('用时 ' + elapsed(end - mark));
    box.querySelector('summary').textContent = parts.join(' · ');
  }

  function thought(message) {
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
    if (!box.parentNode) runTarget(message.seq).body.append(box);
    resetThink();
  }
  function rebuild(draw, active) {
    // A fresh snapshot can finish a step while the reader has its parent open.
    const openSteps = new Set(Array.from(list.querySelectorAll('.step.open, .think[open]'), el => el.dataset.seq));
    const openRuns = new Set(Array.from(list.querySelectorAll('.run[open] [data-seq]'), el => el.dataset.seq));
    reset();
    draw();
    for (const el of list.querySelectorAll('.run [data-seq]')) {
      if (openRuns.has(el.dataset.seq)) el.closest('.run').open = true;
      if (!openSteps.has(el.dataset.seq)) continue;
      if (el.matches('details')) el.open = true;
      else if (el.matches('.step')) { el.classList.add('open'); el.querySelector('.step-detail').hidden = false; }
    }
    if (active) update(true);
    else closeRun();
  }
  function reset() {
    stepRows.clear(); resetThink(); openRun = null;
  }
  function update(running) {
    if (openRun) summarizeRun(openRun.box, openRun.startedAt, running);
  }
  function finish() { closeRun(); resetThink(); }
  return {
    rebuild, reset, update, finish, step:stepRow, thought, thinking:liveThink, resetThought:resetThink,
    hasTool:message => stepRows.has(message.callId),
    remember(rows = []) {
      for (const e of rows) if (Number.isSafeInteger(e.seq) && Number.isFinite(e.time)) boundaries.set(e.seq, e);
      edges = [...boundaries.values()].sort((a,b) => a.seq-b.seq);
    },
    clear() { boundaries.clear(); edges = []; turnStarted = undefined; reset(); },
    start(at) { finish(); turnStarted = at; },
    stop(at) { if (openRun && Number.isFinite(at)) openRun.box.dataset.finishedAt = at; finish(); turnStarted = undefined; },
  };
}
