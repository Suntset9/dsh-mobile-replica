export function referencePicker(input, box, read, owner) {
  let revision = 0,
    timer,
    index = -1,
    items = [];
  function close() {
    revision++;
    clearTimeout(timer);
    box.hidden = true;
    box.replaceChildren();
    input.removeAttribute('aria-activedescendant');
    index = -1;
    items = [];
  }
  function token() {
    if (input.selectionStart !== input.selectionEnd) return null;
    const end = input.selectionStart,
      match = /(?:^|\s)@([^\s@\[\]]{0,120})$/.exec(input.value.slice(0, end));
    return match ? { start: end - match[1].length - 1, end, query: match[1] } : null;
  }
  function choose(item, match) {
    input.setRangeText(item.insert + ' ', match.start, match.end, 'end');
    close();
    input.focus();
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }
  function search() {
    close();
    const match = token(),
      rev = revision,
      id = owner();
    if (!match || !navigator.onLine) return;
    timer = setTimeout(async () => {
      try {
        const result = await read(match.query);
        if (rev !== revision || owner() !== id || token()?.start !== match.start) return;
        for (const [label, rows] of [
          ['文件', result.files],
          ['会话', result.sessions],
        ]) {
          if (!rows?.length) continue;
          const group = document.createElement('div');
          group.className = 'ref-label';
          group.textContent = label;
          box.append(group);
          for (const item of rows.slice(0, 8)) {
            const b = document.createElement('button');
            b.type = 'button';
            b.id = 'ref-option-' + items.length;
            b.setAttribute('role', 'option');
            b.textContent = item.label;
            b.onpointerdown = (e) => e.preventDefault();
            b.onclick = () => choose(item, match);
            box.append(b);
            items.push({ b, item, match });
          }
        }
        box.hidden = !items.length;
      } catch {
        if (rev === revision) close();
      }
    }, 150);
  }
  input.addEventListener('input', (e) => {
    if (!e.isComposing) search();
    else close();
  });
  input.addEventListener('compositionend', search);
  input.addEventListener('click', search);
  input.addEventListener('blur', () =>
    setTimeout(() => {
      if (document.activeElement !== input && !box.contains(document.activeElement)) close();
    }, 120)
  );
  input.addEventListener('keydown', (e) => {
    if (box.hidden || e.isComposing) return;
    if (e.key === 'Escape') {
      close();
      return;
    }
    if (['ArrowDown', 'ArrowUp'].includes(e.key)) {
      e.preventDefault();
      index = (index + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      for (const [i, { b }] of items.entries()) b.setAttribute('aria-selected', String(index === i));
      input.setAttribute('aria-activedescendant', items[index].b.id);
      items[index].b.scrollIntoView({ block: 'nearest' });
    }
    if (e.key === 'Enter' && index >= 0 && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      choose(items[index].item, items[index].match);
    }
  });
  return { close };
}
