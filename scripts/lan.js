import { desktopCandidates } from '../lib/desktop-listeners.js';
// Optional iPhone entry. The full DSH web server stays on loopback. No system trust
// settings are changed, and the throwaway CA signing key is deleted after issuance.
import https from 'node:https';
import { privateIPv4 } from '../lib/lan-address.js';
import { createLanLog } from '../lib/lan-log.js';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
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

function start() {
  const addresses = Object.values(networkInterfaces()).flat().filter(i => !i.internal && i.family === 'IPv4')
    .map(i => i.address).filter(privateIPv4);
  const ip = process.argv[2] || (addresses.length === 1 ? addresses[0] : '');
  if (!addresses.includes(ip)) throw new Error('请指定本机局域网 IPv4：' + addresses.join('、'));
  const port = Number(process.env.REPLICA_LAN_PORT || 3443);
  const upstreamPort = Number(process.env.REPLICA_PORT || 3081);
  for (const n of [port, upstreamPort]) if (!Number.isSafeInteger(n) || n < 1 || n > 65535) throw new Error('端口无效');

  // 网关本体跑在别处：显式 REPLICA_UPSTREAM 优先；没给就自动发现 —— 插件挂进桌面宿主后
  // 端口由桌面 webServer 随机分配，每次重启都会变，手工指端口是不现实的。
  const target = testCertificate(ip);
  const cert = readFileSync(join(target, 'server.pem'));
  const expires = new Date(new X509Certificate(cert).validTo);
  if (expires <= Date.now()) throw new Error('局域网 IP 测试证书已于 ' + expires.toISOString() + ' 到期。请使用已部署的域名线路，或重新签发并在手机信任新的测试 CA。');
  const origin = 'https://' + ip + ':' + port;
  const identityFile = join(stateRoot(dshHome(dataRoot())), 'identity.json');
  function expectedKey() {
    if (process.env.REPLICA_UPSTREAM) return undefined; // The operator explicitly selected a single listener.
    try { return JSON.parse(readFileSync(identityFile, 'utf8')).publicKey || null; }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  const fixed = process.env.REPLICA_UPSTREAM?.replace(/\/+$/, '') || 'http://127.0.0.1:' + upstreamPort;
  const server = https.createServer({
    cert, key: readFileSync(join(target, 'server.key')), minVersion: 'TLSv1.2',
  }, createLanHandler({ origin, fixed, expectedKey, log, candidates: process.env.REPLICA_UPSTREAM ? () => [] : desktopCandidates }));
  server.on('error', error => { log('局域网入口启动或监听失败 ' + error.message); process.exitCode = 1; });
  server.listen(port, ip, () => {
    log('iPhone（同一 Wi-Fi） ' + origin + '/m/');
    log('本地测试 CA（仅传此公开文件） ' + join(target, 'DSH-Mobile-Local.cer'));
    log('CA SHA-256 ' + new X509Certificate(readFileSync(join(target, 'ca.pem'))).fingerprint256);
    log('IP 入口测试证书到期时间 ' + expires.toISOString());
    const checkExpiry = () => {
      if (expires.getTime() - Date.now() <= 7 * 86400000)
        log('局域网 IP 测试证书即将或已经到期 ' + expires.toISOString() + '。请检查长期域名线路或安排更换测试 CA。');
    };
    checkExpiry();
    const reminder = setInterval(checkExpiry, 86400000).unref();
    server.once('close', () => clearInterval(reminder));
  });
}

try { start(); }
catch (error) {
  log(error.message);
  process.exitCode = 1;
}
