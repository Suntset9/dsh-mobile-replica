export function textInput(label, initial = '', multiline = false) {
  const dialog = document.getElementById('text-entry');
  const input = dialog.querySelector('input'), area = dialog.querySelector('textarea');
  const field = multiline ? area : input;
  input.hidden = multiline; area.hidden = !multiline;
  dialog.querySelector('label').htmlFor = field.id;
  dialog.querySelector('label').textContent = label;
  field.value = String(initial ?? '');
  dialog.returnValue = '';
  dialog.querySelector('[value="cancel"]').onclick = () => dialog.close('cancel');
  return new Promise(resolve => {
    dialog.addEventListener('close', () => {
      const value = dialog.returnValue === 'save' ? field.value : null;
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
