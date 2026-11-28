// 用途：桌面端「手机网关」——侧边栏 Purge 下面一行入口，点开是一扇应用内弹窗（不是设置页）。
// 不经构建（package.json 直接收录 lib 下的 .js），所以不能写 JSX，统一 h = createElement。
// 三处槽位：sidebar.panellist（那一行）、main（选中时的兜底页）、shell.overlay（弹窗本体）。
window.__ModuleLoader__.load({
  id: 'dsh-mobile-replica',
  factory(require) {
    const { createElement: h, useCallback, useEffect, useState } = require('react');

    const API = '/m/panel';
    const PANEL_KEY = 'mobile-replica';

    // 行与弹窗分属两个槽位、两次独立物化，用一个模块级小 store 通信。
    const listeners = new Set();
    let state = { open: false };
    const publish = patch => {
      state = { ...state, ...patch };
      for (const listener of listeners) listener(state);
    };
    const subscribe = listener => { listeners.add(listener); return () => listeners.delete(listener); };
    function usePanelState() {
      const [snapshot, setSnapshot] = useState(state);
      useEffect(() => subscribe(setSnapshot), []);
      return snapshot;
    }

    async function call(path, body) {
      const response = await fetch(API + '/' + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: body === undefined ? undefined : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        cache: 'no-store',
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || ('网关没有响应（' + response.status + '）'));
      return data;
    }

    const muted = { color: 'var(--dsw-alias-label-secondary, #8b929c)', fontSize: 12 };
    // 卡片/行/标题的字号与留白对齐外壳设置页，不另立一套观感。
    const card = { border: '1px solid var(--dsw-alias-border-l1, #e6e8ec)', borderRadius: 12, padding: '14px 16px',
      marginBottom: 12, background: 'var(--dsw-alias-bg-layer-1, #fff)' };
    const line = { display: 'flex', alignItems: 'center', gap: 12, padding: '10px 0',
      borderBottom: '1px solid var(--dsw-alias-border-l1, #f2f3f5)' };
    const title = { fontSize: 14, fontWeight: 600, margin: '0 0 2px' };
    const pill = { border: '1px solid var(--dsw-alias-border-l1, #e6e8ec)', borderRadius: 999,
      padding: '2px 10px', fontSize: 12, color: 'var(--dsw-alias-label-secondary, #8b929c)' };
    const ghost = { border: '1px solid var(--dsw-alias-border-l1, #e6e8ec)', background: 'transparent',
      borderRadius: 999, padding: '6px 14px', cursor: 'pointer', color: 'inherit', font: 'inherit' };
    const primary = { border: 0, background: 'var(--dsw-alias-label-primary, #163b36)', color: 'var(--dsw-alias-bg-base, #fff)',
      borderRadius: 10, padding: '10px 18px', cursor: 'pointer', font: 'inherit', fontWeight: 600 };
    const mono = { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 12 };

    function when(ms) {
      if (!ms) return '';
      const d = new Date(ms);
      return `${d.getMonth() + 1}-${String(d.getDate()).padStart(2, '0')} ` +
        `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    }

    /** 弹窗里那一整页：状态 / 允许配对（二维码 + 倒计时）/ 已配对设备 / 网络。 */
    function GatewayPanel() {
      const [status, setStatus] = useState(null);
      const [pair, setPair] = useState(null);
      const [left, setLeft] = useState(0);
      const [error, setError] = useState('');

      const load = useCallback(async () => {
        try { setStatus(await call('status')); setError(''); } catch (e) { setError(e.message); }
      }, []);
      useEffect(() => { load(); }, [load]);
      useEffect(() => {
        if (!status?.network || status.network.origin) return;
        const timer=setInterval(load,3000);
        return ()=>clearInterval(timer);
      }, [load,status?.network?.origin]);
      useEffect(() => {
        if (!pair) return;
        const tick = () => {
          const rest = Math.max(0, Math.round((pair.expiresAt - Date.now()) / 1000));
          setLeft(rest);
        };
        tick();
        const timer = setInterval(tick, 1000);
        return () => clearInterval(timer);
      }, [pair]);

      const makePair = async () => {
        try {
          const data = await call('pair', {});
          setPair(data); setLeft(Math.max(0, Math.round((data.expiresAt - Date.now()) / 1000))); setError('');
        } catch (e) { setError(e.message); }
      };
      const revoke = async id => {
        try { await call('revoke', { id }); await load(); } catch (e) { setError(e.message); }
      };

      if (error && !status) {
        return h('div', { style: card },
          h('b', null, '读不到网关状态'),
          h('p', { style: muted }, error),
          h('p', { style: muted }, '确认 DSH Desktop 正在运行，且插件 dsh-mobile-replica 已装载。'));
      }

      return h('div', null,
        h('div', { style: card },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
            h('b', { style: { fontSize: 17, fontWeight: 600 } }, '手机网关'),
            h('span', { style: pill }, 'v' + (status?.version || '—')),
            h('span', { style: muted }, 'hostId ' + String(status?.hostId || '').slice(0, 12) + '…')),
          h('p', { style: { ...muted, margin: '8px 0 0' } },
            status?.network ? status.network.label+' · '+status.network.status : '通过已配置的手机线路连接这台电脑。'),
          status?.phoneEntry ? h('div', { style: line },
            h('div', { style: { flex: 1 } }, '手机主屏幕入口',
              h('div', { style: muted }, '首次用 iPhone Safari 打开并添加到主屏幕。已有图标可直接扫码。')),
            h('code', { style: mono }, status.phoneEntry)) : null,
          h('div', { style: { ...line, borderBottom: 0, paddingBottom: 0 } },
            h('div', { style: { flex: 1 } },
              h('div', { style: { fontWeight: 600 } }, '允许配对'),
              h('div', { style: muted }, pair
                ? (left > 0 ? `这串码还有 ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')} 有效`
                  : '这串码已经过期，重新生成')
                : '还没有可以用的码')),
            h('button', { style: primary, type: 'button', onClick: makePair }, pair ? '再生成一个' : '生成配对码')),
          pair ? h('div', { style: { display: 'flex', gap: 20, alignItems: 'center', flexWrap: 'wrap', paddingTop: 14 } },
            pair.svg ? h('img', {
              alt: '配对二维码',
              src: 'data:image/svg+xml;utf8,' + encodeURIComponent(pair.svg),
              style: { width: 176, height: 176, background: '#fff', borderRadius: 12, padding: 8,
                border: '1px solid var(--dsw-alias-border-l1, #e6e8ec)' },
            }) : null,
            h('div', { style: { minWidth: 220, flex: 1 } },
              h('div', { style: muted }, '在原主屏幕图标中点「电脑 → 再连一台电脑 → 扫码配对」，也可以粘贴配对码。'),
              h('code', { style: { ...mono, display: 'block', marginTop: 8, wordBreak: 'break-all' } }, pair.code),
              h('div', { style: { ...muted, marginTop: 8, wordBreak: 'break-all' } }, pair.target)))
            : null),
        h('div', { style: card },
          h('div', { style: { ...title, marginBottom: 4 } }, '已配对设备 (' + (status?.devices?.length || 0) + ')'),
          ...(status?.devices?.length
            ? status.devices.map(device => h('div', { key: device.id, style: line },
              h('div', { style: { flex: 1, minWidth: 0 } },
                h('div', { style: { fontWeight: 600 } }, device.name || '未命名设备'),
                h('div', { style: { ...mono, ...muted, marginTop: 2 } },
                  String(device.id).slice(0, 16) + '…' + (device.platform ? ' · ' + device.platform : ''))),
              h('select', { value: device.tier || 'standard', 'aria-label': device.name + ' 权限', onChange: async event => {
                try { await call('access', { id: device.id, tier: event.target.value }); await load(); } catch (e) { setError(e.message); }
              } }, ...Object.entries({ readonly: '只读', approve: '只读与审批', standard: '日常会话', full: '完整管理' }).map(([v,label]) => h('option', { key:v, value:v }, label))),
              h('span', { style: muted }, when(device.paired)),
              h('button', { style: ghost, type: 'button', onClick: () => revoke(device.id) }, '撤销')))
            : [h('p', { key: 'none', style: muted }, '还没有设备配对过。')])),
        h('div', { style: card },
          h('div', { style: { ...title, marginBottom: 4 } }, '网络'),
          status?.lan?.length ? h('div', { style: line },
            h('div', { style: { flex: 1 } }, '这台电脑的局域网入口',
              h('div', { style: muted }, '在同一 Wi-Fi 下使用')),
            h('code', { style: mono }, status.lan.join('  '))) : null,
          h('div', { style: { ...line, borderBottom: 0 } },
            h('div', { style: { flex: 1 } }, '工作区',
              h('div', { style: muted }, '手机上传的文件、新建的会话落在这里')),
            h('code', { style: { ...mono, maxWidth: '58%', overflow: 'hidden', textOverflow: 'ellipsis' } },
              status?.workspace || '—'))));
    }

    /** 弹窗外壳：遮罩 + 右上角关闭，Esc 关，点遮罩关。 */
    function Overlay() {
      const { open } = usePanelState();
      const close = useCallback(() => publish({ open: false }), []);
      useEffect(() => {
        if (!open) return;
        const onKey = event => { if (event.key === 'Escape') close(); };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
      }, [open, close]);
      if (!open) return null;
      return h('div', {
        role: 'dialog', 'aria-modal': 'true', 'aria-label': '手机网关',
        onClick: event => { if (event.target === event.currentTarget) close(); },
        style: { position: 'fixed', inset: 0, zIndex: 2147482000, background: 'rgb(0 0 0 / 32%)',
          display: 'grid', placeItems: 'center', padding: 24, overflow: 'auto' },
      }, h('div', {
        style: { width: 'min(880px, 100%)', maxHeight: 'calc(100dvh - 48px)', overflow: 'auto',
          borderRadius: 20, padding: '8px 20px 20px',
          background: 'var(--dsw-alias-bg-base, #fff)', color: 'var(--dsw-alias-label-primary, #171717)',
          boxShadow: '0 24px 80px rgb(0 0 0 / 22%)', font: 'inherit' },
      },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 12, padding: '8px 0 12px' } },
          h('b', { style: { fontSize: 16 } }, '手机网关'),
          h('div', { style: { flex: 1 } }),
          h('button', {
            type: 'button', onClick: close, 'aria-label': '关闭',
            style: { border: 0, background: 'transparent', cursor: 'pointer', fontSize: 20, lineHeight: 1,
              color: 'inherit', padding: 6 },
          }, '✕')),
        h(GatewayPanel)));
    }

    /** 侧边栏那一行的图标：外壳自己按 label 渲染文字，这里只给图形，否则会重名。 */
    function NavIcon() {
      const { open } = usePanelState();
      const mask = 'url("/m/whale.svg") center / contain no-repeat';
      return h('span', {
        title: '手机网关', 'aria-hidden': true,
        style: { display: 'inline-block', width: 20, height: 20, flexShrink: 0,
          backgroundColor: open ? 'var(--dsw-alias-label-brand, #436ee8)' : 'currentColor',
          WebkitMask: mask, mask },
      });
    }

    /** 切到本面板时立刻把弹窗顶上来：外壳把侧边栏行当「切主面板」处理，
        我们拦不住它的选中动作，就让主区充当触发器，内容仍在弹窗里。 */
    function MainTrigger() {
      useEffect(() => { publish({ open: true }); }, []);
      return h('div', { style: { ...muted, padding: 24 } }, '手机网关 — 弹窗已打开。');
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.inject?.(['sessions'], scope => {
          let disposed = false, running = false;
          const applied = new Map(), reported = new Map();
          const sync = async () => {
            if (disposed || running || document.hidden) return;
            running = true;
            try {
              const sessions = scope.sessions, rows = sessions.list.getSnapshot().byId;
              const marks = {};
              for (const [id, row] of Object.entries(rows)) {
                if (row.retainedBy?.mainView > 0 && row.updatedAt > (reported.get(id) || 0)) marks[id] = row.updatedAt;
              }
              const data = await call('reads', Object.keys(marks).length ? { marks } : undefined);
              if (disposed) return;
              for (const [id, at] of Object.entries(marks)) reported.set(id, at);
              for (const [id, at] of Object.entries(data.marks || {})) {
                const row = sessions.list.getSnapshot().byId[id];
                if (!row || at <= (applied.get(id) || 0)) continue;
                applied.set(id, at);
                if (row.updatedAt <= at && !row.retainedBy?.mainView) sessions.retain(id, { source: 'mainView' }).release();
              }
            } catch { /* desktop may be reloading */ } finally { running = false; }
          };
          const timer = setInterval(sync, 5000); void sync();
          scope.effect(() => () => { disposed = true; clearInterval(timer); });
        });
        const slots = ctx.slots;
        if (!slots || typeof slots.inject !== 'function') return;
        // 排在 Purge（order 30）下面一行。
        slots.inject('sidebar.panellist', () => slots.register({
          name: 'sidebar.panellist',
          id: PANEL_KEY,
          order: 31,
          label: () => '手机网关',
        }, NavIcon));
        // 外壳把侧边栏行当「切主面板」处理，我们拦不住它的选中动作：
        // 主区就充当触发器——切过来的瞬间把弹窗顶上来，内容仍在弹窗里。
        slots.inject('main', () => slots.register({
          name: 'main',
          key: PANEL_KEY,
        }, MainTrigger));
        // 弹窗本体挂在 shell.overlay 上，和遮罩同层。
        slots.inject('shell.overlay', () => slots.register({
          name: 'shell.overlay',
          id: 'mobile-replica-overlay',
          order: 60,
        }, Overlay));
      },
    };
  },
});
