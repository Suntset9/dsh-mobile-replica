// Windows machines installed from GitHub or ZIP need neither Bonjour nor openssl on PATH.
import https from 'node:https';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { networkInterfaces } from 'node:os';
import forge from 'node-forge';
import mdns from 'multicast-dns';
import { followLanAddresses, macLanAddresses } from './lan-listener.js';
import { trustedLan } from './trusted-lan.js';
import { privateIPv4 } from './lan-address.js';
import { desktopOnly, mobileOrigin, routeOrigins } from './routes.js';
import { readStoredJson, saveStoredJson } from './store.js';
import { directoryOrigin, lanPorts, trustedLanShell } from '../public/computer-routes.js';

export function windowsLanAddresses(interfaces = networkInterfaces()) {
  const addresses = Object.entries(interfaces)
    .filter(([name]) => !/loopback|vethernet|virtualbox|vmware|wsl|tailscale|wireguard/i.test(name))
    .flatMap(([, rows]) => (rows || []).filter(row => !row.internal && privateIPv4(row.address)).map(row => row.address));
  return [...new Set(addresses)].sort();
}

function certificate(name, ca, issuerKey, issuer) {
  const {publicKey, privateKey} = generateKeyPairSync('rsa', {modulusLength:2048,
    publicKeyEncoding:{type:'spki',format:'pem'},privateKeyEncoding:{type:'pkcs1',format:'pem'}});
  const pki = forge.pki, cert = pki.createCertificate();
  cert.publicKey = pki.publicKeyFromPem(publicKey);
  cert.serialNumber = '01' + randomBytes(15).toString('hex');
  cert.validity.notBefore = new Date(Date.now() - 300000);
  cert.validity.notAfter = new Date(Date.now() + (ca ? 3650 : 360)*86400000);
  cert.setSubject([{name:'commonName',value:ca ? 'DSH Mobile LAN '+name : name}]);
  cert.setIssuer(issuer?.subject.attributes || cert.subject.attributes);
  const extensions = [{name:'basicConstraints',critical:true,cA:ca,...(ca ? {pathLenConstraint:0} : {})},
    {name:'keyUsage',critical:true,keyCertSign:ca,cRLSign:ca,digitalSignature:!ca,keyEncipherment:!ca},
    {name:'subjectKeyIdentifier'}];
  if (ca) {
    const a = forge.asn1, seq = items => a.create(0,16,true,items);
    const ctx = (tag, contents) => a.create(128,tag,Array.isArray(contents),contents);
    extensions.push({id:'2.5.29.30',critical:true,value:a.toDer(seq([
      ctx(0,[seq([ctx(2,name)])]),ctx(1,[seq([ctx(7,'\0'.repeat(8))]),seq([ctx(7,'\0'.repeat(32))])])
    ])).getBytes()});
  } else extensions.push({name:'extKeyUsage',serverAuth:true},{name:'subjectAltName',altNames:[{type:2,value:name}]});
  cert.setExtensions(extensions);
  cert.sign(issuerKey || pki.privateKeyFromPem(privateKey), forge.md.sha256.create());
  return {cert:pki.certificateToPem(cert),key:privateKey};
}

export function windowsLanTLS(root, name) {
  if (!/^dsh-[a-z0-9-]{8,32}\.local$/.test(name)) throw new Error('局域网主机名无效');
  const parent = join(root,'tls'), dir = join(parent,name);
  mkdirSync(parent,{recursive:true,mode:0o700});
  if (!existsSync(dir)) {
    const stage = mkdtempSync(join(parent,'issue-'));
    try {
      const ca = certificate(name,true);
      writeFileSync(join(stage,'issuer.key'),ca.key,{mode:0o600});
      writeFileSync(join(stage,'issuer.pem'),ca.cert);
      writeFileSync(join(stage,'DSH-Mobile-LAN.cer'),new X509Certificate(ca.cert).raw);
      try { renameSync(stage,dir); } catch (e) { if (!existsSync(join(dir,'issuer.pem'))) throw e; }
    } finally { rmSync(stage,{recursive:true,force:true}); }
  }
  const file = join(dir,'server.pem');
  let bundle = existsSync(file) && readFileSync(file,'utf8');
  if (!bundle || Date.parse(new X509Certificate(bundle).validTo) < Date.now()+14*86400000) {
    const leaf = certificate(name,false,forge.pki.privateKeyFromPem(readFileSync(join(dir,'issuer.key'),'utf8')),
      forge.pki.certificateFromPem(readFileSync(join(dir,'issuer.pem'),'utf8')));
    bundle = leaf.cert + leaf.key;
    const temp = file + '.' + randomBytes(8).toString('hex');
    writeFileSync(temp,bundle,{mode:0o600}); renameSync(temp,file);
  }
  return {key:bundle, cert:new X509Certificate(bundle).toString(), caPath:join(dir,'DSH-Mobile-LAN.cer')};
}

