// The native range exposes real DSH steps to the keyboard and assistive technology.
// Pointer movement paints a continuous position, independently of the selected step.
export function effortSlider(card, reset, commit) {
  const track = card.querySelector('#effort-track');
  const travel = track.querySelector('.effort-travel'), thumb = track.querySelector('.effort-thumb');
  const input = track.querySelector('input'), ticks = track.querySelector('#effort-ticks');
  const title = card.querySelector('#effort-current');
  let levels = [], modelKey, defaultId, settled = 0, shown = -1, drag, frame = 0;
  const fraction = index => index / Math.max(1, levels.length - 1);

  function paint(position) {
    track.style.setProperty('--effort-position', position * 100 + '%');
    const index = Math.round(position * Math.max(0, levels.length - 1));
    if (index === shown) return;
    shown = index;
    const level = levels[index], name = level?.name || level?.id || '无可调等级';
    input.value = index;
    input.setAttribute('aria-valuetext', name);
    title.textContent = name;
    card.toggleAttribute('data-peak', levels.length > 1 && index === levels.length - 1);
    reset.hidden = levels.length < 2 || !levels.some(l => l.id === defaultId);
    reset.disabled = reset.hidden || level?.id === defaultId;
  }
  function snap(index, save) {
    const changed = index !== settled;
    settled = index;
    track.setAttribute('data-snap', '');
    paint(fraction(index));
    if (save && changed) commit(levels[index].id);
  }
  function endDrag() {
    if (!drag) return;
    const id = drag.id;
    drag = null;
    cancelAnimationFrame(frame); frame = 0;
    if (track.hasPointerCapture(id)) track.releasePointerCapture(id);
  }
  function cancel() {
    if (!drag) return;
    endDrag();
    snap(settled, false);
  }
  function configure(key, options, activeId, fallback) {
    const active = Math.max(0, options.findIndex(level => level.id === (activeId || fallback)));
    const sameScale = key === modelKey && options.length === levels.length &&
      options.every((level, i) => level.id === levels[i].id && level.name === levels[i].name);
    if (sameScale && active === settled && fallback === defaultId) return;
    cancel();
    modelKey = key; levels = options; defaultId = fallback; settled = active; shown = -1;
    if (!sameScale) {
      track.removeAttribute('data-snap');
      ticks.replaceChildren(...levels.map(() => document.createElement('i')));
    }
    input.max = Math.max(0, levels.length - 1);
    input.disabled = track.hidden = levels.length < 2;
    paint(fraction(settled));
  }
  function position(x) {
    return Math.max(0, Math.min(1, (x - drag.left - drag.offset) / drag.width));
  }
  track.addEventListener('pointerdown', event => {
    if (drag || input.disabled || !event.isPrimary || event.button !== 0) return;
    const bounds = travel.getBoundingClientRect(), knob = thumb.getBoundingClientRect();
    if (!bounds.width) return;
    const center = knob.left + knob.width / 2;
    const offset = Math.abs(event.clientX - center) <= knob.width / 2 ? event.clientX - center : 0;
    drag = { id: event.pointerId, left: bounds.left, width: bounds.width, offset, position: 0 };
    track.removeAttribute('data-snap');
    track.setPointerCapture(event.pointerId);
    input.focus({ preventScroll: true });
    drag.position = position(event.clientX);
    paint(drag.position);
    event.preventDefault();
  });
  track.addEventListener('pointermove', event => {
    if (event.pointerId !== drag?.id) return;
    drag.position = position(event.clientX);
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; if (drag) paint(drag.position); });
  });
  track.addEventListener('pointerup', event => {
    if (event.pointerId !== drag?.id) return;
    const point = position(event.clientX);
    endDrag();
    paint(point);
    snap(Math.round(point * (levels.length - 1)), true);
  });
  for (const type of ['pointercancel', 'lostpointercapture']) {
    track.addEventListener(type, event => { if (event.pointerId === drag?.id) cancel(); });
  }
  // Abandon the first contact if a second finger starts a different gesture.
  window.addEventListener('pointerdown', event => {
    if (drag && event.pointerType === 'touch' && event.pointerId !== drag.id) cancel();
  }, true);
  window.addEventListener('blur', cancel);
  input.addEventListener('input', () => {
    if (!drag) { track.setAttribute('data-snap', ''); paint(fraction(Number(input.value))); }
  });
  input.addEventListener('change', () => { if (!drag) snap(Number(input.value), true); });
  reset.addEventListener('click', () => {
    cancel();
    const index = levels.findIndex(level => level.id === defaultId);
    if (index >= 0) snap(index, true);
  });
  return { configure, cancel };
}
