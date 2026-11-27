import { HttpError } from './store.js';
import { permissionRuntime, requirePermissionRuntime } from './permission-runtime.js';

function optionId(value, label) {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value !== value.trim() ||
    value.length > 256 ||
    /[\r\n\0]/.test(value)
  ) {
    throw new HttpError(400, '无效的' + label);
  }
  return value;
}

// Keep this object canonical so a retried first send can use the same creation receipt.
export function initialModes(data) {
  const modes = {};
  if (data.agentPreset !== undefined) modes.agentPreset = optionId(data.agentPreset, 'Agent 预设');
  if (data.permissionPreset !== undefined)
    modes.permissionPreset = optionId(data.permissionPreset, '访问模式');
  return modes;
}

function permissionCatalog(ctx) {
  const service = ctx.get('permissionPresets');
  return { service, catalog: service?.catalog?.() };
}
function permissionOption(ctx, id, useDefault, confirmed) {
  const { service, catalog } = permissionCatalog(ctx);
  if (!catalog) throw new HttpError(501, 'Mac 未启用访问模式');
  requirePermissionRuntime(ctx);
  const options = useDefault ? catalog.defaultOptions : catalog.options;
  if (!options.some((option) => option.value === id)) throw new HttpError(400, 'Mac 未提供此访问模式');
  if ((id === 'auto' || service.resolve(id).sandbox === 'danger-full-access') && confirmed !== true)
    throw new HttpError(400, '请先确认此访问模式允许的操作');
  return service;
}
export async function validateInitialModes(ctx, modes, confirmed) {
  if (modes.agentPreset !== undefined) {
    const presets = ctx.get('agentPresets');
    if (!presets?.resolve) throw new HttpError(501, 'Mac 未启用 Agent 预设');
    const selected = await presets.resolve(modes.agentPreset).catch(() => null);
    if (!selected || selected.broken) throw new HttpError(400, '该 Agent 预设不可用，请重新选择');
  }
  if (modes.permissionPreset !== undefined) permissionOption(ctx, modes.permissionPreset, false, confirmed);
}

export async function sessionModes(ctx, invoke, session, canManage) {
  const presets = ctx.get('agentPresets');
  const { service, catalog } = permissionCatalog(ctx);
  const [roster, projection, directory] = await Promise.all([
    presets?.remoteExportList() ?? { presets: [] },
    session ? invoke('session', 'projections', { request: { sessionId: session } }) : null,
    session ? invoke('session', 'list', { _request: {} }) : null,
  ]);
  const values = projection?.values;
  const chat = session && (directory?.items || directory || []).find((item) => item.sessionId === session);
  if (session && !chat) throw new HttpError(404, '会话不存在');
  const agentDefault = roster.presets.find((p) => p.isDefault)?.id ?? null;
  return {
    permissionRuntime: permissionRuntime(ctx),
    canManage,
    agentDefault,
    agentCurrent: session ? (values?.agentPreset ?? null) : agentDefault,
    agentLocked: !!session && chat.blank !== true,
    agents: roster.presets
      .filter((p) => !p.broken)
      .map(({ id, name, description }) => ({ id, name, description })),
    permissionDefault: catalog?.defaultPreset ?? null,
    permissionCurrent: session
      ? (values?.permissions?.currentValue ?? null)
      : (catalog?.defaultPreset ?? null),
    permissions: (catalog?.options || []).map(({ value, name, description }) => ({
      id: value,
      name,
      description,
      defaultable: catalog.defaultOptions.some((o) => o.value === value),
      confirm: value === 'auto' || service.resolve(value).sandbox === 'danger-full-access',
    })),
  };
}

// The desktop submits the native /permission command. It updates the live approval
// policy along with the sandbox and records the effective selection in the session log.
export async function setSessionPermission(ctx, agent, data, { initial = false } = {}) {
  const id = optionId(data.id, '访问模式');
  const service = permissionOption(ctx, id, false, data.confirmed);
  const current = service.current(agent.session);
  if (current === id) return { selected: current };
  if (data.expected !== undefined && current !== data.expected)
    throw new HttpError(409, '访问模式已在另一端更改，请重新选择');
  const boundary = ctx.get('sessionProjections')?.stateOf(agent.session, 'turnBoundary');
  if (initial && (!boundary || boundary.lastTurn > 0 || boundary.openTurnStartSeq !== null))
    throw new HttpError(409, '会话已经开始，无法重新应用首次发送的访问模式');
  const commands = ctx.get('commands');
  if (!commands?.execute) throw new HttpError(501, 'Mac 未启用访问模式命令');
  const reply = await commands.execute(agent, '/permission ' + id, [], AbortSignal.timeout(12000));
  if (reply?.result?.kind !== 'success' || service.current(agent.session) !== id)
    throw new HttpError(409, 'Mac 未应用此访问模式，请重新读取');
  return { selected: id };
}

export async function setDefaultPermission(ctx, data) {
  const id = optionId(data.id, '默认权限');
  const service = permissionOption(ctx, id, true, data.confirmed);
  const settings = ctx.get('settingsController');
  const form = (await settings?.describe())?.namespaces.find((row) => row.ns === 'permission');
  if (!form || !settings?.mutate) throw new HttpError(501, 'Mac 未开放默认权限设置');
  const current = service.catalog().defaultPreset;
  if (current === id) return { selected: id };
  if (data.expected !== current) throw new HttpError(409, '默认权限已在另一端更改，请重新选择');
  try {
    await settings.mutate('permission', [{ op: 'set', path: ['defaultPreset'], value: id }], form.revision);
  } catch (error) {
    if (/conflict|revision/i.test(error.code || '')) throw new HttpError(409, '默认权限已变化，请重试');
    throw error;
  }
  if (service.catalog().defaultPreset !== id) throw new HttpError(409, 'Mac 未应用默认权限');
  return { selected: id };
}