function advertiseAddress(name, ip, log, port, service) {
  if (process.platform === 'darwin') {
    const iface = Object.entries(networkInterfaces()).find(([, addresses]) =>
      addresses?.some(entry => entry.address === ip))?.[0];
    let child, retry, closed = false;
    function register() {
      child = spawn('/usr/bin/dns-sd', [
        ...(iface ? ['-i', iface] : []), '-P', (service === 'dsh' ? 'DSH' : 'Codex') + ' Mobile ' + name.split('.')[0],
        service === 'dsh' ? '_dsh-mobile._tcp' : '_codex-mobile._tcp', 'local.', String(port), name + '.', ip,
      ], { stdio:'ignore' });
      child.once('error', error => log('Bonjour 广播失败：' + error.message));
      child.once('close', () => {
        if (!closed) { retry = setTimeout(register, 5000); retry.unref(); }
      });
    }
    register();
    const stop = () => { closed = true; clearTimeout(retry); child.kill(); };
    process.once('exit',stop);
    return () => { process.removeListener('exit',stop); stop(); };
  }
  const dns = mdns({interface:ip,bind:'0.0.0.0',multicast:true});
  const answer = ttl => ({answers:[{type:'A',name,data:ip,ttl,flush:true}]});
  dns.on('error',e=>log('局域网名称广播：'+e.message));
  dns.on('warning',e=>log('局域网名称广播：'+e.message));
  dns.on('ready',()=>dns.respond(answer(30)));
  dns.on('query',(packet, remote)=>{
    if (packet.questions.some(q=>q.name.toLowerCase().replace(/\.$/,'')===name && ['A','ANY'].includes(q.type)))
      dns.respond(answer(30),remote.port===5353 ? undefined : remote);
  });
  return () => dns.respond(answer(0),()=>dns.destroy());
}

export function startWindowsLan({root,hostId,handle,changed,lanDns,log=()=>{},addresses=process.platform==='darwin' ? macLanAddresses : windowsLanAddresses,advertise=advertiseAddress,ports=lanPorts,stateFile=join(root,'lan-listener.json'),service='codex'}) {
  const name = 'dsh-'+Buffer.from(hostId,'base64url').toString('hex').slice(0,16)+'.local';
  const instance = randomBytes(16).toString('hex');
  const listeners = new Map();
  let tls, port, last = '', renewAfter = 0;
  let current = [], closed = false;
  const trusted = lanDns && trustedLan({root,...lanDns,log,changed:() => { if (!closed) publish(current); }});
  function publish(active) {
    if (!active.length && readStoredJson(stateFile)?.instance!==instance) return;
    const legacy = 'https://'+name+':'+port;
    const origin = trusted?.ready(active) ? 'https://'+trusted.name+':'+port : legacy;
    saveStoredJson(stateFile,{instance,origin,addresses:active,updatedAt:Date.now()});
    const signature = JSON.stringify([origin,active]);
    if (signature!==last) { last=signature; changed?.(); }
  }
  const watcher = followLanAddresses({addresses,log,async listen(ip) {
    tls = windowsLanTLS(root,name);
    const sharingPort = [...listeners.values()].some(server=>server.listening);
    const candidates = sharingPort ? [port] : [...new Set([port,...ports].filter(Boolean))];
    for (const candidate of candidates) {
      const legacyHost = name+':'+candidate;
      const publicHost = trusted && trusted.name+':'+candidate;
      const server = https.createServer({...tls,minVersion:'TLSv1.2',
        SNICallback:(sni,done) => done(null,sni === trusted?.name ? trusted.context() : undefined)
      }, async (req,res)=>{
        try {
          const target = req.headers.host?.toLowerCase();
          if (target !== legacyHost && !(publicHost && target === publicHost && req.socket.servername === trusted.name && trusted.context()))
            return res.writeHead(403).end();
          const origin = 'https://'+target;
          const url = new URL(req.url,origin);
          if (url.origin!==origin || desktopOnly(url.pathname) || !/^\/(?:m(?:\/|$)|api\/m\/v1\/|ext\/)/.test(url.pathname)) return res.writeHead(404).end();
          const source = req.headers.origin;
          const origins = [directoryOrigin,...routeOrigins(root)];
          if (source && !origins.includes(source) && await trustedLanShell(source)) origins.push(source);
          if (!mobileOrigin(req,res,url.pathname,origin,()=>origins)) return;
          delete req.headers.origin;
          await handle(req,res);
        } catch { if (!res.headersSent) res.writeHead(503); res.end(); }
      });
      server.listen(candidate,ip);
      try { await once(server,'listening'); }
      catch (e) { server.close(); if (!sharingPort && e.code==='EADDRINUSE') continue; throw e; }
      let stop;
      try { stop=advertise(name,ip,log,candidate,service); } catch (e) { log('局域网广播未就绪：'+e.message); }
      port=candidate; listeners.set(ip,server);
      server.on('error',e=>log(e.message));
      server.once('close',()=>{if(listeners.get(ip)===server) listeners.delete(ip);stop?.();});
      return server;
    }
    throw new Error('局域网候选端口均被占用');
  },report(active) {
    current = active;
    if (active.length && Date.now()>=renewAfter) {
      const updated=windowsLanTLS(root,name);
      for (const server of listeners.values()) server.setSecureContext(updated);
      renewAfter=Date.now()+86400000;
    }
    publish(active);
    if (!closed) void trusted?.refresh(active);
  }});
  return {refresh:watcher.refresh,async close(){closed=true;trusted?.close();await watcher.close();}};
}
