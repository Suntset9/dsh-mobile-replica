import https from 'node:https';
import { randomUUID, X509Certificate } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { bonjourTLS } from './bonjour-tls.js';
import { followLanAddresses } from './lan-listener.js';
import { readStoredJson, saveStoredJson } from './store.js';
import { trustedLan } from './trusted-lan.js';

export function startBonjourLan({root, name, port, handler, bind, log, addresses, advertise, lanDns}) {
  const stable = new URL('https://'+name+':'+port), origin = stable.origin, main = handler(origin);
  const stateFile = join(root,'lan-listener.json'), instance = randomUUID();
  const managed = lanDns && new URL('https://'+lanDns.name+':'+port);
  const managedHandler = managed && handler(managed.origin);
  let active = [], closed = false;
  const trusted = lanDns && trustedLan({root,...lanDns,log,changed() {
    if (!closed && active.length) publish();
  }});
  function publish() {
    const current = trusted?.ready(active) ? managed.origin : origin;
    saveStoredJson(stateFile, {instance, origin:current, addresses:active, updatedAt:Date.now()});
  }
  let tls = bonjourTLS(root, name);
  log('局域网入口 '+(managed?.origin || origin)+'/m/');
  if (!managed) log('iPhone 信任证书 '+tls.certificate);
  const renew = setInterval(() => {
    try { tls = bonjourTLS(root,name); } catch (error) { log('更新局域网证书失败：'+error.message); }
  }, 86400000);
  const watcher = followLanAddresses({ addresses, log, async listen(ip) {
    const direct = new URL('https://'+ip+':'+port);
    const legacy = join(root,'tls',ip);
    let options = tls.options;
    if (existsSync(join(legacy,'server.pem'))) {
      const cert = readFileSync(join(legacy,'server.pem'));
      if (Date.parse(new X509Certificate(cert).validTo) > Date.now()) options = {cert,key:readFileSync(join(legacy,'server.key'))};
    }
    const legacyHandler = handler(direct.origin);
    return bind(https.createServer({...options, minVersion:'TLSv1.2', SNICallback(servername, done) {
      const sni = servername.toLowerCase();
      if (managed && sni === managed.hostname) return done(null,trusted.context());
      done(null,sni === name ? tls.context : undefined);
    }}, (req,res) => {
      const host = req.headers.host?.toLowerCase();
      if (managed && host === managed.host && req.socket.servername?.toLowerCase() === managed.hostname && trusted.context())
        return managedHandler(req,res);
      if (host === stable.host) return main(req,res);
      if (host === direct.host) return legacyHandler(req,res);
      res.writeHead(403).end();
    }), ip);
  }, report(addresses) {
    advertise?.(addresses.length > 0);
    // A second invocation which lost the bind must never withdraw the live service.
    if (!addresses.length && readStoredJson(stateFile)?.instance !== instance) return;
    active = addresses;
    publish();
    if (!closed) void trusted?.refresh(active);
  }});
  return {refresh:watcher.refresh, close() {closed = true; trusted?.close(); clearInterval(renew); return watcher.close();}};
}
