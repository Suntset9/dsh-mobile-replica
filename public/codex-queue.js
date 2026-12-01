import { textInput } from './text-input.js';

const mounts = new WeakMap();
const paths = {
  queue: 'M4 4v13a2 2 0 0 0 2 2h12m-4-4 4 4-4 4M9 6h10M9 10h7',
  guide: 'M4 5v5a4 4 0 0 0 4 4h12m-5-5 5 5-5 5',
  remove: 'M4 7h16M9 7V4h6v3m-9 0 1 13h10l1-13M10 10v7m4-7v7',
  edit: 'm14 5 5 5M4 20l5-1L20 8a2 2 0 0 0-5-5L4 14z',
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
function queueRow(item, change, neighbors, expanded, take,extra) {
  const row = document.createElement('div');
  const bar = document.createElement('div');
  bar.className = 'cq-bar';
  const preview = document.createElement('span');
  preview.className = 'cq-preview';
  preview.textContent = item.text || '附件';
  bar.append(icon('queue'),preview);
  const details = document.createElement('div');
  details.className = 'cq-details'; details.hidden = !expanded;
  const full = document.createElement('p');
  full.textContent = preview.textContent;
  if (item.pendingGuide) {
    const pending = document.createElement('p');
    pending.textContent = '正在核对这条引导的投递结果';
    details.append(pending);
  }
  let working = false;
  const run = async action => {
    if (working || (!row.isConnected && action.kind !== 'edit')) return;
    working = true;
    const controls = [...row.querySelectorAll('button')];
    controls.forEach(b => b.disabled = true);
    try { await change(item.id,{...action,revision:item.revision}); }
    finally { working = false; controls.forEach(b => b.disabled = false); }
  };
  if (!item.readOnly) {
    if (item.target === 'next-turn') {
      const label = item.turnId ? '引导' : '立即发送';
      const guide = button(label,'guide',label);
      guide.onclick = () => run({kind:'steer',turnId:item.turnId});
      bar.append(guide);
    }
    const remove = button('撤回排队消息','remove');
    remove.onclick = () => run({kind:'remove'});
    bar.append(remove);
    if (!item.pendingGuide && (item.editParts || !item.hasAttachments)) {
      const edit = button('编辑消息','edit','编辑消息');
      edit.onclick = take ? () => take(item) : async () => {
        const original = item.editParts || [item.text];
        const values = await textInput('编辑消息',original,true);
        if (values && values.some((value,i) => value !== original[i])) {
          await run({kind:'edit',content:values.map(text => ({type:'text',text}))});
        }
      };
      details.append(edit);
    }
    if(extra && !item.pendingGuide) {
      const side=button('在侧边聊天中打开',null,'在侧边聊天中打开');
      side.onclick=()=>extra.side(item);details.append(side);
      const mode=button('更改排队方式',null,'更改排队方式');mode.onclick=extra.mode;details.append(mode);
    }
    for (const [index, neighbor] of neighbors.entries()) {
      if (!neighbor || neighbor.pendingGuide || item.pendingGuide) continue;
      const label = index === 0 ? '上移' : '下移';
      const move = button(label, null, label);
      move.onclick = () => run({kind:'move', offset:index === 0 ? -1 : 1, neighbor:neighbor.id});
      details.append(move);
    }
  }
  details.append(full);
  const more = button('排队消息详情','more');
  more.setAttribute('aria-expanded',String(expanded));
  more.onclick = () => { details.hidden = !details.hidden; more.setAttribute('aria-expanded',String(!details.hidden)); };
  bar.append(more);
  row.append(bar,details);
  return row;
}

export function renderCodexQueue(container, items, change, take,extra) {
  let mount = mounts.get(container);
  if (!items.length || !items.every(item => item.engine === 'codex')) {
    if (mount) {
      mount.anchor.replaceWith(container);
      container.classList.remove('codex-queue'); container.removeAttribute('aria-label');
      mounts.delete(container);
    }
    return false;
  }
  if (!mount) {
    const sheet = new URL('./codex-queue.css',import.meta.url).href;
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
    const signature = JSON.stringify([item, !!extra, !!take, neighbors.map(n => n && [n.id, n.pendingGuide])]);
    if (!entry || entry.signature !== signature) {
      const expanded = entry?.node.querySelector('[aria-expanded]')?.getAttribute('aria-expanded') === 'true';
      const node = queueRow(item,change,neighbors,expanded,take,extra);
      entry?.node.replaceWith(node);
      entry = {node,signature};
    }
    if (container.children[position] !== entry.node) container.insertBefore(entry.node,container.children[position] || null);
    next.set(item.id,entry);
  }
  for (const [id,entry] of mount.rows) if (!next.has(id)) entry.node.remove();
  mount.rows = next;
  return true;
}
