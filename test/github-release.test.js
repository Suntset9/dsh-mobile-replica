import test from 'node:test';
import assert from 'node:assert/strict';
import {releaseChecker} from '../lib/github-release.js';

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
