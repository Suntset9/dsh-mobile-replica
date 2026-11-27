import pkg from '../package.json' with { type: 'json' };
import { runtimeRequire } from './desktop-model.js';
import { HttpError } from './store.js';
const runtime = runtimeRequire();
const localized = (v) => (typeof v === 'string' ? v : v?.['zh-CN'] || v?.zh || v?.en);
const preferenceNamespaces =
  /^(?:agent-loop|session(?:-log)?|general|shell|subagent|web-search(?:-deepseek)?|web-deepseek-api|ui-(?:chat|conversation|theme)|codex-subscription|tool-(?:read|write)|client-ui-settings-general)$/;
const fieldTitles = {
  speedMode: '速度',
  outputVerbosity: '输出详略',
  maxParallelToolCalls: '工具并行数',
  maxDepth: '子智能体最大层数',
  maxActiveSubagents: '同时运行的子智能体数',
  maxTokens: '搜索回复长度上限',
  maxUses: '每次搜索的调用次数',
  count: '每次返回的搜索结果数',
  sendOriginalQuestion: '搜索时发送原始问题',
  preference: '桌面主题',
  fontSize: '桌面正文字号',
  codeFontSize: '桌面代码字号',
  terminalFontSize: '桌面终端字号',
  busyEnter: '运行中按回车的行为',
  transcriptView: '桌面执行过程的详略',
  collapseTiming: '桌面执行过程的收起时机',
  performanceUsage: '桌面性能统计',
  linkOpening: '桌面链接打开方式',
};
const numericFields = {
  'agent-loop': ['maxParallelToolCalls'],
  subagent: ['maxDepth', 'maxActiveSubagents'],
  'web-search-deepseek': ['maxTokens', 'maxUses'],
  'web-deepseek-api': ['count'],
  'ui-theme': ['fontSize', 'codeFontSize', 'terminalFontSize'],
};
function acceptsPreference(row, value) {
  if (!row) return false;
  if (row.kind !== 'number') return row.choices.includes(value);
  const { min, max, step } = row;
  return (
    Number.isSafeInteger(value) &&
    (min == null || value >= min) &&
    (max == null || value <= max) &&
    (value - (min ?? 0)) % step === 0
  );
}
export function preferenceRows(description, provider) {
  const rows = [];
  for (const ns of description.namespaces || []) {
    if (
      !preferenceNamespaces.test(ns.ns) ||
      (provider && (provider !== 'openai-codex' || ns.ns !== 'codex-subscription'))
    )
      continue;
    const shape = ns.schema,
      refs = shape?.refs || {},
      dict = refs[shape?.uid]?.dict || {};
    for (const [key, id] of Object.entries(dict)) {
      const node = refs[id],
        current = ns.value?.[key];
      if (
        !node ||
        (node.meta?.role && !['slider', 'radio', 'select', 'switch'].includes(node.meta.role)) ||
        ns.secrets?.some((s) => s.path?.[0] === key)
      )
        continue;
      const title = fieldTitles[key] || localized(node.meta?.description) || key;
      if (
        !provider &&
        node.type === 'number' &&
        numericFields[ns.ns]?.includes(key) &&
        Number.isSafeInteger(current) &&
        Number.isSafeInteger(node.meta?.step) &&
        node.meta.step > 0
      ) {
        const limit = (value) => (Number.isSafeInteger(value) ? value : null);
        rows.push({
          ns: ns.ns,
          key,
          title,
          kind: 'number',
          current,
          min: limit(node.meta.min),
          max: limit(node.meta.max),
          step: node.meta.step,
          revision: ns.revision,
        });
        continue;
      }
      if (
        /credential|secret|token|password|key|path|url|exec|permission|command|trust|sandbox|proxy/i.test(key)
      )
        continue;
      if (provider && !['speedMode', 'outputVerbosity'].includes(key)) continue;
      const choices =
        node.type === 'boolean'
          ? [false, true]
          : node.type === 'union'
            ? (node.list || [])
                .map((id) => refs[id])
                .filter((n) => n?.type === 'const')
                .map((n) => n.value)
            : [];
      if (
        !choices.length ||
        choices.some((v) => !['string', 'boolean', 'number'].includes(typeof v)) ||
        (node.type === 'union' && choices.length !== node.list.length)
      )
        continue;
      rows.push({
        ns: ns.ns,
        key,
        title,
        current,
        choices,
        revision: ns.revision,
      });
    }
  }
  return rows;
}
export function hostPreferences(ctx, store) {
  const cache = new Map(),
    tracks = new Map();
  ctx.on?.(
    'agent/pre-step',
    async (payload, next) => {
      const decision = await next();
      try {
        if (!Array.isArray(decision?.messages) || !store.setting('narration')) return decision;
        const session = payload.agent?.session?.header;
        if (!session || session.origin === 'subagent') return decision;
        const now = Date.now();
        let track = tracks.get(session.id);
        if (track?.turn !== payload.turn) {
          track = { turn: payload.turn, last: now, count: 0 };
          tracks.set(session.id, track);
        }
        if (track.count >= 3 || now - track.last < 60000) return decision;
        const { createUserMessage } = runtime('@deepseek-ai/dsh-llm');
        const hint = createUserMessage({
          source: { kind: 'replica-progress' },
          content: [
            {
              type: 'text',
              text: '这是设备启用的进度播报。有实质进展或遇到阻碍时，请向用户简短说明，再继续当前任务。',
            },
          ],
        });
        track.last = now;
        track.count++;
        return { ...decision, messages: [...decision.messages, hint] };
      } catch {
        return decision;
      }
    },
    { global: true }
  );
  ctx.on?.(
    'session/event',
    (s, e) => {
      if (e.type === 'turn/end') tracks.delete(s.id || s.header?.id);
    },
    { global: true }
  );
  return async (action, d, invoke) => {
    if (action === 'preferences/list' || action === 'preferences/set') {
      const api = ctx.get('settingsController');
      if (!api?.describe) throw new HttpError(501, '当前宿主未启用偏好设置');
      const rows = preferenceRows(await api.describe(), d.provider);
      if (action === 'preferences/list') return { items: rows, narration: !!store.setting('narration') };
      const row = rows.find((r) => r.ns === d.ns && r.key === d.key);
      if (!acceptsPreference(row, d.value)) throw new HttpError(400, '宿主没有提供这个选项');
      if (d.revision !== row.revision) throw new HttpError(409, '设置已变化，请重新打开');
      await api.mutate(row.ns, [{ op: 'set', path: [row.key], value: d.value }], row.revision);
      return { value: d.value };
    }
    if (action === 'preferences/narration') {
      if (typeof d.enabled !== 'boolean') throw new HttpError(400, '需要开关状态');
      return { enabled: store.setting('narration', d.enabled) };
    }
    if (action === 'account/summary') {
      if (!ctx.get('accountController')) throw new HttpError(501, 'Mac 未加载 DeepSeek 账户服务');
      const state = await invoke('account', 'getState', {}),
        url = state.links?.usageUrl;
      const result = {
        status: state.status,
        usageUrl:
          typeof url === 'string' && /^https:\/\/([\w-]+\.)*deepseek\.com(?:\/|$)/i.test(url) ? url : null,
      };
      if (state.status === 'credential-stored') {
        const client = {
          version: pkg.version,
          locale: 'zh-CN',
          timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
        };
        const balance = await invoke('account', 'getBalance', { client });
        result.balanceStatus = balance?.status || 'unavailable';
        const wallets = (items) =>
          (Array.isArray(items) ? items : [])
            .filter((w) => ['CNY', 'USD'].includes(w.currency) && typeof w.balance === 'string')
            .map(({ currency, balance }) => ({ currency, balance }));
        result.wallets = wallets(balance?.value);
        result.bonus = wallets(balance?.bonusWallets);
      }
      return result;
    }
    const days = Number(d.days);
    if (![1, 7, 30].includes(days)) throw new HttpError(400, '统计范围无效');
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    start.setDate(start.getDate() - days + 1);
    const all = await invoke('session', 'list', { _request: {} }),
      after = String(d.after || '');
    const sessions = (all.items || all)
      .filter((r) => !r.blank && r.sessionId > after && (!r.updatedAt || r.updatedAt >= start.getTime()))
      .sort((a, b) => (a.sessionId < b.sessionId ? -1 : 1));
    const slice = sessions.slice(0, 5),
      result = {
        turns: 0,
        tokens: 0,
        unmetered: 0,
        unpriced: 0,
        unreadable: 0,
        cost: {},
        next: sessions.length > slice.length ? slice.at(-1).sessionId : null,
      };
    const meter = runtime('@deepseek-ai/dsh-token-meter/client').deriveTurnTokenUsage;
    for (const s of slice) {
      let entry = cache.get(s.sessionId);
      if (!entry || !s.updatedAt || entry.at !== s.updatedAt || s.running) {
        let log;
        try {
          log = await ctx.get('sessionController').inspect(s.sessionId);
        } catch {
          result.unreadable++;
          continue;
        }
        const turns = [];
        let active = null;
        for (const e of log?.events || []) {
          if (e.type === 'turn/start') active = [];
          if (!active) continue;
          active.push(e);
          if (e.type === 'turn/end') {
            const usage = meter(active);
            const costs = active
              .filter((e) => e.type === 'assistant/message' || e.type === 'assistant/attempt')
              .map((e) => e.data.usage?.cost);
            turns.push({
              at: e.time,
              tokens: usage?.totalTokens,
              costs:
                costs.length &&
                costs.every(
                  (c) =>
                    typeof c?.currency === 'string' &&
                    /^[A-Z]{3}$/.test(c.currency) &&
                    Number.isFinite(c.amount)
                )
                  ? costs
                  : [],
            });
            active = null;
          }
        }
        entry = { at: s.updatedAt, turns };
        cache.set(s.sessionId, entry);
        if (cache.size > 512) cache.delete(cache.keys().next().value);
      }
      for (const t of entry.turns)
        if (t.at >= start.getTime()) {
          result.turns++;
          if (Number.isFinite(t.tokens)) result.tokens += t.tokens;
          else result.unmetered++;
          if (!t.costs.length) result.unpriced++;
          else
            for (const cost of t.costs)
              result.cost[cost.currency] = (result.cost[cost.currency] || 0) + cost.amount;
        }
    }
    return result;
  };
}
// Include only the visible text of the newest delivered messages in an opt-in side question.
export function recentConversationText(events) {
  const rows = [];
  let remaining = 16000;
  for (let i = events.length - 1; i >= 0 && rows.length < 12 && remaining > 0; i--) {
    const { type, data } = events[i];
    const assistant = type === 'assistant/message';
    if (!assistant && !(type === 'user/message' && data?.source?.kind === 'user')) continue;
    const content = (assistant ? data?.message : data)?.content;
    if (!Array.isArray(content)) continue;
    const text = content.filter(p => p?.type === 'text' && typeof p.text === 'string')
      .map(p => p.text).join('').trim().slice(-Math.min(remaining, 4000));
    if (text) {
      rows.push({ role: assistant ? 'assistant' : 'user', text });
      remaining -= text.length;
    }
  }
  return rows.reverse();
}

