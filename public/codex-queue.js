import { textInput } from './text-input.js';

const mounts = new WeakMap();
const paths = {
  queue: 'M4 4v13a2 2 0 0 0 2 2h12m-4-4 4 4-4 4M9 6h10M9 10h7',
  guide: 'M4 5v5a4 4 0 0 0 4 4h12m-5-5 5 5-5 5',
  remove: 'M4 7h16M9 7V4h6v3m-9 0 1 13h10l1-13M10 10v7m4-7v7',
  edit: 'm14 5 5 5M4 20l5-1L20 8a2 2 0 0 0-5-5L4 14z',
  side: 'M20 11a8 8 0 0 1-8 8H8l-5 3 1.5-6A8 8 0 1 1 20 11zM12 7v8m-4-4h8',
  more: 'M5 12h.1m6.8 0h.1m6.8 0h.1',
};
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('viewBox','0 0 24 24');
  svg.setAttribute('aria-hidden','true');
  const path = document.createElementNS(svg.namespaceURI,'path');
  path.setAttribute('d',paths[name]);
  svg.append(path);
  return svg;
}
function button(label, symbol, text) {
  const b = document.createElement('button');
  b.type = 'button';
  b.title = label; b.setAttribute('aria-label',label);
  if (symbol) b.append(icon(symbol));
  if (text) b.append(text);
  return b;
}
// Keep the popup above the composer and outside the scrolling row's clipping area.
function openMenu(mount, anchor, actions) {
  const same = mount.menu?.anchor === anchor;
  mount.menu?.close(false);
  if (same) return;
  const menu = document.createElement('div'), events = new AbortController();
  menu.className = 'cq-menu';
  menu.setAttribute('role','menu');
  menu.setAttribute('aria-label',anchor.getAttribute('aria-label'));
  const nativePopover = typeof menu.showPopover === 'function';
  if (nativePopover) menu.popover = 'manual';
  function close(restore = true) {
    events.abort();
    resize.disconnect();
    mount.menu = null;
    menu.remove();
    anchor.setAttribute('aria-expanded','false');
    if (restore && anchor.isConnected) anchor.focus({preventScroll:true});
  }
  for (const [label,symbol,run] of actions) {
    const choice = button(label,symbol,label);
    choice.setAttribute('role','menuitem');
    choice.onclick = () => { close(); void run(); };
    menu.append(choice);
  }
  document.body.append(menu);
  if (nativePopover) menu.showPopover();
  mount.menu = {anchor,close};
  anchor.setAttribute('aria-expanded','true');
  const viewport = window.visualViewport;
  function position() {
    const rect = anchor.getBoundingClientRect();
    const left = (viewport?.offsetLeft || 0) + 8, top = (viewport?.offsetTop || 0) + 8;
    const right = left + (viewport?.width || innerWidth) - 16, bottom = top + (viewport?.height || innerHeight) - 16;
    menu.style.maxHeight = Math.max(44, Math.max(bottom - rect.bottom, rect.top - top) - 4) + 'px';
    const box = menu.getBoundingClientRect();
    menu.style.left = Math.max(left,Math.min(rect.right,right) - box.width) + 'px';
    menu.style.top = (rect.bottom + 4 + box.height <= bottom ? rect.bottom + 4 : Math.max(top,rect.top - box.height - 4)) + 'px';
  }
  const options = {signal:events.signal};
  const outside = e => { if (!anchor.contains(e.target) && !menu.contains(e.target)) close(false); };
  document.addEventListener('pointerdown',outside,{...options,capture:true});
  // Docking the sidebar on a wider screen briefly focuses its first button.
  // Check where focus settled after the drawer has returned it to the menu.
  document.addEventListener('focusin',() => queueMicrotask(() => {
    if (!events.signal.aborted) outside({target:document.activeElement});
  }),options);
  document.addEventListener('keydown',e => {
    if (e.key === 'Escape') { e.preventDefault(); close(); return; }
    const entries = [...menu.children], index = entries.indexOf(document.activeElement);
    if (index < 0 || !['ArrowDown','ArrowUp','Home','End'].includes(e.key)) return;
    e.preventDefault();
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? entries.length - 1 :
      (index + entries.length + (e.key === 'ArrowDown' ? 1 : -1)) % entries.length;
    entries[next].focus({preventScroll:true});
  },options);
  window.addEventListener('resize',position,options);
  document.addEventListener('scroll',position,{...options,capture:true});
  viewport?.addEventListener('resize',position,options);
  viewport?.addEventListener('scroll',position,options);
  const resize = new ResizeObserver(position);
  resize.observe(anchor.closest('.codex-queue'));
  position(); menu.firstElementChild.focus({preventScroll:true});
}

