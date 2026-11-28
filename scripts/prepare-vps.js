import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { dataRoot } from '../lib/paths.js';

import { launchAgent, project } from './launch-agent.js';
import { assertDomain, mobileSite } from './mobile-site.js';

export async function prepareVps({domain,sshHost,sshUser,output,root=dataRoot()}) {
  assertDomain(domain);
  if (sshUser !== undefined && !/^[a-z_][a-z0-9_-]{0,31}$/.test(sshUser)) throw new Error('请输入 VPS 上的隧道用户名');
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(sshHost || '')) throw new Error('请输入本机 SSH 配置中的主机别名');
  const dir = resolve(output || join(root,'deployment'));
  await mkdir(dir,{recursive:true,mode:0o700});
  const origin = 'https://'+domain;
  const ssh = ['/usr/bin/ssh','-NT','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes',
    '-o','ExitOnForwardFailure=yes','-o','ConnectTimeout=8','-o','ServerAliveInterval=15','-o','ServerAliveCountMax=3',
    '-o','ControlMaster=no','-o','ControlPath=none','-o','ForwardAgent=no','-R','127.0.0.1:14344:127.0.0.1:4344',...(sshUser ? ['-l',sshUser] : []),sshHost];
  const relay = 'local.dsh-mobile-replica.relay', tunnel = 'local.dsh-mobile-replica.tunnel';
  const match = [
    'Match User ' + (sshUser || 'dsh-tunnel'),
    '    ClientAliveInterval 15',
    '    ClientAliveCountMax 3',
    '    AllowTcpForwarding remote',
    '    GatewayPorts no',
    '    PermitListen 127.0.0.1:14344',
  ];
  const serverConfig = sshUser ? match.join('\n') : [
    '# Example only. Generate again with --ssh-user to enable the dedicated VPS account.',
    ...match.map(line => '# ' + line),
  ].join('\n');
  const files = {'Caddyfile':mobileSite(domain, 14344), 'sshd-tunnel.conf':serverConfig + '\n',
    [relay+'.plist']:launchAgent(relay,[process.execPath,join(project,'scripts/relay-origin.js')],{REPLICA_PUBLIC_ORIGIN:origin,REPLICA_DATA:root},root),
    [tunnel+'.plist']:launchAgent(tunnel,ssh,{},root)};
  for (const [name,body] of Object.entries(files)) await writeFile(join(dir,name),body,{mode:0o600});
  return dir;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const {values} = parseArgs({options:{domain:{type:'string'},'ssh-host':{type:'string'},'ssh-user':{type:'string'},output:{type:'string'}}});
  console.log(await prepareVps({domain:values.domain,sshHost:values['ssh-host'],sshUser:values['ssh-user'],output:values.output}));
}
