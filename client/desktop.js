// The desktop shell owns navigation. The main slot and loopback settings page share one view.
import { mountGateway } from '../public/settings.js';
import gatewayStyles from '../public/settings.css';
import whaleSvg from '../public/whale.svg';

window.__ModuleLoader__.load({
  id: 'dsh-mobile-replica',
  factory(require) {
    const { createElement: h, useEffect, useRef, useState } = require('react');

    const API = '/m/panel';
    const PANEL_KEY = 'mobile-replica';
    const activePhases = ['starting','downloading','verifying','installing','activating'];

    if (typeof document !== 'undefined' && !document.querySelector('style[data-plugin-css="dsh-mobile-replica-gateway"]')) {
      const style = document.createElement('style');
      // The Harness module loader removes its owned styles when this plugin reloads.
      style.dataset.plugin = 'dsh-mobile-replica';
      style.dataset.pluginCss = 'dsh-mobile-replica-gateway';
      style.textContent = gatewayStyles;
      document.head.append(style);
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

    function GatewayPage() {
      const ref = useRef(null);
      useEffect(() => mountGateway(ref.current), []);

      return h('div', { className: 'dsh-gateway-frame' },
        h('div', { ref, className: 'dsh-gateway' }));
    }

    function ReleaseBadge() {
      const [release, setRelease] = useState(null);
      const [message,setMessage]=useState('');
      const [pending,setPending]=useState(false);
      useEffect(() => {
        let active = true;
        call('release').then(info => { if (active && info.available && (!info.unavailable || info.offlineReady)) setRelease(info); }).catch(() => {});
        return () => { active=false; };
      }, []);
      return release ? h('span',null,
        release.canUpdate ? h('button',{type:'button',disabled:pending,onClick:async()=>{
          setPending(true);setMessage('');
          try { await call('update',{version:release.latest});setMessage('已提交，可在手机网关查看进度'); }
          catch(e) { setPending(false);setMessage(e.message); }
        }},'安装 v'+release.latest) : null,' ',h('a', {href:'https://github.com/Suntset9/dsh-mobile-replica/releases/latest', target:'_blank', rel:'noopener noreferrer',
        style:{color:'var(--dsw-alias-brand-primary, #4559bd)', fontSize:13}}, (release.offlineReady?'本机已缓存 v':'有新版 v')+release.latest),
        message ? h('span',{role:'status'},' '+message) : null) : null;
    }

    const releaseChanged = 'dsh-mobile-replica:release';
    function ReleaseNotice() {
      const [info, setInfo] = useState(null);
      useEffect(() => {
        let timer, generation = 0;
        async function refresh() {
          const id = ++generation;
          clearTimeout(timer);
          if (document.hidden) return;
          let delay = 30000;
          try {
            // Reading the host's snapshot never contacts GitHub or starts an install.
            const next = await call('release/notice');
            if (id !== generation) return;
            setInfo(next);
            if (activePhases.includes(next.update?.phase)) delay = 2000;
          } catch { /* The desktop host can briefly restart during an upgrade. */ }
          if (id === generation) timer = setTimeout(refresh, delay);
        }
        void refresh();
        window.addEventListener('focus', refresh);
        document.addEventListener('visibilitychange', refresh);
        window.addEventListener(releaseChanged, refresh);
        return () => {
          generation++; clearTimeout(timer);
          window.removeEventListener('focus', refresh);
          document.removeEventListener('visibilitychange', refresh);
          window.removeEventListener(releaseChanged, refresh);
        };
      }, []);
      if (!info?.canUpdate || !info.available || info.dismissed || (info.unavailable && !info.offlineReady)) return null;
      return h(ReleasePrompt, {key:info.latest, info});
    }

    function ReleasePrompt({info}) {
      const [busy, setBusy] = useState(false);
      const [submitted, setSubmitted] = useState(false);
      const [error, setError] = useState('');
      const phase = info.update?.phase;
      const installing = activePhases.includes(phase);
      const installed = phase === 'restart' || phase === 'done';
      const canInstall = !busy && (!submitted || phase === 'failed' || phase === 'rolled-back') &&
        !installing && !installed;
      const title = installing ? '正在更新手机网关' : installed ? '手机网关已安装' : info.offlineReady ? '手机网关已缓存' : '手机网关有新版';
      const feedback = error || info.update?.message || (submitted ? '已提交安装，可在手机网关查看进度' : '');
      async function submit(action) {
        setBusy(true); setError('');
        try {
          await call(action, {version:info.latest});
          if (action === 'update') setSubmitted(true);
          window.dispatchEvent(new Event(releaseChanged));
        } catch (reason) { setError(reason.message); }
        finally { setBusy(false); }
      }
      return h('aside', {className:'dsh-release-notice', 'aria-label':'手机网关更新'},
        h('div', {role:'status'},
          h('strong', null, title+' v'+info.latest),
          feedback ? h('small', null, feedback) : null),
        !installing && !installed ? h('div', {className:'dsh-release-actions'},
          canInstall ? h('button', {type:'button', onClick:()=>submit('update')}, '安装 v'+info.latest) : null,
          h('button', {type:'button', disabled:busy, onClick:()=>submit('release/dismiss')}, '略过此版')) : null);
    }

    function NavIcon() {
      // Static artwork from this package. The sidebar supplies its foreground color.
      return h('span', {
        className: 'dsh-gateway-nav-icon', 'aria-hidden': true,
        dangerouslySetInnerHTML: {__html: whaleSvg},
      });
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
        slots.inject('main', () => slots.register({
          name: 'main',
          key: PANEL_KEY,
        }, GatewayPage));
        slots.inject('shell.overlay', () => slots.register({
          name:'shell.overlay', id:'dsh-mobile-replica-release-notice',
        }, ReleaseNotice));
        slots.inject('plugins.detail.actions', () => slots.register({
          name:'plugins.detail.actions', id:'dsh-mobile-replica-release',
        }, ({subject}) => subject?.kind === 'bundle' && subject.pkg?.name === 'dsh-mobile-replica' ? h(ReleaseBadge) : null));
      },
    };
  },
});
