import { toolForm } from './codex-form.js';
import { ask } from './text-input.js';
import { renderCodexQueue } from './codex-queue.js?v=0.24.18';
import { renderMarkdown } from './markdown.js?v=0.16.0-ui.1';
import { lineIcon } from './chat-layout.js';

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function button(text, className) {
  const node = element('button', text, className);
  node.type = 'button';
  return node;
}

function cardHeader(title, kind, body) {
  const head = element('header', '', 'decision-heading');
  const icon = element('span', kind === 'approval' ? '!' : '?', 'decision-icon');
  icon.setAttribute('aria-hidden', 'true');
  head.append(icon, element('span', title));
  if (body) {
    const toggle = button('×', 'decision-collapse');
    toggle.setAttribute('aria-label', '收起' + title);
    toggle.setAttribute('aria-expanded', 'true');
    toggle.onclick = () => {
      body.hidden = !body.hidden;
      toggle.textContent = body.hidden ? '⌄' : '×';
      toggle.setAttribute('aria-expanded', String(!body.hidden));
      toggle.setAttribute('aria-label', (body.hidden ? '展开' : '收起') + title);
    };
    head.append(toggle);
  }
  return head;
}

function choiceContents(row, index, title, description, mark = '→') {
  const number = element('span', String(index + 1), 'choice-number');
  number.setAttribute('aria-hidden', 'true');
  const copy = element('span', '', 'choice-copy');
  copy.append(element('span', title));
  if (description && description !== title) copy.append(element('small', description));
  const indicator = element('span', mark, 'choice-indicator');
  indicator.setAttribute('aria-hidden', 'true');
  row.append(number, copy, indicator);
}

let descriptionId = 0;
function choice(field, name, value, title, index, description, multiple = false) {
  const label = element('label', '', 'question-option decision-option');
  const input = element('input');
  input.type = multiple ? 'checkbox' : 'radio';
  input.name = name;
  input.value = value;
  input.setAttribute('aria-label', title);
  label.append(input);
  choiceContents(label, index, title, description, multiple ? '✓' : '→');
  const detail = label.querySelector('small');
  if (detail) {
    detail.id = 'choice-description-' + ++descriptionId;
    input.setAttribute('aria-describedby', detail.id);
  }
  field.append(label);
  return input;
}

function questionField(q, allowIndividualSkip) {
  const field = element('fieldset');
  field.append(element('legend', q.question));
  const plan = q.intent?.kind === 'codex-plan';
  const review = q.intent?.kind === 'plan-review';
  const detail = plan ? q.intent.planText : q.detail;
  if (detail) {
    const md = element('div', '', 'md review-detail');
    md.innerHTML = renderMarkdown(detail);
    field.append(md);
  }
  const choices = (q.options || []).map((option, i) => {
    const title = review ? (option.label === q.intent.approve ? '批准计划' : '继续修改') : option.label;
    return choice(field, q.id, option.label, title, i, review ? '' : option.description, q.multiSelect);
  });
  const custom = element('textarea', '', 'decision-custom');
  custom.rows = 1;
  custom.maxLength = 12000;
  custom.placeholder = plan ? '告诉 Codex 需要如何修改' : review ? '修改意见（选填）' : '或自行撰写回答';
  custom.setAttribute('aria-label', custom.placeholder);
  field.append(custom);
  if (q.intent?.kind === 'codex-async') {
    for (const input of choices) input.addEventListener('change', () => { if (input.checked) custom.value = ''; });
    custom.addEventListener('input', () => { if (custom.value.trim()) for (const input of choices) input.checked = false; });
  }
  let skip;
  if (allowIndividualSkip && !review) {
    skip = element('input');
    skip.type = 'checkbox';
    const label = element('label', '', 'decision-skip-one');
    label.append(skip, element('span', plan ? '跳过此计划' : '跳过此题'));
    field.append(label);
  }
  function sync() {
    for (const input of choices) input.disabled = !!skip?.checked;
    custom.disabled = !!skip?.checked || ((plan || review) && choices.some(c => c.checked && c.value === q.intent.approve));
  }
  field.addEventListener('change', sync);
  if (plan || review) custom.addEventListener('input', () => {
    if (custom.value.trim()) {
      const revise = choices.find(input => input.value !== q.intent.approve);
      if (revise) revise.checked = true;
    }
    sync();
  });
  function answer() {
    if (skip?.checked) return { id: q.id, selected: [] };
    const selected = choices.filter(input => input.checked).map(input => input.value);
    const text = custom.disabled ? '' : custom.value.trim();
    if (plan && selected[0] !== q.intent.approve && !text) return;
    if (review ? !selected.length : !selected.length && !text) return;
    return { id:q.id, selected, ...(text ? { custom:text } : {}) };
  }
  return {field, custom, answer};
}

function readOnlyForm(form) {
  for (const control of form.querySelectorAll('fieldset, input, textarea, select, footer button')) control.disabled = true;
  const note = element('p', '当前设备仅可查看', 'decision-caption');
  form.append(note);
}