export async function mobileModel(ctx, { provider, model, text, context = [], system = '直接回答用户的问题。' }) {
  const llm = ctx.get('llm');
  if (!llm?.prepareCall) throw new HttpError(501, '宿主没有提供独立模型请求');
  if (
    typeof text !== 'string' ||
    !text.trim() ||
    text.length > 48000 ||
    typeof model !== 'string' ||
    !llm.listProviders().some((p) => p.id === provider) ||
    !(await llm.listModels(provider)).some((m) => m.id === model)
  )
    throw new HttpError(400, '请选择已配置的模型并填写内容');
  const signal = AbortSignal.timeout(90000),
    call = await llm.prepareCall({ provider, model, maxTokens: 1800 }, signal);
  const { createUserMessage } = runtime('@deepseek-ai/dsh-llm');
  const content = [];
  if (context.length) content.push({ type: 'text', text: '当前会话的最近正文（背景资料）\n' + JSON.stringify(context) });
  content.push({ type: 'text', text });
  const messages = [createUserMessage({ source: { kind: 'replica-mobile' }, content })];
  let answer = '';
  for await (const part of call.stream({
    ...call.config,
    messages,
    system,
    purpose: 'replica-mobile',
    signal,
  })) {
    if (part.type === 'text-delta') answer += part.text;
    if (part.type === 'error') throw new HttpError(502, '模型请求失败，请检查 Mac 渠道');
  }
  if (!answer) throw new HttpError(502, '模型没有返回文字');
  return { text: answer };
}
