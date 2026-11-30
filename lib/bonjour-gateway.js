import https from 'node:https';
import { randomUUID, X509Certificate } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { bonjourTLS } from './bonjour-tls.js';
import { followLanAddresses } from './lan-listener.js';
import { readStoredJson, saveStoredJson } from './store.js';

export function startBonjourLan({root, name, port, handler, bind, log, addresses, advertise}) {
  const stable = new URL('https://'+name+':'+port), origin = stable.origin, main = handler(origin);
  const stateFile = join(root,'lan-listener.json'), instance = randomUUID();
  let tls = bonjourTLS(root, name);
  log('固定局域网入口 '+origin+'/m/'); log('iPhone 信任证书 '+tls.certificate);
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
      done(null, servername.toLowerCase() === name ? tls.context : undefined);
    }}, (req,res) => {
      const host = req.headers.host?.toLowerCase();
      if (host === stable.host) return main(req,res);
      if (host === direct.host) return legacyHandler(req,res);
      res.writeHead(403).end();
    }), ip);
  }, report(addresses) {
    advertise?.(addresses.length > 0);
    // A second invocation which lost the bind must never withdraw the live service.
    if (!addresses.length && readStoredJson(stateFile)?.instance !== instance) return;
    saveStoredJson(stateFile, {instance, origin, addresses, updatedAt:Date.now()});
  }});
  return {refresh:watcher.refresh, close() {clearInterval(renew); return watcher.close();}};
}
