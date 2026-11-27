import { HttpError } from './store.js';

// The shell and pairing stay available during desktop plugin startup and partial reloads.
export function hostService(ctx, name) {
  const service = ctx.get?.(name) ?? Reflect.getOwnPropertyDescriptor(ctx, name)?.value;
  if (!service) throw new HttpError(503, 'Mac 正在加载会话服务，请稍后重试');
  return service;
}
