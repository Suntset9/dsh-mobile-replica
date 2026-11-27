import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { resolve, join } from 'node:path';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const modelRef = 'REPLICA_SELECTED_MODEL_KEY';
export function runtimeRequire() {
  const runtime = process.env.REPLICA_DSH_RUNTIME || '/Applications/DeepSeek Harness.app/Contents/Resources/app/dsh';
  return createRequire(join(resolve(runtime), 'package.json'));
}
export const desktopHome = () => join(homedir(), '.dsh');

// Select only this route's public fields. The credential itself stays in the native store.
export function selectedDesktopModel(home = desktopHome()) {
  const file = join(home, 'profiles', 'desktop', 'cordis.patch.yml');
  const { parse } = runtimeRequire()('yaml');
  const rows = parse(readFileSync(file, 'utf8'));
  const selected = rows.findLast(r => r.id === 'agent-default-model')?.config;
  const config = rows.findLast(r => r.id === 'llm-pi-ai')?.config?.providers?.[selected?.provider];
  const model = config?.models?.find(m => m.id === selected?.model);
  if (!model || typeof config.apiKeyEnv !== 'string' || !config.baseURL || !config.api) {
    throw new Error('当前桌面默认模型没有可引用的显式服务端点与凭据引用。');
  }
  const endpoint = new URL(config.baseURL);
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error('模型地址必须是无内嵌凭据的 HTTPS 端点。');
  }
  if (config.headers || model.headers || model.baseURL) throw new Error('此配置有额外鉴权头或独立模型端点，需要在隔离宿主单独配置。');
  const fields = ['id','name','contextWindow','maxTokens','input','reasoningEfforts'];
  return { provider: selected.provider, model: model.id, credentialRef: config.apiKeyEnv,
    reasoningEffort: selected.reasoningEffort, api: config.api, baseURL: endpoint.href,
    definition: Object.fromEntries(fields.filter(k => model[k] !== undefined).map(k => [k, model[k]])) };
}
export function modelPatches(root, home = desktopHome()) {
  const pinPath = join(root, 'model-source.json');
  if (!existsSync(pinPath)) return { patches: [], env: {} };
  const pin = JSON.parse(readFileSync(pinPath, 'utf8'));
  const current = selectedDesktopModel(home);
  for (const k of ['provider','model','credentialRef','api','baseURL']) {
    if (pin[k] !== current[k]) throw new Error('桌面模型路线已变化，请重新选择要复用的端点。');
  }
  const plugin = fileURLToPath(new URL('./model-credentials.js', import.meta.url));
  return {
    env: { REPLICA_CREDENTIAL_REF: current.credentialRef },
    patches: [
      { id: 'credentials', disabled: true },
      { insert: [{ id: 'replica-credentials', name: plugin }] },
      { id: 'llm-pi-ai', config: { providers: { [current.provider]: {
        api: current.api, baseURL: current.baseURL, apiKeyEnv: modelRef, models: [current.definition],
      } } } },
      { id: 'agent-default-model', config: { provider: current.provider, model: current.model,
        ...(current.reasoningEffort ? { reasoningEffort: current.reasoningEffort } : {}) } },
    ],
  };
}
