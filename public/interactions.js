import { toolForm } from './codex-form.js';
import { ask } from './text-input.js';
import { renderCodexQueue } from './codex-queue.js';
import { renderMarkdown } from './markdown.js?v=0.16.0-ui.1';

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

// Leave an open form mounted between polls, including focus, multi-selects and feedback.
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
  function formFor(item) {
    if(item.form) return toolForm(item,submit);
    const form = element('form', '', 'interaction-card');
    const codexPlan = item.questions.some(q => q.intent?.kind === 'codex-plan');
    const plan = codexPlan || item.questions.some(q => q.intent?.kind === 'plan-review');
    const body = plan ? element('div', '', 'review-body') : form;
    if (plan) form.append(body);
    else form.append(element('h3', '等待你回答'));
    const read = item.questions.map(q => {
      const field = element('fieldset');
      field.append(element('legend', q.question));
      const planText = codexPlan ? q.intent.planText : q.detail;
      if (planText) {
        const detail = element('div', '', 'md review-detail');
        detail.innerHTML = renderMarkdown(planText);
        field.append(detail);
      }
      const review = q.intent?.kind === 'plan-review';
      const choices = (q.options || []).map(option => {
        const label = element('label', '', 'question-option');
        const input = element('input');
        input.type = q.multiSelect ? 'checkbox' : 'radio';
        input.name = q.id;
        input.value = option.label;
        const title = review ? (option.label === q.intent.approve ? '批准计划' : '继续修改') : option.label;
        label.append(input, element('span', title));
        if (option.description && !review) label.append(element('small', option.description));
        field.append(label);
        return input;
      });
      const custom = element('textarea');
      custom.rows = 2; custom.maxLength = 12000;
      custom.placeholder = codexPlan ? '告诉 Codex 需要如何修改' : review ? '修改意见（选填）' : '输入你的回答或补充';
      custom.setAttribute('aria-label', custom.placeholder);
      if (review || codexPlan) {
        custom.oninput = () => {
          if (custom.value.trim()) {
            const revise = choices.find(input => input.value !== q.intent.approve);
            if (revise) revise.checked = true;
          }
        };
        for (const choice of choices) choice.onchange = () => {
          custom.disabled = choice.checked && choice.value === q.intent.approve;
        };
      }
      field.append(custom);
      const skip = element('input');
      if (!review) {
        skip.type = 'checkbox';
        const label = element('label', '', 'question-option');
        label.append(skip, element('span', codexPlan ? '跳过此计划' : '跳过此题')); field.append(label);
        skip.onchange = () => {
          custom.disabled = skip.checked || (codexPlan && choices.some(c => c.checked && c.value === q.intent.approve));
          for (const choice of choices) choice.disabled = skip.checked;
        };
      }
      body.append(field);
      return () => {
        if (skip.checked) return { id: q.id, selected: [] };
        const selected = choices.filter(input => input.checked).map(input => input.value);
        const text = custom.disabled ? '' : custom.value.trim();
        if (codexPlan && selected.length && selected[0] !== q.intent.approve && !text) throw new Error('请填写要修改的内容');
        if (review && !selected.length) throw new Error('请选择批准计划或继续修改');
        if (!review && !selected.length && !text) throw new Error('请回答每一道题');
        return { id: q.id, selected, ...(text ? { custom: text } : {}) };
      };
    });
    const button = element('button', codexPlan ? '确认选择' : plan ? '提交评审' : '提交回答', 'quiet');
    const status = element('p', '', 'hint');
    status.setAttribute('role', 'status');
    if (plan) {
      const footer = element('footer', '', 'review-footer');
      footer.append(status, button); form.append(footer);
    } else form.append(button, status);
    form.onsubmit = async event => {
      event.preventDefault(); button.disabled = true;
      try { await submit(item.id, read.map(fn => fn())); }
      catch (error) { status.textContent = error.message; }
      finally { button.disabled = false; }
    };
    const trigger = plan ? element('button', codexPlan ? '查看待确认计划' : '查看待评审计划', 'review-entry') : form;
    if (plan) {
      trigger.type = 'button'; trigger.setAttribute('aria-haspopup','dialog');
      trigger.onclick = () => openPlan(item.id);
    }
    return {id:item.id, form, trigger, plan, codexPlan};
  }
  return {
    revealPlan() {
      if ([...forms.values()].some(row => row.plan)) openPlan();
      else revealNext = true;
    },
    show(items) {
      const ids = new Set(items.map(item => item.id));
      for (const [id, entry] of forms) if (!ids.has(id)) {
        entry.trigger.remove(); entry.form.remove(); forms.delete(id);
        if (active === id) { active = ''; if (dialog.open) dialog.close(); }
      }
      let first;
      for (const item of items) if (!forms.has(item.id)) {
        const entry = formFor(item); forms.set(item.id, entry); container.append(entry.trigger);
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
