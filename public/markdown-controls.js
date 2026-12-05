import { renderMarkdown } from './markdown.js?v=0.24.20';

// Keep the clipboard write inside the tap, including on iOS.
export function copyPlainText(text) {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text);
  const previous = document.activeElement;
  const selection = window.getSelection();
  const ranges = [];
  for (let i = 0; i < (selection?.rangeCount || 0); i++) ranges.push(selection.getRangeAt(i).cloneRange());
  const field = document.createElement('textarea');
  field.className = 'clipboard-buffer';
  field.readOnly = true;
  field.tabIndex = -1;
  field.value = text;
  (previous?.closest('dialog[open]') || document.body).append(field);
  try {
    field.focus({preventScroll:true});
    field.select();
    field.setSelectionRange(0, field.value.length);
    if (!document.execCommand('copy')) throw new Error('系统未允许复制，可长按文字使用系统复制');
  } finally {
    field.remove();
    previous?.focus?.({preventScroll:true});
    if (selection) {
      selection.removeAllRanges();
      for (const range of ranges) selection.addRange(range);
    }
  }
}

export function markdownView(root, notice) {
  const wrapped = new Map();
  const feedback = new WeakMap();
  function render(container, source, key, options) {
    container.dataset.markdownKey = key;
    container.innerHTML = renderMarkdown(source, wrapped.get(key), options);
  }
  function toggle(block, button) {
    const enabled = block.toggleAttribute('data-wrapped');
    button.setAttribute('aria-pressed', String(enabled));
    const key = block.closest('[data-markdown-key]')?.dataset.markdownKey;
    if (key === undefined) return;
    const index = Number(block.dataset.codeIndex), indices = wrapped.get(key) || new Set();
    if (enabled) indices.add(index);
    else indices.delete(index);
    if (indices.size) wrapped.set(key, indices);
    else wrapped.delete(key);
  }
  async function copy(block, button) {
    const code = block.querySelector('pre > code');
    if (!code) return;
    try {
      await copyPlainText(code.textContent);
    } catch {
      clearTimeout(feedback.get(button));
      delete button.dataset.copied;
      button.setAttribute('aria-label', '复制代码');
      const selection = window.getSelection(), range = document.createRange();
      if (selection && code.isConnected) {
        range.selectNodeContents(code);
        selection.removeAllRanges();
        selection.addRange(range);
      }
      notice('系统未允许直接复制，可长按代码使用系统复制');
      return;
    }
    notice('已复制代码');
    button.setAttribute('aria-label', '已复制代码');
    button.dataset.copied = '';
    clearTimeout(feedback.get(button));
    feedback.set(button, setTimeout(() => {
      delete button.dataset.copied;
      button.setAttribute('aria-label', '复制代码');
      feedback.delete(button);
    }, 1400));
  }
  root.addEventListener('click', event => {
    const button = event.target.closest?.('button[data-code-action]');
    const block = button?.closest('.md-code-block');
    if (!block || button.disabled) return;
    if (button.dataset.codeAction === 'wrap') toggle(block, button);
    else if (button.dataset.codeAction === 'copy') void copy(block, button);
  });
  function move(from, to) {
    if (wrapped.has(from)) wrapped.set(to, wrapped.get(from));
    wrapped.delete(from);
  }
  return { render, move, forget:key => wrapped.delete(key), clear:() => wrapped.clear() };
}
