import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createLanLog } from '../lib/lan-log.js';
import { prepareLan } from '../scripts/prepare-lan.js';
import { prepareVps } from '../scripts/prepare-vps.js';

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'replica-ops-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('managed LAN logging rolls over and retains the last two generations', t => {
  const root = temp(t), file = join(root, 'lan.log');
  const log = createLanLog(file, 70);
  for (const message of ['first generation', 'second generation', 'last generation']) log(message);
  assert.match(readFileSync(file, 'utf8'), /last generation/);
  assert.match(readFileSync(file + '.1', 'utf8'), /second generation/);
  assert.deepEqual(readdirSync(root).sort(), ['lan.log', 'lan.log.1']);
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test('LAN install uses the existing service label and the named TLS listener can run alongside it', async t => {
  const root = temp(t), output = join(root, 'deploy');
  const before = await prepareLan({ root, output });
  const legacy = readFileSync(before, 'utf8');
  assert.match(legacy, /<string>com\.dsh\.mobile\.lan<\/string>/);
  assert.match(legacy, /REPLICA_LAN_LOG/);
  assert.doesNotMatch(legacy, /Standard(?:Out|Error)Path/);
  const config = {root, output, ip: '192.168.1.10', domain: 'lan.example.com', caddy: '/some/caddy', dnsConfig: join(root, 'private dns')};
  const named = await prepareLan(config);
  assert.notEqual(before, named);
  assert.equal(readFileSync(before, 'utf8'), legacy);
  const site = readFileSync(join(output, 'Caddyfile.lan'), 'utf8');
  assert.match(site, /lan\.example\.com:3444/);
  assert.match(site, /bind 192\.168\.1\.10/);
  assert.ok(site.includes('import "' + config.dnsConfig + '"'));
  assert.match(site, /reverse_proxy 127\.0\.0\.1:4344/);
  assert.match(site, /respond @panel 403/);
  await assert.rejects(prepareLan({ ...config, dnsConfig: '' }));
  await assert.rejects(prepareLan({ ...config, dnsConfig: '/tmp/*.dns' }));
  await assert.rejects(prepareLan({ ...config, ip: '0.0.0.0' }));
});

test('sshd keepalives apply to the selected tunnel user and older invocations preserve their SSH alias', async t => {
  const root = temp(t);
  const config = { root, domain: 'mobile.example.com', sshHost: 'my-relay' };
  const dir = await prepareVps({ ...config, sshUser: 'mobile-tunnel' });
  const sshd = join(dir, 'sshd-tunnel.conf');
  const template = readFileSync(sshd, 'utf8');
  assert.match(template, /^Match User mobile-tunnel\n/);
  assert.match(template, /ClientAliveInterval 15\n\s+ClientAliveCountMax 3/);
  assert.match(template, /PermitListen 127\.0\.0\.1:14344/);
  const plist = join(dir, 'local.dsh-mobile-replica.tunnel.plist');
  assert.match(readFileSync(plist, 'utf8'), /<string>-l<\/string><string>mobile-tunnel<\/string>/);
  await prepareVps(config);
  assert.doesNotMatch(readFileSync(sshd, 'utf8'), /^(?!#).+/m);
  assert.doesNotMatch(readFileSync(plist, 'utf8'), /<string>-l<\/string>/);
  await assert.rejects(prepareVps({ ...config, sshUser: '*' }));
});
