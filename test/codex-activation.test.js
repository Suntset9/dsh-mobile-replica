import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { engineSwitcher, nextRuntime, nominateRuntime } from '../lib/codex/activation.js';

test('Codex keeps the old engine on failed activation and ignores altered nominations', async t => {
  const root = await mkdtemp(join(tmpdir(),'codex-activation-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const config = {root,key:'test-only'};
  const dir = join(root,'bundle','lib','codex');
  await mkdir(dir,{recursive:true});
  await mkdir(join(root,'bundle','scripts'));
  await writeFile(join(root,'bundle','package.json'),'{"type":"module"}');
  await writeFile(join(dir,'runtime.js'),"export const version='1.1.0'; export function startEngine(){throw Error('unavailable');}");
  const file = join(root,'codex-runtime-harness.json');
  const entry = join(root,'bundle','scripts','codex-mobile.js');
  nominateRuntime(config,'harness',entry,'1.1.0');
  const signed = JSON.parse(await readFile(file));
  await writeFile(file,JSON.stringify({...signed,version:'2.0.0'}));
  assert.equal(nextRuntime(config,'1.0.0'),undefined);
  await writeFile(file,JSON.stringify(signed));
  let status, starts=0, stops=0;
  const owner = engineSwitcher(config,{},{
    version:'1.0.0',
    startEngine(config,{activation}) {
      starts++; status=activation;
      return {close:()=>stops++,busy:()=>false,handle:(_req,res)=>res.end('original')};
    },
  });
  await owner.start(); await Promise.all([owner.check(),owner.check()]);
  assert.equal(status().phase,'failed');
  assert.match(status().message,/unavailable/);
  assert.equal(starts,2); assert.equal(stops,1);
  let reply;
  await owner.handle({url:'/api/m/v1/info'},{end:value=>reply=value});
  assert.equal(reply,'original');
  await owner.check(); assert.equal(starts,2);
  await owner.close();
});
