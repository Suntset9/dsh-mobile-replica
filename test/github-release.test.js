import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {releaseChecker, scheduleReleaseChecks} from '../lib/github-release.js';
import {createPanel} from '../lib/panel.js';

test('desktop checks the public stable release once, comparing numeric versions and never applying it',async()=>{
  let tag='v0.23.10', calls=0, now=0, failed=false;
  const check=releaseChecker(()=>'0.23.9',async(url,init)=>{
    assert.equal(url,'https://api.github.com/repos/Suntset9/dsh-mobile-replica/releases/latest');
    assert.equal(init.headers.Authorization,undefined);assert.equal(init.redirect,'error');calls++;
    return failed?new Response(null,{status:429}):Response.json({tag_name:tag});
  },()=>now);
  const [a,b]=await Promise.all([check(),check()]);assert.equal(calls,1);assert.deepEqual(a,b);assert.ok(a.available);
  assert.equal(a.url,'https://github.com/Suntset9/dsh-mobile-replica/releases/tag/v0.23.10');
  for(const next of ['v0.23.8','v0.23.9']) { tag=next; now+=900001; assert.equal((await check()).available,false); }
  tag='v0.24.0-rc.1'; now+=900001;assert.ok((await check()).unavailable);
  failed=true;now+=60001;assert.ok((await check()).unavailable);
  failed=false;tag='v0.24.0';now+=60001;assert.ok((await check()).available);
});

test('manual and scheduled checks coalesce; dismissals survive a host restart and apply only to that version', async t => {
  const root = await mkdtemp(join(tmpdir(), 'release-notice-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  let calls = 0, fail = false, tag = 'v1.1.0';
  const check = releaseChecker(() => '1.0.0', async () => {
    calls++;
    return fail ? new Response(null, {status:503}) : Response.json({tag_name:tag});
  });
  const panel = () => createPanel({root, check, updater:{status:()=>({phase:'idle'})}});
  const first = panel();
  assert.equal(first.releaseNotice().latest, undefined);
  assert.equal(calls, 0);
  await check();
  first.dismissRelease('1.1.0');
  const reopened = panel();
  assert.equal(reopened.releaseNotice().dismissed, true);
  assert.equal((await reopened.release()).available, true);
  assert.equal(calls, 1);
  fail = true;
  const [manual, concurrent] = await Promise.all([check({force:true}), check()]);
  assert.deepEqual(manual, concurrent);
  assert.equal(manual.unavailable, true);
  assert.equal(manual.latest, '1.1.0');
  assert.equal(calls, 2);
  fail = false;
  tag = 'v1.2.0';
  await check({force:true});
  assert.equal(reopened.releaseNotice().dismissed, false);
  assert.equal(reopened.releaseNotice().unavailable, undefined);
  assert.throws(() => reopened.dismissRelease('1.1.0'), {status:409});
  assert.equal(calls, 3);
});

test('desktop timer checks on startup and hourly, retries offline, and releases the timer on unload', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  let calls = 0, failed = false;
  const stop = scheduleReleaseChecks(async () => { calls++; return {unavailable:failed}; });
  async function advance(ms) { t.mock.timers.tick(ms); await Promise.resolve(); }
  await advance(14999); assert.equal(calls, 0);
  await advance(1); assert.equal(calls, 1);
  failed = true;
  await advance(3600000); assert.equal(calls, 2);
  await advance(299999); assert.equal(calls, 2);
  failed = false;
  await advance(1); assert.equal(calls, 3);
  await advance(300000); assert.equal(calls, 3);
  stop(); await advance(3600000); assert.equal(calls, 3);
});
