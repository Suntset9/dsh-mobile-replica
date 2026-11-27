import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dataRoot } from '../lib/paths.js';

const project = fileURLToPath(new URL('../',import.meta.url));
const esc = text => String(text).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
const string = value => '<string>'+esc(value)+'</string>';
const key = value => '<key>'+esc(value)+'</key>';

function agent(label,args,env,root) {
  const item = (k,v) => key(k)+string(v);
  return '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n'+[
    item('Label',label),key('ProgramArguments')+'<array>'+args.map(string).join('')+'</array>',
    item('WorkingDirectory',project), key('EnvironmentVariables')+'<dict>'+Object.entries(env).map(([k,v]) => item(k,v)).join('')+'</dict>',
    key('RunAtLoad')+'<true/>',key('KeepAlive')+'<true/>',key('ThrottleInterval')+'<integer>5</integer>',
    item('StandardErrorPath',join(root,label+'.err.log')),
  ].join('\n')+'\n</dict></plist>\n';
}

export async function prepareVps({domain,sshHost,output,root=dataRoot()}) {
  if (!domain || domain.length > 253 || !domain.includes('.') ||
      !domain.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
      !/\.[a-z]{2,63}$/.test(domain)) throw new Error('请输入小写的完整公网域名');
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(sshHost || '')) throw new Error('请输入本机 SSH 配置中的主机别名');
  const dir = resolve(output || join(root,'deployment'));
  await mkdir(dir,{recursive:true,mode:0o700});
  const origin = 'https://'+domain;
  const ssh = ['/usr/bin/ssh','-NT','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes',
    '-o','ExitOnForwardFailure=yes','-o','ConnectTimeout=8','-o','ServerAliveInterval=15','-o','ServerAliveCountMax=3',
    '-o','ControlMaster=no','-o','ControlPath=none','-o','ForwardAgent=no','-R','127.0.0.1:14344:127.0.0.1:4344',sshHost];
  const relay = 'local.dsh-mobile-replica.relay', tunnel = 'local.dsh-mobile-replica.tunnel';
  const site = `${domain} {
	route {
		@panel path /m/panel /m/panel/* /m/settings.html /m/settings.js /m/settings.css
		respond @panel 403
		@shell path /m /m/*
		handle @shell {
			encode zstd gzip
			reverse_proxy 127.0.0.1:14344 {
				header_up -Accept-Encoding
				transport http {
					compression off
				}
			}
		}
		@mobile path /api/m/v1/* /ext/*
		handle @mobile {
			reverse_proxy 127.0.0.1:14344
		}
		respond 404
	}
}
`;
  const files = {'Caddyfile':site,
    [relay+'.plist']:agent(relay,[process.execPath,join(project,'scripts/relay-origin.js')],{REPLICA_PUBLIC_ORIGIN:origin,REPLICA_DATA:root},root),
    [tunnel+'.plist']:agent(tunnel,ssh,{},root)};
  for (const [name,body] of Object.entries(files)) await writeFile(join(dir,name),body,{mode:0o600});
  return dir;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const {values} = parseArgs({options:{domain:{type:'string'},'ssh-host':{type:'string'},output:{type:'string'}}});
  console.log(await prepareVps({domain:values.domain,sshHost:values['ssh-host'],output:values.output}));
}
