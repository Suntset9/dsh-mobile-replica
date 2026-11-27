import { randomUUID } from 'node:crypto';
import { HttpError } from './store.js';
const namespace = 'llm-pi-ai';
const owned = (id) => typeof id === 'string' && /^replica-[a-f0-9-]{36}$/.test(id);
const ownKey = (ref) => typeof ref === 'string' && /^REPLICA_KEY_[A-F0-9]{32}$/.test(ref);
// A fresh credential reference makes changing a route atomic from the model's
// perspective: a failed settings commit still leaves its previous key intact.
export async function channelSettings(ctx, op, data, store) {
  const settings = ctx.get('settingsController'),
    credentials = ctx.get('credentials');
  if (!settings || !credentials) throw new HttpError(501, '宿主没有提供模型设置服务');
  const state = (await settings.describe()).namespaces.find((s) => s.ns === namespace);
  if (!state) throw new HttpError(501, '宿主未加载自建模型渠道');
  const routes = state.value?.providers || {};
  if (op === 'config')
    return {
      revision: state.revision,
      items: Object.entries(routes)
        .filter(([id]) => owned(id))
        .map(([id, p]) => ({
          id,
          name: p.displayName || id,
          baseUrl: p.baseURL,
          protocol: p.api,
          models: (p.models || []).map((m) => m.id),
          capabilities:(p.models || []).map(m=>({id:m.id,contextWindow:m.contextWindow,maxTokens:m.maxTokens,vision:m.input?.includes('image'),efforts:Object.keys(m.reasoningEfforts || {})})),
        })),
    };
  const id = data.id || 'replica-' + randomUUID(),
    existing = routes[id];
  if (!owned(id) || (data.id && !existing)) throw new HttpError(403, '请选择此网关管理的渠道');
  if (data.revision === undefined || data.revision !== state.revision)
    throw new HttpError(409, '渠道列表已经变化，请重新打开');
  const raw = existing;
  if (op==='discover') {
    const llm=ctx.get('llm');
    if(!llm?.discoverModels)throw new HttpError(501,'宿主未提供渠道模型发现');
    const rows=await llm.discoverModels(namespace,{provider:id,api:raw.api,baseURL:raw.baseURL},AbortSignal.timeout(18000));
    return {items:rows.map(({id,name,contextWindow,maxTokens,inputModalities})=>({id,name,contextWindow,maxTokens,inputModalities}))};
  }
  if (op==='caps') {
    const model=raw.models?.find(m=>m.id===data.model);
    if(!model)throw new HttpError(404,'此渠道没有该模型');
    const {contextWindow,maxTokens,vision,efforts}=data;
    if(!Number.isSafeInteger(contextWindow)||contextWindow<256||contextWindow>100000000 ||
       !Number.isSafeInteger(maxTokens)||maxTokens<1||maxTokens>contextWindow||typeof vision!=='boolean' ||
       !Array.isArray(efforts)||efforts.some(v=>!['minimal','low','medium','high','xhigh','max','ultra'].includes(v)))throw new HttpError(400,'模型能力参数无效');
    const updated={...model,contextWindow,maxTokens,input:vision?['text','image']:['text'],
      reasoningEfforts:efforts.length?Object.fromEntries(efforts.map(k=>[k,model.reasoningEfforts?.[k] ?? k])):false};
    await settings.mutate(namespace,[{op:'set',path:['providers',id,'models'],value:raw.models.map(m=>m.id===model.id?updated:m)}],state.revision);
    return {saved:true};
  }
  const oldRef = store.channelKey(id) || (ownKey(raw?.apiKeyEnv) ? raw.apiKeyEnv : null);
  if (op === 'remove') {
    await settings.mutate(namespace, [{ op: 'unset', path: ['providers', id] }], state.revision);
    store.channelKey(id, null);
    if (ownKey(oldRef)) await credentials.unset(oldRef);
    return { removed: true };
  }
  let endpoint;
  try {
    endpoint = new URL(data.baseUrl);
  } catch {}
  if (
    !endpoint ||
    endpoint.protocol !== 'https:' ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash ||
    typeof data.name !== 'string' ||
    !data.name.trim() ||
    data.name.length > 100 ||
    !['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'].includes(
      data.protocol
    ) ||
    !Array.isArray(data.models) ||
    !data.models.length ||
    data.models.length > 100 ||
    data.models.some((v) => typeof v !== 'string' || !v.trim() || v.length > 200) ||
    typeof data.key !== 'string' ||
    data.key.length > 8192
  ) {
    throw new HttpError(400, '请检查渠道地址、协议、模型或凭据');
  }
  if (
    !data.key &&
    (!ownKey(oldRef) || (raw.baseURL !== endpoint.href.replace(/\/$/, '') && raw.baseURL !== endpoint.href))
  )
    throw new HttpError(400, '新地址需要单独提供 API Key');
  const ref = data.key ? 'REPLICA_KEY_' + randomUUID().replaceAll('-', '').toUpperCase() : oldRef;
  const profile = {
    displayName: data.name.trim(),
    baseURL: endpoint.href.replace(/\/$/, ''),
    api: data.protocol,
    apiKeyEnv: ref,
    models: [...new Set(data.models)].map(
      (model) => raw?.models?.find((m) => m.id === model) || { id: model, name: model }
    ),
  };
  if (data.key) await credentials.set(ref, data.key);
  try {
    await settings.mutate(
      namespace,
      [{ op: 'set', path: ['providers', id], value: profile }],
      state.revision
    );
  } catch (error) {
    if (data.key) await credentials.unset(ref);
    throw error;
  }
  store.channelKey(id, ref);
  if (ownKey(oldRef) && oldRef !== ref) await credentials.unset(oldRef);
  return { id, saved: true };
}
