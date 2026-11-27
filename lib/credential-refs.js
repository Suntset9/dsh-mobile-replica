import { HttpError } from './store.js';

const validRef = (ref) => typeof ref === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(ref);

export async function credentialRefs(ctx, operation, data) {
  const provider = ctx.get('credentials');
  if (!provider?.describe) throw new HttpError(501, 'Mac 没有提供凭据管理服务');
  async function describe(ref) {
    const view = await provider.describe(ref);
    return { ref, configured: view?.configured === true, writable: view?.writable === true,
      source: typeof view?.source === 'string' ? view.source : null };
  }
  if (operation === 'describe') {
    let refs = data.refs;
    if (refs === undefined) {
      const settings = await ctx.get('settingsController')?.describe();
      const routes = settings?.namespaces?.find(n => n.ns === 'llm-pi-ai')?.value?.providers || {};
      refs = [...new Set(Object.values(routes).map(p => p?.apiKeyEnv).filter(validRef))].slice(0,64);
    }
    if (!Array.isArray(refs) || refs.length > 64 || !refs.every(validRef))
      throw new HttpError(400, '请输入有效的凭据引用名，每次最多 64 个');
    return { items: await Promise.all([...new Set(refs)].map(describe)) };
  }
  if (!validRef(data.ref) || data.confirm !== true || !['set','unset'].includes(operation))
    throw new HttpError(400, '请确认要修改的凭据引用名');
  if (!(await describe(data.ref)).writable || typeof provider[operation] !== 'function')
    throw new HttpError(403, '此引用由 Mac 管理，当前服务未开放写入');
  if (operation === 'set' && (typeof data.value !== 'string' || !data.value.trim() || data.value.length > 8192))
    throw new HttpError(400, '密钥须为 1 至 8192 个字符');
  try {
    if (operation === 'set') await provider.set(data.ref, data.value);
    else await provider.unset(data.ref);
  } catch { throw new HttpError(409, 'Mac 未接受这次凭据修改，请重新查看配置状态'); }
  return describe(data.ref);
}
