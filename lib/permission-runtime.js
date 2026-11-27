import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute } from 'node:path';
import { runtimeRequire } from './desktop-model.js';
import { HttpError } from './store.js';

// Reference builds from the bundled DSH 0.2.1-rc.2 archive, validated again with
// ordinary file writes in a temporary workspace. Recheck these on a host upgrade.
const policyModules = {
  'dsh-fs-sandbox': 'cac65e21a0f0895b073cb9a447196ac265f2a171cc7f67c7434a6b3b7782caf5',
  'dsh-sandbox-policy': '772ca58f0f786d6cb4d839deb621634c31097c13228d81b14e3f3153d0524924',
  'dsh-bash-sandbox': '0f788f99113ba7411eb33af71cdafabd07b73cf012c1715c819e03f3f77f342d',
  'dsh-user-approval': '6a5ad1ba3c3dc3abbbae52e6c8c4463970ee0c1c8988cebb0d5cf2acd17ee90b',
  'dsh-sandbox-local': 'be6e1107871cf8d94c040090b13c405bc833822e2f51ed5280e93eececf762be',
  'dsh-sandbox': 'b56373befbfcfe281c17c8892e9a4b2cdcb96851290b3ed0ff56b08915e2f743',
  'dsh-tool-fs': 'b11d3fa50b9042019a91cc38a6abe35d74ed651374278f95e60b42734e079df1',
  'dsh-permission-presets': '4f23c620145098d611d04d8363bc6716f49b26930c9141a21dc9a8df2b72ba63',
  'dsh-tool-bash': 'a1215d7bcaf82c0755be48321ef6bb45075f1cb33296d6263009e9d10fd596f6',
};
let loadedIntegrity;
function policyIntegrity() {
  if (loadedIntegrity) return loadedIntegrity;
  try {
    let resolver = runtimeRequire();
    if (process.argv[1] && isAbsolute(process.argv[1])) {
      const fromHost = createRequire(process.argv[1]);
      try {
        fromHost.resolve('@deepseek-ai/dsh-fs-sandbox');
        resolver = fromHost;
      } catch {}
    }
    let intact = true;
    for (const [name, expected] of Object.entries(policyModules)) {
      const bytes = readFileSync(resolver.resolve('@deepseek-ai/' + name));
      if (createHash('sha256').update(bytes).digest('hex') !== expected) {
        if (bytes.includes('[dsh-purge]')) return (loadedIntegrity = 'modified');
        intact = false;
      }
    }
    return (loadedIntegrity = intact ? 'verified' : 'unverified');
  } catch {
    return 'unverified';
  }
}
export function permissionRuntime(ctx) {
  const status = policyIntegrity();
  if (status !== 'verified') return status;
  return ctx.get('fs')?.sandboxMode && ctx.get('shell')?.sandboxMode && ctx.get('sandboxPolicy')
    ? 'verified'
    : 'unavailable';
}
export function requirePermissionRuntime(ctx) {
  const status = permissionRuntime(ctx);
  if (status !== 'verified')
    throw new HttpError(
      409,
      status === 'modified'
        ? '这台 Mac 的权限保护已被修改，无法通过手机启用受限访问模式'
        : '尚未验证这台 Mac 的权限保护，无法切换访问模式'
    );
}
