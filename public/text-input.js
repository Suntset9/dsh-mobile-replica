export function textInput(label, initial = '', multiline = false) {
  const dialog = document.getElementById('text-entry');
  const input = dialog.querySelector('input'), area = dialog.querySelector('textarea');
  const field = multiline ? area : input;
  input.hidden = multiline; area.hidden = !multiline;
  dialog.querySelector('label').htmlFor = field.id;
  dialog.querySelector('label').textContent = label;
  const values = Array.isArray(initial) ? initial : [initial];
  field.value = String(values[0] ?? '');
  const extra = values.slice(1).map((value, i) => {
    const input = document.createElement('textarea');
    input.rows = 3; input.value = value; input.setAttribute('aria-label', label + ' ' + (i + 2));
    return input;
  });
  field.after(...extra);
  dialog.returnValue = '';
  dialog.querySelector('[value="cancel"]').onclick = () => dialog.close('cancel');
  return new Promise(resolve => {
    dialog.addEventListener('close', () => {
      const value = dialog.returnValue !== 'save' ? null : Array.isArray(initial) ? [field, ...extra].map(el => el.value) : field.value;
      extra.forEach(el => el.remove());
      input.value = ''; area.value = ''; resolve(value);
    }, {once:true});
    dialog.showModal();
    field.focus({preventScroll:true});
    field.setSelectionRange(field.value.length,field.value.length);
  });
}

export async function ask(label, initial, multiline) {
  return (await textInput(label,initial,multiline))?.trim();
}
