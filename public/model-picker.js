import { effortSlider } from './effort-slider.js?v=0.17.0';

export function modelPicker({ read, current, cached, apply, providerOptions, hasProviderOptions }) {
  const el = id => document.getElementById(id);
  const anchor = el('model-chip'), panel = el('model-panel');
  const card = el('effort-card'), options = el('model-options'), modelButton = el('effort-model');
  const search = el('model-search'), list = el('model-list'), back = el('model-back'), status = el('model-panel-note');
  const extras=el('provider-options');
  extras.onclick=()=>{const provider=selected?.provider;close();providerOptions?.(provider);};
  const reset = el('effort-reset');
  const slider = effortSlider(card, reset, reasoningEffort => {
    if (selected) void save({ provider: selected.provider, model: selected.model, reasoningEffort }, 'effort');
  });
  let generation = 0, revision = 0, target, catalog, selected, loading = false, pending = '';

  function position() {
    if (!panel.open) return;
    const viewport = window.visualViewport;
    const left = viewport?.offsetLeft || 0, top = viewport?.offsetTop || 0;
    const width = viewport?.width || innerWidth, height = viewport?.height || innerHeight;
    const edge = 10, rect = anchor.getBoundingClientRect(), compact = options.hidden;
    const bottomEdge = top + height - edge;
    const anchorTop = Math.min(rect.top - 7, bottomEdge);
    const bottom = anchorTop - top >= (compact ? 126 : 230) ? anchorTop : bottomEdge;
    panel.style.width = Math.min(compact ? 264 : 320, width - 2 * edge) + 'px';
    panel.style.maxHeight = Math.max(0, Math.min(460, bottom - top - edge)) + 'px';
    const box = panel.getBoundingClientRect();
    panel.style.left = Math.max(left + edge, Math.min(rect.right - box.width, left + width - box.width - edge)) + 'px';
    panel.style.top = Math.max(top + edge, bottom - box.height) + 'px';
  }
  function note(message) {
    status.textContent = message;
    status.hidden = !message;
  }
  function showSelected() {
    const checked = list.querySelector('[aria-pressed=true]');
    if (!checked) return;
    const row = checked.getBoundingClientRect(), bounds = list.getBoundingClientRect();
    if (row.top < bounds.top) list.scrollTop += row.top - bounds.top;
    if (row.bottom > bounds.bottom) list.scrollTop += row.bottom - bounds.bottom;
  }
  function option(parent, name, selection, checked) {
    const button = document.createElement('button');
    button.type = 'button'; button.textContent = name; button.disabled = pending === 'model';
    button.setAttribute('aria-pressed', String(checked));
    button.onclick = () => checked ? setView('effort') : void save(selection, 'model');
    parent.append(button);
  }
  function drawList() {
    if (options.hidden || !catalog) return;
    const content = document.createDocumentFragment();
    const query = search.value.trim().toLocaleLowerCase(), def = catalog.default;
    if (!query && def?.provider && def.model) option(content, '默认', def, false);
    for (const group of catalog.groups || []) {
      const provider = group.id || group.provider, name = group.name || group.title || provider;
      const matches = (group.models || []).filter(m => [name, m.name, m.id || m.model].join(' ').toLocaleLowerCase().includes(query));
      if (!matches.length) continue;
      const section = document.createElement('div'), heading = document.createElement('h3');
      heading.textContent = name;
      section.setAttribute('role', 'group'); section.setAttribute('aria-label', name); section.append(heading);
      for (const m of matches) {
        const id = m.id || m.model;
        option(section, m.name || id, { provider, model: id }, selected?.provider === provider && selected?.model === id);
      }
      content.append(section);
    }
    list.replaceChildren(content);
    note(list.childElementCount ? '' : '没有匹配的模型');
  }
  function setView(view, focus = true) {
    slider.cancel();
    const models = view === 'models';
    card.hidden = models; options.hidden = !models;
    panel.dataset.view = view;
    panel.setAttribute('aria-label', models ? '选择模型' : '思考等级');
    modelButton.setAttribute('aria-expanded', String(models));
    search.value = ''; note('');
    if (models) drawList();
    position();
    if (models) showSelected();
    if (focus) (models ? back : modelButton).focus({ preventScroll: true });
  }
  function display(data) {
    catalog = data;
    selected = data.current || data.default;
    extras.hidden=true;
    if(selected?.provider==='openai-codex') {
      const rev=generation;void hasProviderOptions?.(selected.provider).then(ok=>{if(generation===rev && panel.open && selected?.provider==='openai-codex'){extras.hidden=!ok;position();}}).catch(()=>{});
    }
    const group = data.groups?.find(g => (g.id || g.provider) === selected?.provider);
    const model = group?.models?.find(m => (m.id || m.model) === selected?.model);
    el('effort-model-name').textContent = model?.name || selected?.model || '选择模型';
    slider.configure(JSON.stringify([selected?.provider, selected?.model]), model?.reasoning?.efforts || [],
      selected?.reasoningEffort, model?.reasoning?.defaultEffort);
    modelButton.disabled = search.disabled = options.inert = false;
    // A native model update can arrive while a reader is typing in the model search.
    drawList();
  }
  function refresh(chat, data) {
    if (panel.open && chat === target && !loading && !pending) display(data);
  }
  async function save(selection, kind) {
    if (!catalog || target !== current() || pending === 'model') return;
    const opened = generation, edit = ++revision, chat = target;
    const active = () => opened === generation && edit === revision && chat === current();
    pending = kind;
    panel.setAttribute('aria-busy', 'true'); note('');
    if (kind === 'model') {
      options.inert = true;
      search.disabled = back.disabled = true;
      for (const button of list.querySelectorAll('button')) button.disabled = true;
    }
    try {
      const fresh = await apply(chat, selection);
      if (!active()) return;
      if (!fresh) throw new Error('请重新打开，核对当前会话设置');
      pending = ''; back.disabled = false;
      display(fresh);
      if (kind === 'model') setView('effort');
    } catch (error) {
      if (!active()) return;
      // A previous drag may already have reached DSH. Read back the last real value.
      let actual = catalog;
      try { actual = await read(chat); } catch {}
      if (!active()) return;
      pending = ''; back.disabled = false;
      display(actual);
      note(error.message || '保存失败，请重试');
    } finally {
      if (active()) { panel.removeAttribute('aria-busy'); position(); }
    }
  }
  function close() {
    generation++; slider.cancel();
    anchor.setAttribute('aria-expanded', 'false');
    if (panel.open) { panel.close(); anchor.focus({ preventScroll: true }); }
  }
  async function open() {
    const opened = ++generation, initialEdit = revision;
    target = current(); catalog = selected = null; loading = true; pending = '';
    panel.removeAttribute('aria-busy'); back.disabled = false;
    options.inert = false;
    modelButton.disabled = search.disabled = true;
    extras.hidden=true;
    el('effort-model-name').textContent = el('model-name').textContent || '选择模型';
    slider.configure(null, [], null, null);
    el('effort-current').textContent = el('effort-name').textContent || '思考等级';
    list.replaceChildren(); setView('effort', false);
    const snapshot = cached(target);
    if (snapshot) display(snapshot);
    if (!panel.open) panel.showModal();
    anchor.setAttribute('aria-expanded', 'true'); position(); panel.focus({ preventScroll: true });
    try {
      const data = await read(target);
      if (opened === generation && initialEdit === revision && target === current()) { display(data); position(); }
    } catch (error) {
      if (opened === generation && initialEdit === revision) { note(error.message || '暂时无法读取模型'); position(); }
    } finally {
      if (opened === generation) loading = false;
    }
  }
  modelButton.onclick = () => setView('models');
  reset.addEventListener('click', () => setView('effort'));
  back.onclick = () => setView('effort');
  el('effort-close').onclick = close;
  search.oninput = drawList;
  panel.addEventListener('cancel', event => {
    event.preventDefault();
    if (options.hidden || pending === 'model') close(); else setView('effort');
  });
  panel.addEventListener('click', event => {
    if (event.target !== panel) return;
    const r = panel.getBoundingClientRect();
    if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) close();
  });
  new ResizeObserver(position).observe(panel);
  window.visualViewport?.addEventListener('resize', position);
  window.visualViewport?.addEventListener('scroll', position);
  window.addEventListener('resize', position);
  return { open, close, refresh };
}
