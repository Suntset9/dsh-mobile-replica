export function toolForm(item, submit) {
  const form = document.createElement('form');
  form.className = 'interaction-card';
  const add = (parent, tag, text) => {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    parent.append(node);
    return node;
  };
  add(form, 'h3', item.form.server || '工具表单');
  add(form, 'p', item.form.title);
  if (item.form.desktop) {
    add(form, 'p', '请在 Codex 桌面完成这项请求。');
  }
  const fields = (item.form.fields || []).map((f) => {
    const label = add(form, 'label');
    add(label, 'span', f.label + (f.required ? ' *' : ''));
    if (f.description) add(label, 'small', f.description);
    let control;
    if (f.options || f.type === 'boolean') {
      control = add(label, 'select');
      control.multiple = f.type === 'array';
      if (!control.multiple) add(control, 'option', '请选择').value = '';
      const opts = f.options || [
        { value: true, label: '是' },
        { value: false, label: '否' },
      ];
      for (const opt of opts) {
        const o = add(control, 'option', opt.label);
        o.value = JSON.stringify(opt.value);
        o.selected = control.multiple ? f.default?.includes(opt.value) : f.default === opt.value;
      }
    } else {
      control = add(label, 'input');
      control.type =
        { integer: 'number', number: 'number' }[f.type] ||
        { email: 'email', date: 'date', uri: 'url' }[f.format] ||
        'text';
      if (f.type === 'number') control.step = 'any';
      for (const [k, v] of [
        ['min', f.min],
        ['max', f.max],
        ['minLength', f.minLength],
        ['maxLength', f.maxLength],
        ['value', f.default],
      ])
        if (v != null) control[k] = v;
    }
    control.required = f.required;
    return () => {
      if (!control.value) return [];
      const value = control.multiple
        ? [...control.selectedOptions].map((o) => JSON.parse(o.value))
        : control.tagName === 'SELECT'
          ? JSON.parse(control.value)
          : control.type === 'number'
            ? control.valueAsNumber
            : control.value;
      return [[f.key, value]];
    };
  });
  const feedback = add(form, 'p');
  feedback.setAttribute('role', 'status');
  feedback.className = 'decision-status';
  const actions = add(form, 'footer');
  actions.className = 'decision-footer';
  const send = async (a) => {
    if (a === 'accept' && !form.reportValidity()) return;
    for (const b of actions.children) b.disabled = true;
    try {
      await submit(item.id, {
        action: a,
        content: a === 'accept' ? Object.fromEntries(fields.flatMap((read) => read())) : null,
      });
    } catch (error) {
      feedback.textContent = error.message;
    } finally {
      for (const b of actions.children) b.disabled = false;
    }
  };
  for (const [a, label] of [
    ['accept', '提交表单'],
    ['decline', '拒绝'],
    ['cancel', '取消'],
  ]) {
    if (item.form.desktop && a === 'accept') continue;
    const b = add(actions, 'button', label);
    b.type = a === 'accept' ? 'submit' : 'button';
    b.className = a === 'accept' ? 'decision-primary' : 'decision-secondary';
    if (a !== 'accept') b.onclick = () => send(a);
  }
  form.onsubmit = (e) => {
    e.preventDefault();
    if (!item.form.desktop) void send('accept');
  };
  return { id: item.id, form, trigger: form };
}
