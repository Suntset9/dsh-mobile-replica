import {drawerSwipe} from './mobile-ui.js?v=0.24.5';

const $ = id => document.getElementById(id);
export const lineIcon = name => {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg'), use = document.createElementNS(ns, 'use');
  svg.setAttribute('class', 'line-icon'); svg.setAttribute('aria-hidden', 'true');
  use.setAttribute('href', '#i-' + name); svg.append(use); return svg;
};

export function relTime(at) {
  if (!at) return '';
  const ms = Date.now() - Number(at);
  if (ms < 60_000) return '刚刚';
  if (ms < 3_600_000) return Math.floor(ms / 60_000) + '分钟';
  if (ms < 86_400_000) return Math.floor(ms / 3_600_000) + '小时';
  return Math.floor(ms / 86_400_000) + '天';
}

export function setChatEngine(engine) {
  if (document.body.dataset.engine !== engine) {
    document.body.dataset.engine = engine;
    const author = engine === 'codex' ? 'Codex' : 'DSH';
    for (const name of document.querySelectorAll('[data-mobile-name]')) name.textContent = author + ' Mobile';
    for (const label of document.querySelectorAll('.speaker')) label.textContent = author;
  }
}

export function bindChatTheme(notice) {
  const THEMES = ['system', 'light', 'dark'];
  const THEME_NAME = { system: '跟随系统', light: '浅色', dark: '深色' };
  function applyTheme(value) {
    const mode = THEMES.includes(value) ? value : 'system';
    localStorage.setItem('replica-theme', mode);
    const dark = mode === 'dark'
      || (mode === 'system' && window.matchMedia?.('(prefers-color-scheme: dark)').matches);
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    document.documentElement.dataset.themeMode = mode;
    document.querySelector('meta[name="theme-color"]').content = dark ? '#151619' : '#ffffff';
    for (const button of document.querySelectorAll('[data-theme-control]')) {
      if (button.id === 'theme') button.replaceChildren(lineIcon(dark ? 'moon' : 'sun'));
      else button.textContent = '主题 · ' + THEME_NAME[mode];
      button.title = '主题 · ' + THEME_NAME[mode];
      button.setAttribute('aria-label', '主题：' + THEME_NAME[mode]);
    }
  }
  for (const button of document.querySelectorAll('[data-theme-control]')) button.onclick = () => {
    const now = document.documentElement.dataset.themeMode || 'system';
    applyTheme(THEMES[(THEMES.indexOf(now) + 1) % THEMES.length]);
    notice('主题：' + THEME_NAME[localStorage.getItem('replica-theme')]);
  };
  applyTheme(localStorage.getItem('replica-theme') || 'system');
  window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', () => {
    if ((document.documentElement.dataset.themeMode || 'system') === 'system') applyTheme('system');
  });
}

export function fitText() {
  const box = $('text');
  if (!box.clientWidth) return;
  box.style.height = 'auto';
  box.style.height = box.scrollHeight + 'px';
}

// On compact screens the drawer is modal. In a two-column layout the same
// element stays in the document so the transcript and composer remain usable.
export function chatSidebar(onOpen) {
  const drawer = $('drawer'), menu = $('menu');
  const wide = matchMedia('(min-width: 900px)');
  let enabled = false, collapsed = false;
  function paint() {
    const docked = wide.matches && drawer.open && !drawer.matches(':modal');
    document.body.toggleAttribute('data-docked', docked);
    menu.setAttribute('aria-expanded', String(drawer.open));
    menu.setAttribute('aria-label', docked ? '收起对话列表' : '对话列表');
    if (wide.matches) menu.removeAttribute('aria-haspopup');
    else menu.setAttribute('aria-haspopup', 'dialog');
  }
  function open(manual = true) {
    if (!enabled || drawer.open) return;
    if (wide.matches) {
      collapsed = false;
      const active = document.activeElement;
      drawer.show();
      if (active instanceof HTMLElement && active !== document.body) active.focus({preventScroll:true});
    } else drawer.showModal();
    paint();
    onOpen({manual});
  }
  function close() {
    if (!drawer.open) return;
    if (wide.matches) collapsed = true;
    drawer.close();
    paint();
    menu.focus({preventScroll:true});
  }
  function adapt() {
    if (drawer.open) drawer.close();
    if (enabled && wide.matches && !collapsed) open(false);
    else paint();
  }
  menu.setAttribute('aria-controls','drawer');
  menu.onclick = () => drawer.open ? close() : open();
  $('close').onclick = close;
  drawer.addEventListener('close', paint);
  wide.addEventListener('change', adapt);
  drawerSwipe($('thread'), drawer, () => open());
  return {
    enable(value) { if (enabled !== value) { enabled = value; adapt(); } },
    open,
    dismissOverlay() { if (drawer.matches(':modal')) { drawer.close(); paint(); } }
  };
}