// Keep the same DOM while polling, so focus, partial answers and selected scopes survive.
export function questionCards(container, submit, dialog) {
  const forms = new Map();
  const content = dialog.querySelector('#plan-content');
  let active = '', revealNext = false;
  function openPlan(id) {
    const entry = id ? forms.get(id) : [...forms.values()].find(row => row.plan);
    if (!entry?.plan || (dialog.open && active === entry.id)) return;
    active = entry.id;
    dialog.querySelector('h2').textContent = entry.codexPlan ? '计划' : '评审计划';
    if (content.firstElementChild !== entry.form) content.replaceChildren(entry.form);
    if (!dialog.open) dialog.showModal();
    dialog.querySelector('h2').focus({preventScroll:true});
  }
  dialog.querySelector('#plan-later').onclick = () => dialog.close();
  function remove(id) {
    const entry = forms.get(id);
    if (!entry) return;
    entry.trigger.remove(); entry.form.remove(); forms.delete(id);
    if (active === id) { active = ''; if (dialog.open) dialog.close(); }
    container.hidden = !forms.size;
  }
  function formFor(item) {
    if (item.form) {
      const entry = toolForm(item, submit);
      const panel = element('div', '', 'decision-panel decision-tool-fields');
      panel.append(...entry.form.childNodes);
      entry.form.classList.add('decision-card');
      entry.form.append(cardHeader('工具表单', 'question', panel), panel);
      return entry;
    }
    const codexPlan = item.questions.some(q => q.intent?.kind === 'codex-plan');
    const plan = codexPlan || item.questions.some(q => q.intent?.kind === 'plan-review');
    const form = element('form', '', 'interaction-card decision-card');
    const panel = element('div', '', 'decision-panel');
    const body = element('div', '', plan ? 'decision-fields review-body' : 'decision-fields');
    const footer = element('footer', '', plan ? 'decision-footer review-footer' : 'decision-footer');
    if (!plan) form.append(cardHeader('问题', 'question', panel));
    const fields = item.questions.map(q => questionField(q, item.questions.length > 1 || plan));
    body.append(...fields.map(f => f.field));
    const status = element('p', '', 'decision-status');
    status.setAttribute('role', 'status');
    const send = button(codexPlan ? '确认选择' : plan ? '提交评审' : '发送', 'decision-primary');
    send.type = 'submit';
    if (!plan) send.setAttribute('aria-label', '提交回答');
    const skip = !plan && fields.length === 1 ? button('跳过', 'decision-secondary') : null;
    if (skip) {
      const reply = element('label', '', 'decision-answer');
      reply.append(lineIcon('compose'), fields[0].custom);
      footer.append(reply, skip);
    }
    footer.append(send);
    panel.append(body, status, footer);
    form.append(panel);
    let sending = false, answered = false;
    function ready() {
      send.disabled = sending || answered || !fields.every(f => f.answer());
      if (skip) skip.disabled = sending || answered;
    }
    async function deliver(answers) {
      if (sending || answered) return;
      sending = true; status.textContent = ''; ready();
      try { await submit(item.id, answers); answered = true; }
      catch (error) { status.textContent = error.message; }
      finally { sending = false; ready(); }
    }
    form.addEventListener('input', ready);
    form.addEventListener('change', ready);
    form.onsubmit = event => {
      event.preventDefault();
      const answers = fields.map(f => f.answer());
      if (answers.every(Boolean)) void deliver(answers);
    };
    if (skip) skip.onclick = () => deliver([{id:item.questions[0].id, selected:[]}]);
    ready();
    const trigger = plan ? button(codexPlan ? '查看待确认计划' : '查看待评审计划', 'review-entry') : form;
    if (plan) {
      trigger.setAttribute('aria-haspopup','dialog');
      trigger.onclick = () => openPlan(item.id);
    }
    return {id:item.id, form, trigger, plan, codexPlan};
  }
  return {
    remove,
    revealPlan() {
      if ([...forms.values()].some(row => row.plan)) openPlan();
      else revealNext = true;
    },
    show(items, canRespond = true) {
      const ids = new Set(items.map(item => item.id));
      for (const [id, entry] of forms) if (!ids.has(id) || entry.canRespond !== canRespond) {
        remove(id);
      }
      let first;
      for (const item of items) if (!forms.has(item.id)) {
        const entry = formFor(item);
        entry.canRespond = canRespond;
        if (!canRespond) readOnlyForm(entry.form);
        forms.set(item.id, entry); container.append(entry.trigger);
        if (entry.plan && !first) first = entry;
      }
      container.hidden = !forms.size;
      if (revealNext) {
        revealNext = false;
        openPlan();
      } else if (first && !document.hidden && !document.querySelector('dialog[open]') &&
          !document.activeElement?.matches('textarea, input:not([type=button])')) openPlan(first.id);
    },
  };
}

