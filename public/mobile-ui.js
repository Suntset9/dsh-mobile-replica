// Keep the reader's place while history, streamed Markdown or an image changes height.
export function messageScroll(thread, latest) {
  let following = true;
  const remaining = () => thread.scrollHeight - thread.clientHeight - thread.scrollTop;
  function indicate() {
    latest.hidden = following || remaining() < Math.max(96, thread.clientHeight / 4);
  }
  function update() {
    if (following) thread.scrollTop = thread.scrollHeight;
    indicate();
  }
  function toLatest() { following = true; update(); }
  thread.addEventListener('scroll', () => {
    following = remaining() < 36;
    indicate();
  }, { passive: true });
  latest.onclick = () => { toLatest(); thread.focus({ preventScroll: true }); };
  const observer = new ResizeObserver(update);
  for (const el of [thread, ...thread.children]) observer.observe(el);
  return { update, toLatest, hold() { following = false; }, reset() { following = true; latest.hidden = true; } };
}

// The visual viewport shrinks above the iOS keyboard. Preserve normal pinch zoom and safe areas.
export function composeViewport(chat, input, fit) {
  const viewport = window.visualViewport;
  if (!viewport) return;
  let frame = 0;
  function resize() {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      const field = document.activeElement;
      const editing = field === input || (field?.matches('input:not([type=range]),textarea') && field.closest('dialog[open]'));
      const root = document.documentElement;
      const normalScale = Math.abs(viewport.scale - 1) < .02;
      if (editing && normalScale) {
        root.style.setProperty('--keyboard-height', Math.round(viewport.height) + 'px');
        root.style.setProperty('--keyboard-top', Math.max(0, Math.round(viewport.offsetTop)) + 'px');
      } else {
        root.style.removeProperty('--keyboard-height'); root.style.removeProperty('--keyboard-top');
      }
      root.classList.toggle('keyboard-open', Boolean(editing && normalScale && root.clientHeight - viewport.height > 100));
      if (!chat.hidden) fit();
    });
  }
  viewport.addEventListener('resize', resize);
  viewport.addEventListener('scroll', resize);
  window.addEventListener('pageshow', resize);
  window.addEventListener('resize', resize);
  document.addEventListener('focusin', resize);
  document.addEventListener('focusout', resize);
  resize();
}

export function actionSheet(dialog, title, list, back, close, failed) {
  let frames = [], revision = 0;
  async function whileCurrent(request) {
    const screen = revision;
    const result = await request;
    if (screen !== revision) throw new DOMException('已离开面板', 'AbortError');
    return result;
  }
  function dismiss() {
    revision++; frames = [];
    dialog.close();
  }
  function draw(frame) {
    revision++;
    title.textContent = frame.title;
    back.hidden = frames.length < 2;
    list.replaceChildren();
    let group;
    for (const [index, item] of frame.items.entries()) {
      if (item.group && item.group !== group) {
        const heading = document.createElement('h3');
        heading.className = 'sheet-group'; heading.textContent = item.group;
        list.append(heading);
      }
      group = item.group;
      const button = document.createElement('button');
      button.type = 'button'; button.className = 'sheet-item';
      if (typeof item.selected === 'boolean') button.setAttribute('aria-pressed', String(item.selected));
      const label = document.createElement('span');
      label.className = 'label'; label.textContent = item.label; button.append(label);
      if (item.hint) {
        const hint = document.createElement('em');
        hint.textContent = item.hint; button.append(hint);
      }
      button.onclick = async () => {
        if (frame.waiting) return;
        frame.selected = index; frame.scroll = list.scrollTop;
        frame.waiting = true;
        button.setAttribute('aria-busy', 'true');
        if (item.leave) dismiss();
        try {
          await item.run?.();
          if (frames.at(-1) === frame) dismiss();
        } catch (error) {
          await failed(error);
        } finally {
          frame.waiting = false; button.removeAttribute('aria-busy');
        }
      };
      list.append(button);
    }
    if (!frame.items.length) {
      const hint = document.createElement('p');
      hint.className = 'hint'; hint.textContent = '暂无内容'; list.append(hint);
    }
    if (!dialog.open) dialog.showModal();
    if (frame.selected !== undefined) list.querySelectorAll('button')[frame.selected]?.focus({ preventScroll: true });
    else title.focus({ preventScroll: true });
    list.scrollTop = frame.scroll || 0;
  }
  function previous() {
    if (frames.length < 2) { dismiss(); return; }
    frames.pop(); draw(frames.at(-1));
  }
  back.onclick = previous;
  close.onclick = dismiss;
  dialog.addEventListener('cancel', event => { event.preventDefault(); previous(); });
  dialog.addEventListener('click', event => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    if (event.clientY < rect.top || event.clientX < rect.left || event.clientX > rect.right) dismiss();
  });
  dialog.addEventListener('close', () => {
    if (!dialog.open && frames.length) { revision++; frames = []; }
  });
  function show(heading, items) {
    if (!dialog.open) frames = [];
    const frame = { title: heading, items };
    if (frames.at(-1)?.title === heading) frames.pop();
    frames.push(frame); draw(frame);
  }
  return { show, whileCurrent, dismiss };
}

