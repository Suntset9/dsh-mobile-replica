import { mkdir, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { dataRoot } from '../lib/paths.js';
import { privateIPv4 } from '../lib/lan-address.js';
import { launchAgent, project } from './launch-agent.js';
import { assertDomain, mobileSite } from './mobile-site.js';

export async function prepareLan({ ip, domain, caddy, dnsConfig, output, root = dataRoot() } = {}) {
  if (ip !== undefined && !privateIPv4(ip)) throw new Error('请选择 Mac 的局域网 IPv4 地址');
  const dir = resolve(output || join(root, 'deployment'));
  await mkdir(dir, { recursive: true, mode: 0o700 });
  let file, contents;
  if (domain !== undefined || caddy !== undefined || dnsConfig !== undefined) {
    assertDomain(domain);
    if (!ip || !isAbsolute(caddy || '') || !isAbsolute(dnsConfig || '') || /[\x00-\x1f"{}\\*?\[\]]/.test(dnsConfig))
      throw new Error('域名线路需要 --ip、--caddy 可执行文件绝对路径和 --dns-config 配置文件绝对路径');
    const label = 'local.dsh-mobile-replica.lan-domain';
    const siteFile = join(dir, 'Caddyfile.lan');
    // Only this named Wi-Fi entry uses DNS-01. Its certificate storage belongs to the login user.
    const tls = '\tbind ' + ip + '\n\ttls {\n\t\timport "' + dnsConfig + '"\n\t}';
    const site = '{\n\tadmin off\n\tauto_https disable_redirects\n}\n' + mobileSite(domain + ':3444', 4344, tls);
    await writeFile(siteFile, site, { mode: 0o600 });
    const env = { XDG_DATA_HOME: join(root, 'lan-caddy', 'data'), XDG_CONFIG_HOME: join(root, 'lan-caddy', 'config') };
    contents = launchAgent(label, [caddy, 'run', '--config', siteFile, '--adapter', 'caddyfile'], env, root);
    file = join(dir, label + '.plist');
  } else {
    const label = 'com.dsh.mobile.lan';
    const args = [process.execPath, join(project, 'scripts/lan.js'), ...(ip ? [ip] : [])];
    const env = { REPLICA_DATA: root, REPLICA_LAN_LOG: join(root, 'lan.log') };
    contents = launchAgent(label, args, env, root, { logErrors: false });
    file = join(dir, label + '.plist');
  }
  await writeFile(file, contents, { mode: 0o600 });
  return file;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: { ip: { type: 'string' }, output: { type: 'string' },
    domain: { type: 'string' }, caddy: { type: 'string' }, 'dns-config': { type: 'string' } } });
  console.log(await prepareLan({ ...values, dnsConfig: values['dns-config'] }));
}
