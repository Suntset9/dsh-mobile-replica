import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createServer as createHttps } from 'node:https';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withPhoneHost, until } from './phone-host-fixture.js';

// Both versions and the only configured registry are served by this process on loopback.
const name = 'replica-fixture-bundle',
  root = await mkdtemp(join(tmpdir(), 'replica-market-test-'));
const artifacts = new Map(),
  versions = {},
  server = createServer((req, res) => {
    const path = new URL(req.url, 'http://127.0.0.1').pathname,
      file = artifacts.get(path);
    if (file) {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': file.length });
      res.end(file);
      return;
    }
    if (path === '/index.json') {
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          format: 1,
          title: 'Fixture',
          plugins: [
            {
              name,
              title: 'Mobile fixture',
              versions: Object.keys(versions).map((version) => ({
                version,
                publishTimestamp: 100,
                source: { type: 'npm', registry: base },
              })),
            },
          ],
        })
      );
      return;
    }
    if (path === '/' + name) {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ name, 'dist-tags': { latest: '1.1.0' }, versions }));
      return;
    }
    res.writeHead(404).end();
  });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = 'http://127.0.0.1:' + server.address().port + '/';
const cert = join(root,'ca.pem'), key = join(root,'tls.key'), conf=join(root,'tls.cnf');
await writeFile(conf,'[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=127.0.0.1\n[ext]\nsubjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:TRUE\n');
execFileSync('/usr/bin/openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-config',conf,'-keyout',key,'-out',cert],{stdio:'ignore'});
const https = createHttps({key:await readFile(key),cert:await readFile(cert)},server.listeners('request')[0]);
https.listen(0,'127.0.0.1');await once(https,'listening');
const ownIndex='https://127.0.0.1:'+https.address().port+'/index.json',previousCA=process.env.NODE_EXTRA_CA_CERTS;
process.env.NODE_EXTRA_CA_CERTS=cert;
try {
  const dir = join(root, 'package');
  await mkdir(dir);
  for (const version of ['1.0.0', '1.1.0']) {
    const manifest = {
      name,
      version,
      private: true,
      engines: { dsh: '>=0.2.1-0' },
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    };
    await writeFile(join(dir, 'package.json'), JSON.stringify(manifest));
    await writeFile(join(dir, 'cordis.patch.yml'), '[]\n');
    const packed = execFileSync('/usr/bin/tar', ['-czf', '-', 'package'], {
      cwd: root,
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    });
    const filename = name + '-' + version + '.tgz';
    artifacts.set('/' + filename, packed);
    versions[version] = {
      ...manifest,
      dist: {
        tarball: base + filename,
        integrity: 'sha512-' + createHash('sha512').update(packed).digest('base64'),
      },
    };
  }
  for (const hotReload of [false, true])
    await withPhoneHost(
      async ({ store, client, root: hostRoot }) => {
        store.setTier(client.device.id, 'full');
        if (!hotReload) {
          assert.equal((await client.call('market/list')).available,false);
          await client.call('market/source',{confirm:true,url:ownIndex});
        }
        const list = await client.call('market/list');
        assert.equal(list.available, true);
        const index = list.indexes[0].url;
        const search = await client.call('market/search', { index, query: 'fixture' });
        const [entry] = search.entries;
        assert.equal(entry.defaultVersion, '1.1.0');
        assert.equal(entry.versions.length, 2);
        const install = async (version) => {
          const requestId=crypto.randomUUID();
          const first = await client.call('market/start',{name,index,version,requestId});
          assert.equal(first.state,'running');
          const result=await until(async()=>{
            const job=await client.call('market/progress',{requestId});
            return job.state !== 'running' && job;
          },'宿主安装完成');
          assert.equal(result.state,'done',result.problem);
          assert.equal((await client.call('market/start',{name,index,version,requestId})).state,'done');
          const manifest = JSON.parse(
            await readFile(join(hostRoot, 'home', 'profiles', 'replica', 'package.json'))
          );
          assert.equal(
            manifest.dependencies?.[name],
            version,
            'pinned host dependency ' +
              JSON.stringify({
                error: result.error?.message || result.error,
                code: result.code,
                result: result.packageResult?.output?.slice(-400),
              })
          );
          const installed = (await client.call('market/status')).bundles.find((b) => b.name === name);
          assert.equal(installed.version, version);
          assert.equal(installed.enabled, false);
        };
        await install('1.0.0');
        if (list.canUpdate) {
          await install('1.1.0');
        } else {
          await assert.rejects(
            client.call('market/install', { name, index, version: '1.1.0', requestId: crypto.randomUUID() }),
            { status: 501 }
          );
          assert.equal(
            (await client.call('market/status')).bundles.find((b) => b.name === name).version,
            '1.0.0'
          );
        }
        assert.ok(list.canUpdate || hotReload);

        await client.call('market/remove', { name });
        assert.ok(!(await client.call('market/status')).bundles.some((b) => b.name === name));
      },
      { market: base, privateMarketIndex:ownIndex, hotReload, marketService: hotReload }
    );
  console.log('通过：真实 DSH 市场从临时来源列出两个版本，固定安装、更新及卸载，使用隔离配置及本地包。');
} finally {
  if(previousCA===undefined)delete process.env.NODE_EXTRA_CA_CERTS;else process.env.NODE_EXTRA_CA_CERTS=previousCA;
  https.closeAllConnections();await new Promise(resolve=>https.close(resolve));
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  await rm(root, { recursive: true, force: true });
}
