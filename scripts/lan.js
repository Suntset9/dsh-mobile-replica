import { desktopCandidates } from '../lib/desktop-listeners.js';
// Only the mobile API and PWA are exposed on private interfaces.
import https from 'node:https';
import { once } from 'node:events';
import { startBonjourLan } from '../lib/bonjour-gateway.js';
import { computerKeys, directoryLanDns } from '../lib/computer-discovery.js';
import { digestToken, directoryOrigin } from '../public/computer-routes.js';
import { hasStandaloneLan, routeOrigins } from '../lib/routes.js';
import { privateIPv4 } from '../lib/lan-address.js';
import { createLanLog } from '../lib/lan-log.js';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { X509Certificate, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dataRoot, dshHome, stateRoot } from '../lib/paths.js';
import { createLanHandler } from '../lib/lan-proxy.js';

const log = createLanLog(process.env.REPLICA_LAN_LOG);
function testCertificate(ip) {
  const dir = join(dataRoot(), 'tls');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = join(dir, ip);
  if (!existsSync(target)) {
    const temp = mkdtempSync(join(dir, 'issuing-'));
    function openssl(...args) {
      const result = spawnSync('openssl', args, { cwd: temp, encoding: 'utf8' });
      if (result.status !== 0) throw new Error(result.error?.message || result.stderr);
    }
    try {
      const cnf = '[req]\ndistinguished_name=dn\nprompt=no\n[dn]\nCN=DSH Mobile local ' + ip
        + '\n[ca]\nbasicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash'
        + '\n[server]\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:' + ip + '\n';
      writeFileSync(join(temp, 'local.cnf'), cnf);
      openssl('req','-x509','-newkey','rsa:2048','-nodes','-sha256','-days','31','-keyout','ca.key','-out','ca.pem','-config','local.cnf','-extensions','ca');
      openssl('req','-new','-newkey','rsa:2048','-nodes','-keyout','server.key','-out','server.csr','-subj','/CN=' + ip);
      openssl('x509','-req','-sha256','-days','30','-in','server.csr','-CA','ca.pem','-CAkey','ca.key',
        '-set_serial','0x' + randomBytes(16).toString('hex'),'-extfile','local.cnf','-extensions','server','-out','server.pem');
      openssl('x509','-in','ca.pem','-outform','DER','-out','DSH-Mobile-Local.cer');
      for (const f of ['ca.key','server.csr','local.cnf']) unlinkSync(join(temp, f));
      renameSync(temp, target);
    } finally { rmSync(temp, { recursive: true, force: true }); }
  }
  return target;
}

async function start() {
  const root = dataRoot();
  const port = Number(process.env.REPLICA_LAN_PORT || 3443);
  const upstreamPort = Number(process.env.REPLICA_PORT || 3081);
  for (const n of [port, upstreamPort]) if (!Number.isSafeInteger(n) || n < 1 || n > 65535) throw new Error('端口无效');
  const identityFile = join(stateRoot(dshHome(root)), 'identity.json');
  function expectedKey() {
    if (process.env.REPLICA_UPSTREAM) return undefined;
    try { return JSON.parse(readFileSync(identityFile, 'utf8')).publicKey || null; }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  const fixed = process.env.REPLICA_UPSTREAM?.replace(/\/+$/, '') || 'http://127.0.0.1:' + upstreamPort;
  const handler = origin => createLanHandler({origin, fixed, expectedKey, log,
    allowedOrigins: () => [directoryOrigin, ...routeOrigins(root)],
    candidates: process.env.REPLICA_UPSTREAM ? () => [] : desktopCandidates});
  async function bind(server, ip) {
    server.on('error', error => log('局域网监听：' + error.message));
    server.listen(port,ip);
    await once(server,'listening');
    return server;
  }
  if (process.platform === 'darwin' && !process.argv[2]) {
    const result = spawnSync('/usr/sbin/scutil', ['--get','LocalHostName'], {encoding:'utf8'});
    if (result.status !== 0) throw new Error('无法读取 Mac 的 Bonjour 名称');
    const name = result.stdout.trim().toLowerCase() + '.local';
    let registration;
    function advertise(online) {
      if (!online) { registration?.kill(); registration=undefined; return; }
      if (registration) return;
      // Without an advertised service macOS can withhold its local hostname's address record.
      const child = spawn('/usr/bin/dns-sd',['-R','DSH Mobile','_dsh-mobile._tcp','local.',String(port)],{stdio:'ignore'});
      registration=child;
      child.once('error', error => log('Bonjour 广播失败：'+error.message));
      child.once('close', () => { if (registration === child) registration=undefined; });
    }
    const life = new AbortController();
    let lanDns;
    const state = stateRoot(dshHome(root));
    const discovery = process.env.REPLICA_DISCOVERY;
    const enrolled = existsSync(join(state,'computer-discovery.json')) || existsSync(join(root,'discovery-enabled'));
    if (!process.env.REPLICA_UPSTREAM && (discovery === 'on' || (!discovery && enrolled)) && hasStandaloneLan(root)) {
      const {writer} = computerKeys(state);
      lanDns = directoryLanDns({id:await digestToken(writer),writer,available:() => !life.signal.aborted,signal:life.signal});
    }
    const watcher = startBonjourLan({root,name,port,handler,bind,log,advertise,lanDns});
    let closing = false;
    const shutdown = () => {
      if (closing) return;
      closing = true; life.abort(); void watcher.close().catch(error => log(error.message));
    };
    process.once('SIGTERM',shutdown); process.once('SIGINT',shutdown);
    return;
  }
  const addresses = Object.values(networkInterfaces()).flat().filter(row => !row.internal && row.family === 'IPv4')
    .map(row => row.address).filter(privateIPv4);
  const ip = process.argv[2] || (addresses.length === 1 ? addresses[0] : '');
  if (!addresses.includes(ip)) throw new Error('请指定本机局域网 IPv4：' + addresses.join('、'));
  const target = testCertificate(ip), cert = readFileSync(join(target,'server.pem'));
  const expires = new Date(new X509Certificate(cert).validTo);
  if (expires <= Date.now()) throw new Error('局域网 IP 证书已到期，请重新签发或使用自动线路');
  const origin = 'https://'+ip+':'+port;
  const server = await bind(https.createServer({cert,key:readFileSync(join(target,'server.key')), minVersion:'TLSv1.2'},handler(origin)),ip);
  log('iPhone（同一 Wi-Fi） '+origin+'/m/'); log('本地测试 CA '+join(target,'DSH-Mobile-Local.cer'));
  log('CA SHA-256 '+new X509Certificate(readFileSync(join(target,'ca.pem'))).fingerprint256);
  const checkExpiry = () => { if (expires.getTime()-Date.now() <= 7*86400000) log('局域网 IP 测试证书即将或已经到期 '+expires.toISOString()); };
  checkExpiry(); const reminder=setInterval(checkExpiry,86400000).unref(); server.once('close',()=>clearInterval(reminder));
}
start().catch(error => { log(error.message); process.exitCode=1; });
