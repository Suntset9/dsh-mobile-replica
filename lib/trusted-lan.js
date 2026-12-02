import { createPrivateKey, X509Certificate } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createSecureContext } from 'node:tls';
import { setTimeout as delay } from 'node:timers/promises';
import { readStoredJson, saveStoredJson } from './store.js';

const day = 86400000;
async function waitForProof(name, value, signal) {
  const url = new URL('https://cloudflare-dns.com/dns-query');
  url.searchParams.set('name', '_acme-challenge.' + name);
  url.searchParams.set('type', 'TXT');
  for (let i = 0; i < 36; i++) {
    signal.throwIfAborted();
    try {
      const result = await fetch(url, {headers:{Accept:'application/dns-json'}, redirect:'error',
        signal:AbortSignal.any([signal, AbortSignal.timeout(5000)])});
      if (result.ok && (await result.json()).Answer?.some(row => row.type === 16 && row.data === '"' + value + '"')) return;
    } catch { signal.throwIfAborted(); }
    await delay(5000, undefined, { signal });
  }
  throw new Error('域名验证记录尚未生效');
}
async function issueCertificate({name, dir, update, signal}) {
  const {default:acme} = await import('acme-client');
  const account = join(dir,'account.json');
  let accountKey = readStoredJson(account);
  if (!accountKey) {
    try { saveStoredJson(account,(await acme.crypto.createPrivateEcdsaKey()).toString(),true); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    accountKey = readStoredJson(account);
  }
  const client = new acme.Client({directoryUrl:acme.directory.letsencrypt.production,accountKey});
  const key = await acme.crypto.createPrivateEcdsaKey();
  const [,csr] = await acme.crypto.createCsr({commonName:name, altNames:[name]},key);
  const cert = await client.auto({
    csr, termsOfServiceAgreed:true, challengePriority:['dns-01'],
    // The preflight uses HTTPS so hosts on networks blocking outbound DNS can issue as well.
    skipChallengeVerification:true,
    async challengeCreateFn(authz, challenge, proof) {
      if (authz.identifier.value !== name || challenge.type !== 'dns-01') throw new Error('证书域名不匹配');
      await update({action:'present',proof});
      await waitForProof(name,proof,signal);
    },
    async challengeRemoveFn(authz, challenge, proof) {
      if (authz.identifier.value === name && challenge.type === 'dns-01') await update({action:'clear',proof});
    }
  });
  return { key:key.toString(), cert };
}

function parsedCertificate(name, bundle, now) {
  if (!bundle?.cert || !bundle.key) return;
  const leaf = new X509Certificate(bundle.cert);
  const start = Date.parse(leaf.validFrom), end = Date.parse(leaf.validTo);
  if (now < start || now >= end || leaf.checkHost(name,{wildcards:false,subject:'never'}) !== name ||
      !leaf.checkPrivateKey(createPrivateKey(bundle.key))) return;
  return { context:createSecureContext(bundle), end, renewAt:end - Math.min(30*day,(end-start)/3) };
}
export function trustedLan({root, name, available, update, changed, log = () => {}, issue = issueCertificate, now = Date.now}) {
  const dir = join(root,'tls',name);
  mkdirSync(dir,{recursive:true,mode:0o700});
  const file = join(dir,'server.json'), receiptFile = join(dir,'addresses.json');
  let certificate, acknowledged = '', verifiedAt = 0;
  try { certificate = parsedCertificate(name,readStoredJson(file),now()); } catch { /* Renew a damaged cache. */ }
  try {
    const saved = readStoredJson(receiptFile);
    if (Array.isArray(saved?.addresses)) { acknowledged = saved.addresses.join(','); verifiedAt = saved.at; }
  } catch { /* Republish on first connection. */ }
  const life = new AbortController();
  let active = [], job, nextAttempt = 0, failures = 0;
  const context = () => certificate?.end > now() ? certificate.context : undefined;
  function refresh(addresses) {
    addresses = addresses.slice(0,8);
    const key = addresses.join(',');
    if (key !== active.join(',')) { active = [...addresses]; nextAttempt = 0; }
    if (job || life.signal.aborted || !available() || now() < nextAttempt) return job;
    const needsDns = key !== acknowledged || (active.length && now()-verifiedAt >= day);
    const needsCert = active.length && (!certificate || now() >= certificate.renewAt);
    if (!needsDns && !needsCert) return;
    job = (async () => {
      try {
        if (needsDns || !certificate) {
          await update({action:'addresses',addresses});
          life.signal.throwIfAborted();
          saveStoredJson(receiptFile,{addresses,at:now()});
          acknowledged = key; verifiedAt = now();
          changed();
        }
        if (needsCert) {
          const bundle = await issue({name,dir,update,signal:life.signal});
          life.signal.throwIfAborted();
          const parsed = parsedCertificate(name,bundle,now());
          if (!parsed) throw new Error('签发的证书与电脑域名或私钥不匹配');
          saveStoredJson(file,bundle);
          certificate = parsed;
          changed();
        }
        failures = 0; nextAttempt = 0;
      } catch (error) {
        if (!life.signal.aborted) {
          const wait = Math.min(6*3600000, 60000 * 2 ** Math.min(failures++,9));
          nextAttempt = now() + wait;
          log('局域网域名稍后自动重试：' + error.message);
        }
      }
    })().finally(() => { job = undefined; if (key !== active.join(',')) void refresh(active); });
    return job;
  }
  return {name, context, refresh, ready:addresses => !!context() && addresses.length > 0 && acknowledged === addresses.slice(0,8).join(','),
    close:() => life.abort()};
}