// Reserve the outermost edge for iOS and let tables, code and controls handle their own touches.
export function drawerSwipe(thread, drawer, open) {
  // Native dialogs deliver backdrop events to the dialog itself, including on iOS.
  function onBackdrop(event) {
    if (event.target !== drawer) return false;
    const rect = drawer.getBoundingClientRect();
    return event.clientX < rect.left || event.clientX >= rect.right ||
      event.clientY < rect.top || event.clientY >= rect.bottom;
  }
  let press;
  drawer.addEventListener('pointerdown', event => {
    press = event.isPrimary && event.button === 0 && onBackdrop(event)
      ? { x: event.clientX, y: event.clientY } : null;
  });
  drawer.addEventListener('pointercancel', () => { press = null; });
  drawer.addEventListener('close', () => { press = null; });
  drawer.addEventListener('click', event => {
    const start = press;
    press = null;
    if (start && onBackdrop(event) && Math.hypot(event.clientX - start.x, event.clientY - start.y) <= 10)
      drawer.close();
  });
  function bind(surface, direction, act) {
    let start;
    surface.addEventListener('touchstart', event => {
      start = null;
      if (document.body.hasAttribute('data-docked') || !(navigator.standalone || matchMedia('(display-mode: standalone)').matches) || event.touches.length !== 1) return;
      if (document.querySelector('dialog[open]:not(#drawer)') || document.activeElement?.matches('input,textarea') ||
          (window.visualViewport?.scale || 1) > 1.02) return;
      const selection = getSelection();
      if (event.target.closest('button,input,textarea,summary,a,pre,table,[contenteditable],.message-photos') || selection && !selection.isCollapsed) return;
      const { clientX: x, clientY: y, identifier } = event.touches[0], rect = surface.getBoundingClientRect();
      const edge = direction === 1 ? x - rect.left : rect.right - x;
      if (edge >= 12 && edge <= 48) start = { x, y, identifier };
    }, { passive: true });
    surface.addEventListener('touchmove', event => {
      if (!start) return;
      const point = event.touches[0];
      if (event.touches.length !== 1 || point.identifier !== start.identifier) { start = null; return; }
      const dx = (point.clientX - start.x) * direction, dy = Math.abs(point.clientY - start.y);
      if ((dy > 12 && dy > dx) || dx < -12) start = null;
    }, { passive: true });
    surface.addEventListener('touchend', event => {
      if (!start) return;
      const from = start; start = null;
      if (event.touches.length || event.changedTouches.length !== 1) return;
      const end = event.changedTouches[0], dx = (end.clientX - from.x) * direction, dy = Math.abs(end.clientY - from.y);
      if (end.identifier === from.identifier && dx >= 64 && dx > 1.8 * dy) act();
    }, { passive: true });
    surface.addEventListener('touchcancel', () => { start = null; }, { passive: true });
  }
  bind(thread, 1, open); bind(drawer, -1, () => drawer.close());
}

// Keep the image element's own rectangle tight. The letterbox belongs to the dismissible background.
export function imageViewer(dialog, image, thread) {
  let anchor, place, start, touchMoved = false;
  function close() { if (dialog.open) dialog.close(); }
  function show(url, trigger) {
    anchor = trigger; place = thread.scrollHeight - thread.scrollTop - thread.clientHeight > 36 ? thread.scrollTop : null;
    start = null; touchMoved = false; image.src = url;
    if (!dialog.open) dialog.showModal();
    dialog.focus({preventScroll:true});
  }
  dialog.querySelector('#viewer-close').onclick = close;
  dialog.addEventListener('cancel', event => { event.preventDefault(); close(); });
  dialog.addEventListener('click', event => {
    if (event.target === dialog && !touchMoved) close();
  });
  dialog.addEventListener('touchstart', event => {
    touchMoved = event.touches.length > 1;
    start = !touchMoved && (window.visualViewport?.scale || 1) <= 1.02 ? event.touches[0] : null;
  }, { passive:true });
  dialog.addEventListener('touchmove', event => {
    if(event.touches.length !== 1) { start=null;touchMoved=true;return; }
    if(start && (Math.abs(start.clientX-event.touches[0].clientX)>8 || Math.abs(start.clientY-event.touches[0].clientY)>8)) touchMoved=true;
  }, { passive:true });
  dialog.addEventListener('touchend', event => {
    const end=event.changedTouches[0], from=start;start=null;
    if (!from || !end || event.touches.length || (window.visualViewport?.scale || 1)>1.02) return;
    const dx=Math.abs(end.clientX-from.clientX),dy=end.clientY-from.clientY;
    if (dy>88 && dy>2*dx) close();
  }, { passive:true });
  dialog.addEventListener('touchcancel',()=>{start=null;touchMoved=true;});
  dialog.addEventListener('close', () => {
    if(dialog.open) return;
    image.removeAttribute('src');
    if(anchor?.isConnected) { anchor.focus({preventScroll:true}); if(place!==null)thread.scrollTop=place; }
    anchor=null;place=null;
  });
  return { show, close };
}