function queueRow(mount, item, change, neighbors, take, extra) {
  const row = document.createElement('div'), bar = document.createElement('div');
  bar.className = 'cq-bar'; row.append(bar);
  function menuButton(label, symbol, actions) {
    const trigger = button(label,symbol);
    trigger.setAttribute('aria-haspopup','menu'); trigger.setAttribute('aria-expanded','false');
    trigger.onclick = () => openMenu(mount,trigger,actions);
    return trigger;
  }
  let working = false;
  async function run(action) {
    if (working || !row.isConnected) return;
    working = true; bar.inert = true;
    try { await change(item.id,{...action,revision:item.revision}); }
    finally { working = false; bar.inert = false; }
  }
  const moves = [];
  if (!item.readOnly && !item.pendingGuide) neighbors.forEach((neighbor,index) => {
    if (neighbor && !neighbor.pendingGuide) moves.push([index ? '下移' : '上移',null,
      () => run({kind:'move',offset:index ? 1 : -1,neighbor:neighbor.id})]);
  });
  bar.append(moves.length ? menuButton('调整排队顺序','queue',moves) : icon('queue'));
  const preview = document.createElement('button');
  preview.type = 'button';
  preview.className = 'cq-preview'; preview.textContent = item.text || '附件';
  preview.title = preview.textContent;
  preview.setAttribute('aria-expanded','false');
  preview.onclick = () => preview.setAttribute('aria-expanded',String(preview.getAttribute('aria-expanded') !== 'true'));
  bar.append(preview);
  if (item.readOnly) return row;
  const label = item.target === 'next-turn' && !item.turnId ? '立即发送' : '引导';
  const guide = button(label,'guide',label);
  guide.disabled = item.target !== 'next-turn' || !!item.pendingGuide;
  if (guide.disabled) guide.title = item.pendingGuide ? '正在核对这条引导的投递结果' : '等待连接到正在回复的 Codex 窗口';
  guide.onclick = () => run({kind:'steer',turnId:item.turnId});
  const remove = button('撤回排队消息','remove');
  remove.onclick = () => run({kind:'remove'});
  bar.append(guide,remove);
  const actions = [];
  if (!item.pendingGuide && (item.editParts || !item.hasAttachments)) {
    actions.push(['编辑消息','edit', take ? () => take(item) : async () => {
      const original = item.editParts || [item.text];
      const values = await textInput('编辑消息',original,true);
      if (values && values.some((value,i) => value !== original[i])) {
        await run({kind:'edit',content:values.map(text => ({type:'text',text}))});
      }
    }]);
  }
  if (extra && !item.pendingGuide) {
    actions.push(['在侧边聊天中打开','side',() => extra.side(item)]);
    actions.push([extra.queuing ? '关闭排队' : '启用队列模式','queue',extra.toggleQueue]);
  }
  if (actions.length) bar.append(menuButton('排队消息详情','more',actions));
  return row;
}

export function renderCodexQueue(container, items, change, take,extra) {
  let mount = mounts.get(container);
  if (!items.length || !items.every(item => item.engine === 'codex')) {
    if (mount) {
      mount.menu?.close(false);
      mount.anchor.replaceWith(container);
      container.classList.remove('codex-queue'); container.removeAttribute('aria-label');
      mounts.delete(container);
    }
    return false;
  }
  if (!mount) {
    const sheet = new URL('./codex-queue.css?v=0.24.18',import.meta.url).href;
    if (!document.querySelector('link[data-codex-queue]')) {
      const link = document.createElement('link');
      link.rel = 'stylesheet'; link.href = sheet; link.dataset.codexQueue = '';
      document.head.append(link);
    }
    mount = {anchor:document.createComment('queue'),rows:new Map()};
    container.before(mount.anchor);
    document.getElementById('composer').before(container);
    container.replaceChildren(); container.classList.add('codex-queue');
    container.setAttribute('aria-label','排队消息');
    mounts.set(container,mount);
  }
  container.hidden = false;
  const next = new Map();
  for (const [position,item] of items.entries()) {
    let entry = mount.rows.get(item.id);
    const neighbors = item.allowReorder ? [items[position - 1], items[position + 1]] : [];
    const signature = JSON.stringify([item, extra?.queuing, !!take, neighbors.map(n => n && [n.id, n.pendingGuide])]);
    if (!entry || entry.signature !== signature) {
      if (entry?.node.contains(mount.menu?.anchor || null)) mount.menu?.close(false);
      const node = queueRow(mount,item,change,neighbors,take,extra);
      entry?.node.replaceWith(node);
      entry = {node,signature};
    }
    if (container.children[position] !== entry.node) container.insertBefore(entry.node,container.children[position] || null);
    next.set(item.id,entry);
  }
  for (const [id,entry] of mount.rows) if (!next.has(id)) {
    if (entry.node.contains(mount.menu?.anchor || null)) mount.menu?.close(false);
    entry.node.remove();
  }
  mount.rows = next;
  return true;
}