export function approvalCards(container, respond) {
  const forms = new Map();
  function build(item) {
    const form = element('form', '', 'decision-card');
    const panel = element('div', '', 'decision-panel');
    const field = element('fieldset', '', 'decision-fields');
    field.append(element('legend', item.tool || '工具请求'));
    if (item.reason) field.append(element('pre', item.reason, 'decision-reason'));
    const outcomes = [];
    if (item.allowOnce !== false) outcomes.push(['allowed-once', item.onceLabel || '允许一次']);
    if (item.allowSession) outcomes.push(['allowed-session', '本会话允许']);
    outcomes.push(['rejected', '拒绝']);
    const inputs = outcomes.map(([value, label], i) => choice(field, 'approval-' + item.id, value, label, i));
    const confirm = button('确认选择', 'decision-primary');
    confirm.type = 'submit'; confirm.disabled = true;
    const status = element('p', '', 'decision-status');
    status.setAttribute('role', 'status');
    const footer = element('footer', '', 'decision-footer');
    footer.append(confirm);
    panel.append(field, status, footer);
    form.append(cardHeader('操作审批', 'approval', panel), panel);
    let sending = false, answered = false;
    field.onchange = () => { confirm.disabled = sending || answered || !inputs.some(input => input.checked); };
    form.onsubmit = async event => {
      event.preventDefault();
      const selected = inputs.find(input => input.checked);
      if (!selected || sending || answered) return;
      sending = true; confirm.disabled = true; field.disabled = true; status.textContent = '';
      try { await respond(item, selected.value); answered = true; }
      catch (error) { status.textContent = error.message; }
      finally { field.disabled = false; sending = false; field.onchange(); }
    };
    return form;
  }
  return (items, canRespond = true) => {
    const ids = new Set(items.map(item => item.id));
    for (const [id, entry] of forms) if (!ids.has(id) || entry.canRespond !== canRespond) {
      entry.form.remove(); forms.delete(id);
    }
    for (const item of items) if (!forms.has(item.id)) {
      const form = build(item);
      if (!canRespond) readOnlyForm(form);
      forms.set(item.id, { form, canRespond }); container.append(form);
    }
    container.hidden = !forms.size;
  };
}

// Older gateways flattened typed asynchronous prompts into their Markdown transcript.
function recordedQuestions(message) {
  if (message.questionRecord?.length) return message.questionRecord;
  if (!message.persistent || !/^call_[\w-]+$/.test(message.itemId || '')) return;
  const lines = message.text?.trim().split(/\r?\n/);
  if (!lines || lines.length < 2 || lines.length > 13 || !/[?？]/.test(lines[0]) ||
      !lines.slice(1).every(line => /^- \S/.test(line))) return;
  return [{title:lines[0], options:lines.slice(1).map(line => line.slice(2))}];
}

export function questionRecord(body, message) {
  const questions = recordedQuestions(message);
  if (!questions?.length) return false;
  const card = element('section', '', 'decision-card decision-record');
  card.append(cardHeader('桌面提问记录', 'question'));
  if (message.questionRecord && message.text) {
    const nativeLines = new Set(questions.flatMap(q => [q.title, ...(q.options || []).map(text => '- ' + text)]));
    const context = message.text.split(/\r?\n/).filter(line => !nativeLines.has(line.trim())).join('\n').trim();
    if (context) card.append(element('p', context, 'decision-context'));
  }
  for (const [index,q] of questions.entries()) {
    const group = element('div', '', 'decision-fields');
    group.dataset.questionId=JSON.stringify(['request_user_input_async',message.itemId,index]);
    group.append(element('h3', q.title));
    for (const [i, text] of (q.options || []).entries()) {
      const row = element('div', '', 'decision-record-option');
      choiceContents(row, i, text, '', ''); group.append(row);
    }
    card.append(group);
  }
  body.replaceChildren(card);
  return true;
}

export function renderQueue(container, items, change, take, extra) {
  if (renderCodexQueue(container,items,change,take,extra)) return;
  container.replaceChildren();
  container.hidden = !items.length;
  for (const item of items) {
    const row = element('div', '', 'queued-row');
    const title = item.target === 'next-step' ? '等待插话' : '已排队';
    row.append(element('span', title + ' · ' + (item.text || '图片')));
    container.append(row);
    if (item.readOnly) continue;
    const action = (label, fn) => {
      const button = element('button', label, 'quiet small');
      button.type = 'button';
      button.onclick = async () => { button.disabled = true; try { await fn(); } finally { button.disabled = false; } };
      row.append(button);
    };
    if (item.target === 'next-turn') action('现在插话', () => change(item.id, { kind: 'steer' }));
    if (!item.hasAttachments) action('编辑', async () => {
      const text = await ask('编辑排队消息', item.text,true);
      if (text) return change(item.id, { kind: 'edit', content: [{ type: 'text', text }] });
    });
    action('撤回', () => change(item.id, { kind: 'remove' }));
  }
}
