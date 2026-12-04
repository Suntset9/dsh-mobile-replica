const sameRoots = (a, b) => a.length === b.length && a.every((path, i) => path === b[i]);

// Paths belong to the remote computer. The browser may be running a different OS.
function folderName(path) {
  const parts = /^(?:[A-Za-z]:|\\\\)/.test(path) ? path.split(/[\\/]/) : path.split('/');
  return parts.filter(Boolean).at(-1) || path;
}

export function workspacePicker({ client, selected, updated, failed }) {
  const el = id => document.getElementById('workspace-' + id);
  const dialog = el('add'), fields = el('add-fields'), status = el('add-status'), retry = el('add-retry');
  const list = el('folders'), scroll = el('scroll'), crumbs = el('crumbs'), home = el('home'), more = el('more');
  const input = el('path'), name = el('folder-name'), edit = el('edit'), hidden = el('hidden');
  const add = el('use'), create = el('new-folder'), cancel = el('add-close');
  const ancestors = el('ancestors'), rootsPanel = el('roots'), selectedList = el('selected');
  const currentFolder = el('current'), currentCheck = el('current-check');
  let device, generation = 0, location, mode = 'browse', loading = false, writing = false, showHidden = false;
  let project, original = [], draft = [];
  const active = token => dialog.open && client.device === device && token === generation;

  function controls() {
    const ready = !!location && !loading && !writing;
    add.disabled = fields.hidden || loading || writing || mode !== 'browse' ||
      (project ? !draft.length || sameRoots(original, draft) : !location || !!location.roots);
    create.disabled = !ready || !!location?.roots;
    el('create-submit').disabled = !ready || !name.value.trim();
    cancel.disabled = writing;
    fields.inert = scroll.inert = rootsPanel.inert = writing;
    hidden.disabled = loading || !location;
    more.disabled = loading;
  }
  function access(allowed) {
    fields.hidden = scroll.hidden = create.hidden = add.hidden = !allowed;
    rootsPanel.hidden = !allowed || !project;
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
  function renderSelection() {
    el('roots-title').textContent = '已选目录（' + draft.length + '）';
    selectedList.replaceChildren(...draft.map((path, index) => {
      const row = document.createElement('li'), label = document.createElement('button');
      label.type = 'button'; label.className = 'selected-directory';
      label.setAttribute('aria-label', '浏览已选目录 ' + path);
      label.onclick = () => browse(path);
      const name = document.createElement('strong'), fullPath = document.createElement('small');
      name.textContent = folderName(path); fullPath.textContent = path;
      label.append(name, fullPath); row.append(label);
      function action(symbol, title, run, disabled = false) {
        const button = document.createElement('button');
        button.type = 'button'; button.textContent = symbol; button.title = title;
        button.setAttribute('aria-label', title + ' ' + path);
        button.disabled = disabled; button.onclick = run; row.append(button);
      }
      if (draft.length > 1) action('↑', '上移', () => {
        [draft[index - 1], draft[index]] = [path, draft[index - 1]];
        renderSelection();
        selectedList.children[index - 1]?.querySelector('button:not(.selected-directory):not(:disabled)')?.focus({preventScroll:true});
      }, index === 0);
      action('×', '移除', () => {
        toggleRoot(path, false);
        (selectedList.children[Math.min(index, draft.length - 1)]?.querySelector('button:last-child') || edit).focus({preventScroll:true});
      });
      return row;
    }));
    for (const check of list.querySelectorAll('input[type="checkbox"]')) check.checked = draft.includes(check.value);
    currentCheck.checked = !!location && draft.includes(location.path);
    controls();
  }
  function toggleRoot(path, checked) {
    if (writing || !project) return;
    if (checked && !draft.includes(path) && draft.length >= 32) {
      status.textContent = '一个项目最多可选 32 个目录';
    } else {
      if (checked && !draft.includes(path)) draft.push(path);
      if (!checked) draft = draft.filter(item => item !== path);
      status.textContent = draft.length ? '' : '请至少选择一个目录';
    }
    renderSelection();
  }
  currentCheck.onchange = () => {
    if (location && !location.roots) toggleRoot(location.path, currentCheck.checked);
  };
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
    if (!project) return button;
    button.setAttribute('aria-label', '打开 ' + folder.name);
    const row = document.createElement('div'), toggle = document.createElement('label'), check = document.createElement('input');
    row.className = 'directory-option'; toggle.className = 'directory-toggle';
    check.type = 'checkbox'; check.value = folder.path; check.checked = draft.includes(folder.path);
    check.setAttribute('aria-label', '选择 ' + folder.path);
    check.onchange = () => toggleRoot(folder.path, check.checked);
    toggle.append(check); row.append(toggle, button); return row;
  }
  async function browse(path = '/', { after, hiddenFiles = showHidden, created = false, initial = false } = {}) {
    if (writing) return;
    hideAncestors();
    const token = ++generation;
    loading = true; controls(); retry.hidden = true;
    status.textContent = '正在读取文件夹…';
    try {
      const result = await client.call('workspace/directories', { path, after, showHidden: hiddenFiles });
      if (!active(token)) return;
      location = result; showHidden = hiddenFiles;
      currentFolder.hidden = !project || !!result.roots;
      currentCheck.checked = !!project && draft.includes(result.path);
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
        if (initial && path !== '/' && [400,403,404].includes(error.status) && !error.message.includes('这台手机')) return browse('/');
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
      if (project) {
        const items = (await client.workspaces()).items;
        if (!active(token)) return;
        const latest = items.find(item => item.id === project.id && item.nativeProject);
        if (!latest) throw Object.assign(new Error('此项目已移除，请关闭后重新选择'), {status:404});
        original = [...latest.roots]; draft = [...original]; renderSelection();
      }
      access(true);
      // Open alongside the first root so sibling repositories can be selected in one visit.
      await browse(project && original[0] ? original[0] + '/..' : '/', {initial:true});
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
    if (add.disabled || client.device !== device) return;
    const token = ++generation;
    writing = true; controls(); status.textContent = project ? '正在保存项目目录…' : '正在登记工作区…';
    try {
      if (project) {
        const items = (await client.workspaces()).items;
        if (!active(token)) return;
        const latest = items.find(item => item.id === project.id && item.nativeProject);
        if (!latest) throw Object.assign(new Error('此项目已移除，请关闭后重新选择'), {status:404});
        if (!sameRoots(latest.roots, draft)) {
          if (!sameRoots(latest.roots, original)) {
            original = [...latest.roots]; draft = [...original]; renderSelection();
            status.textContent = '另一端修改了项目，已载入最新目录。请重新选择后保存。'; return;
          }
          await client.call('codex/project-roots', {workspaceId:project.id, roots:[...draft], expectedRoots:[...original]});
        }
        if (!active(token)) return;
        await updated(project.id);
      } else {
        const result = await client.call('workspace/register', { path:location.path });
        if (!active(token)) return;
        await selected(result.workspace, result.created);
      }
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
  return (editProject) => {
    if (dialog.open) return;
    project = editProject; original = []; draft = [];
    const codex = client.engine === 'codex';
    el('add-title').textContent = project ? '编辑项目目录 · ' + project.name : codex ? '选择新项目的目录' : '选择工作区目录';
    add.textContent = project ? '保存' : codex ? '添加项目' : '添加工作区';
    device = client.device; location = null; showHidden = loading = writing = false;
    access(false); currentFolder.hidden = true; selectedList.replaceChildren();
    list.replaceChildren(); crumbs.replaceChildren(); more.hidden = home.hidden = el('empty').hidden = true;
    hidden.setAttribute('aria-pressed','false'); setMode('browse',false);
    dialog.showModal(); return checkAccess();
  };
}
