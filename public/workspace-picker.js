// This sheet browses the paired Mac. Registration is a separate, explicit action.
export function workspacePicker({ client, selected, failed }) {
  const el = id => document.getElementById('workspace-' + id);
  const dialog = el('add'), fields = el('add-fields'), status = el('add-status'), retry = el('add-retry');
  const list = el('folders'), scroll = el('scroll'), crumbs = el('crumbs'), home = el('home'), more = el('more');
  const input = el('path'), name = el('folder-name'), edit = el('edit'), hidden = el('hidden');
  const add = el('use'), create = el('new-folder'), cancel = el('add-close');
  const ancestors = el('ancestors');
  let device, generation = 0, location, mode = 'browse', loading = false, writing = false, showHidden = false;
  const active = token => dialog.open && client.device === device && token === generation;

  function controls() {
    const ready = !!location && !loading && !writing;
    add.disabled = !ready || !!location?.roots || mode !== 'browse';
    create.disabled = !ready || !!location?.roots;
    el('create-submit').disabled = !ready || !name.value.trim();
    cancel.disabled = writing;
    fields.inert = scroll.inert = writing;
    hidden.disabled = loading || !location;
    more.disabled = loading;
  }
  function access(allowed) {
    fields.hidden = scroll.hidden = create.hidden = add.hidden = !allowed;
    dialog.toggleAttribute('data-browse', allowed);
  }
  function setMode(next, focus = true) {
    hideAncestors();
    mode = next;
    el('location').hidden = next !== 'path';
    el('create').hidden = next !== 'new';
    edit.setAttribute('aria-expanded', String(next === 'path'));
    create.textContent = next === 'new' ? '取消新建' : '新建文件夹';
    if (next === 'path') input.value = location?.path || '/';
    if (next === 'new') name.value = '';
    controls();
    if (focus && next !== 'browse') (next === 'path' ? input : name).focus({ preventScroll: true });
  }
  function showError(error) {
    if (error.status === 401) { dialog.close(); void failed(error); return; }
    if (error.status === 403 && error.message.includes('这台手机')) {
      access(false); retry.hidden = false;
      status.textContent = '在电脑的「手机网关 → 设备」将这台 iPhone 设为「完整管理」，然后点重试。';
    } else status.textContent = error.status ? error.message : '暂时连不上电脑，请检查连接后重试';
  }
  function hideAncestors() {
    ancestors.hidden = true;
    crumbs.querySelector('[aria-expanded]')?.setAttribute('aria-expanded','false');
  }
  function crumbButton(part) {
    const node = document.createElement('button');
    node.type = 'button'; node.textContent = part.name; node.title = part.path;
    node.onclick = () => browse(part.path);
    return node;
  }
  function breadcrumbs(result) {
    // Inside the user's home, keep the short familiar path. At home itself show the way back to /.
    const inHome = result.home && result.home !== '/' && result.path.startsWith(result.home + '/');
    let path = inHome ? result.home : '';
    const windows = result.platform === 'win32';
    const parts = [{ name: windows ? '此电脑' : inHome ? '主目录' : '根目录', path: path || '/' }];
    if (windows) parts.push(...(result.crumbs || []));
    else for (const part of result.path.slice(path.length).split('/').filter(Boolean)) {
      path += '/' + part;
      parts.push({ name: path === result.home ? '主目录' : part, path });
    }
    ancestors.hidden = true; ancestors.replaceChildren(); crumbs.replaceChildren();
    const visible = parts.length > 3 ? [parts[0], null, ...parts.slice(-2)] : parts;
    for (const [index, part] of visible.entries()) {
      let node;
      if (!part) {
        node = document.createElement('button'); node.type = 'button'; node.textContent = '…';
        node.setAttribute('aria-controls',ancestors.id); node.setAttribute('aria-expanded','false'); node.setAttribute('aria-label','更多上级目录');
        node.onclick = () => { ancestors.hidden = !ancestors.hidden; node.setAttribute('aria-expanded',String(!ancestors.hidden)); };
        ancestors.append(...parts.slice(1,-2).reverse().map(crumbButton));
      } else if (index === visible.length - 1) {
        node = document.createElement('span'); node.textContent = part.name; node.title = part.path;
        node.setAttribute('aria-current','location');
      } else node = crumbButton(part);
      if (index) {
        const sep = document.createElement('i');
        sep.className = 'directory-separator'; sep.setAttribute('aria-hidden','true'); crumbs.append(sep);
      }
      crumbs.append(node);
    }
  }
  function folderRow(folder) {
    const button = document.createElement('button'), icon = document.createElement('span'), label = document.createElement('span');
    button.type = 'button'; button.className = 'directory-row';
    icon.className = 'symbol folder-icon'; icon.setAttribute('aria-hidden', 'true');
    label.textContent = folder.name; button.append(icon, label);
    button.onclick = () => browse(folder.path);
    return button;
  }
  async function browse(path = '/', { after, hiddenFiles = showHidden, created = false } = {}) {
    if (writing) return;
    hideAncestors();
    const token = ++generation;
    loading = true; controls(); retry.hidden = true;
    status.textContent = '正在读取文件夹…';
    try {
      const result = await client.call('workspace/directories', { path, after, showHidden: hiddenFiles });
      if (!active(token)) return;
      location = result; showHidden = hiddenFiles;
      input.placeholder = result.platform === 'win32' ? 'D:\\Projects 或 \\\\服务器\\共享' : '/Users/… 或 ~/…';
      hidden.setAttribute('aria-pressed', String(showHidden));
      const rows = result.folders.map(folderRow);
      if (after) list.append(...rows);
      else {
        list.replaceChildren(...rows); scroll.scrollTop = 0;
        breadcrumbs(result);
        input.blur(); name.blur(); setMode('browse', false);
      }
      home.hidden = !(result.path === '/' && result.home && result.home !== '/');
      more.hidden = !result.next;
      el('empty').hidden = !!list.childElementCount || !home.hidden;
      status.textContent = '';
    } catch (error) {
      if (active(token)) {
        showError(error);
        if (created && dialog.open && !fields.hidden) status.textContent = '文件夹已创建。' + status.textContent;
        if (!location) retry.hidden = false;
      }
    } finally { if (active(token)) { loading = false; controls(); } }
  }
  async function checkAccess() {
    const token = ++generation;
    access(false); retry.hidden = true; status.textContent = '正在连接电脑…';
    try {
      const { tier } = await client.call('device/access');
      if (!active(token)) return;
      if (tier !== 'full') {
        showError({status:403, message:'这台手机没有此操作权限'}); return;
      }
      access(true); await browse('/');
    } catch (error) {
      if (active(token)) { showError(error); retry.hidden = false; }
    }
  }
  edit.onclick = () => {
    if (loading) { generation++; loading = false; }
    status.textContent = '';
    setMode(mode === 'path' ? 'browse' : 'path');
  };
  hidden.onclick = () => { if (location) void browse(location.path, {hiddenFiles:!showHidden}); };
  el('location').onsubmit = event => {
    event.preventDefault();
    if (input.value.trim()) void browse(input.value);
  };
  input.oninput = () => {
    if (loading) { generation++; loading = false; controls(); }
    status.textContent = '';
  };
  home.onclick = () => browse('~');
  more.onclick = () => { if (location?.next) void browse(location.path, {after:location.next}); };
  create.onclick = () => {
    if (!location || writing) return;
    status.textContent = ''; setMode(mode === 'new' ? 'browse' : 'new');
  };
  name.oninput = () => { status.textContent = ''; controls(); };
  el('create').onsubmit = async event => {
    event.preventDefault();
    if (writing || loading || !location || !name.value.trim()) return;
    const token = ++generation, parent = location.path;
    writing = true; controls(); status.textContent = '正在创建文件夹…';
    try {
      const folder = await client.call('workspace/create-directory', { path:parent, name:name.value });
      if (!active(token)) return;
      writing = false; setMode('browse', false);
      await browse(folder.path, {created:true});
    } catch (error) { if (active(token)) showError(error); }
    finally { if (active(token)) { writing = false; controls(); } }
  };
  add.onclick = async () => {
    if (add.disabled || !location || client.device !== device) return;
    const token = ++generation;
    writing = true; controls(); status.textContent = '正在登记工作区…';
    try {
      const result = await client.call('workspace/register', { path:location.path });
      if (!active(token)) return;
      await selected(result.workspace, result.created);
      if (active(token)) dialog.close();
    } catch (error) { if (active(token)) showError(error); }
    finally { if (active(token)) { writing = false; controls(); } }
  };
  retry.onclick = checkAccess;
  cancel.onclick = () => dialog.close();
  dialog.oncancel = event => {
    if (writing) { event.preventDefault(); return; }
    if (!ancestors.hidden) { event.preventDefault(); hideAncestors(); crumbs.querySelector('[aria-controls]')?.focus(); return; }
    if (mode !== 'browse') {
      event.preventDefault(); generation++; loading = false; status.textContent = '';
      const trigger = mode === 'path' ? edit : create;
      setMode('browse', false); trigger.focus({ preventScroll:true });
    }
  };
  dialog.addEventListener('click', event => {
    if (!ancestors.hidden && !ancestors.contains(event.target) && !crumbs.contains(event.target)) hideAncestors();
  });
  dialog.onclose = () => { if (!dialog.open) generation++; };
  return () => {
    if (dialog.open) return;
    device = client.device; location = null; showHidden = loading = writing = false;
    list.replaceChildren(); crumbs.replaceChildren(); more.hidden = home.hidden = el('empty').hidden = true;
    hidden.setAttribute('aria-pressed','false'); setMode('browse',false);
    dialog.showModal(); return checkAccess();
  };
}
