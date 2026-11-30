import { execFileSync } from 'node:child_process';
import { randomBytes, X509Certificate } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createSecureContext } from 'node:tls';

const day = 86400000;
const hostPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.local$/;
function openssl(cwd, ...args) {
  execFileSync('openssl', args, {cwd, stdio:['ignore','pipe','pipe']});
}

// One local trust anchor survives address changes and leaf renewals. Only the DER certificate is shared.
export function bonjourTLS(data, name, now = Date.now()) {
  if (!hostPattern.test(name)) throw new Error('Bonjour 名称无效');
  const parent = join(data, 'tls');
  const dir = join(parent, 'bonjour');
  mkdirSync(parent, {recursive:true, mode:0o700});
  if (!existsSync(dir)) {
    const staging = mkdtempSync(join(parent,'bonjour-ca-'));
    try {
      writeFileSync(join(staging,'ca.cnf'), '[req]\ndistinguished_name=dn\nprompt=no\n[dn]\nCN=DSH Mobile LAN '+name+'\n[ca]\nbasicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\nnameConstraints=critical,permitted;DNS:.local,excluded;IP:0.0.0.0/0.0.0.0,excluded;IP:0:0:0:0:0:0:0:0/0:0:0:0:0:0:0:0\n');
      openssl(staging,'req','-x509','-newkey','rsa:2048','-nodes','-sha256','-days','3650','-keyout','ca.key','-out','ca.pem','-config','ca.cnf','-extensions','ca');
      chmodSync(join(staging,'ca.key'),0o600);
      openssl(staging,'x509','-in','ca.pem','-outform','DER','-out','DSH-Mobile-Local.cer');
      try { renameSync(staging,dir); }
      catch (error) { if (!['ENOTEMPTY','EEXIST'].includes(error.code) || !existsSync(join(dir,'ca.pem'))) throw error; }
    } finally { rmSync(staging,{recursive:true,force:true}); }
  }
  const ca = new X509Certificate(readFileSync(join(dir,'ca.pem')));
  if (Date.parse(ca.validTo) <= now + day) throw new Error('局域网根证书已到期，需要重新签发并在 iPhone 信任');
  const path = join(dir,name+'.pem');
  let bundle = existsSync(path) ? readFileSync(path) : null;
  const old = bundle && new X509Certificate(bundle);
  if (!old || !old.checkHost(name) || !old.verify(ca.publicKey) || Date.parse(old.validTo) < now + 14*day) {
    const tmp = mkdtempSync(join(dir,'issue-'));
    try {
      writeFileSync(join(tmp,'server.cnf'),'[server]\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:'+name+'\n');
      openssl(tmp,'req','-new','-newkey','rsa:2048','-nodes','-keyout','key.pem','-out','req.pem','-subj','/CN='+name);
      openssl(tmp,'x509','-req','-in','req.pem','-CA',join(dir,'ca.pem'),'-CAkey',join(dir,'ca.key'),'-set_serial','0x'+randomBytes(16).toString('hex'),'-days','365','-sha256','-extfile','server.cnf','-extensions','server','-out','cert.pem');
      bundle = Buffer.concat([readFileSync(join(tmp,'cert.pem')),readFileSync(join(tmp,'key.pem'))]);
      writeFileSync(join(tmp,'bundle.pem'),bundle,{mode:0o600});
      renameSync(join(tmp,'bundle.pem'),path);
    } finally { rmSync(tmp,{recursive:true,force:true}); }
  }
  const options = {cert:new X509Certificate(bundle).toString(), key:bundle};
  return {options, context:createSecureContext(options), certificate:join(dir,'DSH-Mobile-Local.cer')};
}
