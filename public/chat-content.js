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

export function deepseekActivity(list, markdown, {inspectCommand, showChildren} = {}) {
  // One DeepSeek activity group per turn, even with interleaved assistant commentary.
  let openRun = null;
  function runTarget() {
    if (!openRun) {
      const box = document.createElement('details');
      box.className = 'run';
      const body = document.createElement('div');
      body.className = 'run-body';
      box.append(document.createElement('summary'), body);
      list.append(box);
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
    if (!box.parentNode) runTarget().body.append(box);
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
    start() { finish(); turnStarted = Date.now(); },
    stop() { finish(); turnStarted = 0; },
  };
}
