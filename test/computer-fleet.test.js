import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { fleetFixture } from './fixtures/computer-fleet.js';
import { digestToken } from '../public/computer-routes.js';
import { fleetMembers } from '../public/computer-fleet.js';

const token = () => randomBytes(32).toString('base64url');
test('a shared inventory requires an enrolled owner, a single-use browser grant and fresh service heartbeats',async () => {
  const {call,heartbeat,parent,parentWriter,grant,box} = await fleetFixture();
  const writer = token(), id = await digestToken(writer), path = 'fleets/' + id;
  const stamp = Date.now(), record = {stamp,box,slots:[parent]};
  const publish = headers => call(path,'PUT',writer,record,headers);
  const admission = {'X-Directory-Parent':parent,'X-Directory-Grant':grant};
  assert.equal((await publish()).status,403);
  assert.equal((await publish(admission)).status,403);
  assert.equal((await heartbeat(stamp)).status,200);
  assert.equal((await publish(admission)).status,200);
  assert.equal((await publish(admission)).status,409);
  assert.equal((await call(path,'GET')).status,403);
  const ticket=token(), reader=token(), other=token();
  const readerHash=await digestToken(reader), otherHash=await digestToken(other);
  assert.equal((await call(path+'/invite','POST',other,{hash:await digestToken(ticket)})).status,403);
  assert.equal((await call(path+'/invite','POST',writer,{hash:await digestToken(ticket)})).status,200);
  const claim = hash => call(path+'/claim','POST',ticket,{reader:hash});
  const [a,b]=await Promise.all([claim(readerHash),claim(otherHash)]);
  assert.deepEqual([a.status,b.status].sort(),[200,410]);
  const viewer=a.ok ? reader : other;
  assert.equal((await claim(await digestToken(viewer))).status,200); // lost success response
  const live=await (await call(path,'GET',viewer)).json();
  assert.deepEqual(live.box,box);
  assert.deepEqual(Object.keys(live.presence),[parent]);
  assert.ok(live.now - live.presence[parent].seen < 5000);
  assert.equal((await call(path,'PUT',viewer,record)).status,403);
  assert.equal((await call(path+'/readers','DELETE',viewer)).status,403);
  assert.equal((await call(parent+'/stopped','POST',viewer,{stamp})).status,403);
  assert.equal((await call(parent+'/stopped','POST',parentWriter,{stamp})).status,200);
  assert.ok((await (await call(path,'GET',viewer)).json()).presence[parent].stopped);
  assert.equal((await heartbeat(stamp+1)).status,200);
  assert.equal((await call(parent+'/stopped','POST',parentWriter,{stamp})).status,409);
  assert.equal((await (await call(path,'GET',viewer)).json()).presence[parent].stopped,0);
  assert.equal((await call(path+'/readers','DELETE',writer)).status,200);
  assert.equal((await call(path,'GET',viewer)).status,403);
  assert.equal((await claim(await digestToken(viewer))).status,410);
});
test('fleet exports only display fields and opaque heartbeat slots, including legacy pairings', () => {
  const host = token(), slot = token();
  const device={hid:host,id:token(),keys:{up:'private',down:'private'},label:'Studio · Codex',engine:'codex',
    tier:'full',discovery:{id:slot,key:token()},admission:{parent:slot,token:token()}};
  assert.deepEqual(fleetMembers([device]),[{host,label:device.label,engine:'codex',slot}]);
  assert.deepEqual(fleetMembers([{host,id:'old'}]),[{host,label:'',engine:'dsh',slot:''}]);
});
