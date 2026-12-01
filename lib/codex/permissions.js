// Keep the native scope and the fields shown to the user tied to the same immutable
// request. A phone response contains only a decision, never user-supplied grants.
export function nativeApproval(method, params) {
  const permission = method === 'item/permissions/requestApproval';
  const command = method === 'item/commandExecution/requestApproval';
  if (!permission && !command && method !== 'item/fileChange/requestApproval') return;
  const choices = params.availableDecisions;
  const offered = (value) => !Array.isArray(choices) || choices.includes(value);
  let reason, grants;
  if (permission) {
    const profile = params.permissions;
    if (
      !profile ||
      typeof profile !== 'object' ||
      Array.isArray(profile) ||
      Object.keys(profile).some((k) => !['network', 'fileSystem'].includes(k))
    )
      return;
    grants = Object.fromEntries(Object.entries(profile).filter(([, v]) => v != null));
    if (!Object.keys(grants).length) return;
    reason = [params.reason, params.cwd, JSON.stringify(grants, null, 2)].filter(Boolean).join('\n');
  } else {
    reason = [
      params.command || params.grantRoot,
      params.cwd,
      params.reason,
      params.networkApprovalContext && JSON.stringify(params.networkApprovalContext),
      params.additionalPermissions && JSON.stringify(params.additionalPermissions),
    ]
      .filter(Boolean)
      .join('\n');
  }
  // If a grant cannot be displayed in full, leave it to the native desktop.
  if (reason.length > 4000) return;
  return {
    toolName: permission ? '请求额外权限' : command ? '执行命令' : '修改文件',
    reason,
    allowOnce: permission || offered('accept'),
    allowSession: permission || offered('acceptForSession'),
    onceLabel: permission ? '允许本轮' : '允许一次',
    response(outcome) {
      const yes = outcome === 'allowed-once' || outcome === 'allowed-session';
      if (permission)
        return { permissions: yes ? grants : {}, scope: outcome === 'allowed-session' ? 'session' : 'turn' };
      return {
        decision:
          outcome === 'allowed-session'
            ? 'acceptForSession'
            : outcome === 'allowed-once'
              ? 'accept'
              : offered('decline')
                ? 'decline'
                : 'cancel',
      };
    },
  };
}
