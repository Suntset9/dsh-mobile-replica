import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomBytes, X509Certificate} from 'node:crypto';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, win32} from 'node:path';
import {request} from 'node:https';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {windowsDriveList, directoryCrumbs, projectDirectories, createProjectDirectory} from '../lib/workspace.js';
import {windowsLanAddresses, startWindowsLan} from '../lib/windows-lan.js';

test('Windows picker keeps available drive letters, mapped drives and UNC breadcrumbs',async()=>{
  const visible=['C:\\','E:\\','Z:\\'];
  const drives=await windowsDriveList(async path=>{
    if (!visible.includes(path)) throw Error('empty drive');
    return {isDirectory:()=>true};
  });
  assert.deepEqual(drives.map(d=>d.path),visible);
  assert.deepEqual(directoryCrumbs('E:\\工作\\一月',win32).map(x=>x.path),['E:\\','E:\\工作','E:\\工作\\一月']);
  assert.deepEqual(directoryCrumbs('\\\\computer\\share\\项目',win32).map(x=>x.path),['\\\\computer\\share\\','\\\\computer\\share\\项目']);
});
test('Windows lists and browses an actual additional volume', {skip:process.platform!=='win32'}, async t=>{
  const before=await projectDirectories('/');
  assert.equal(before.roots,true);
  const used=before.folders.map(d=>d.path[0].toUpperCase());
  const letter=Array.from('ZYXWVUTSRQPONMLKJIHG').find(d=>!used.includes(d));
  assert.ok(letter);
  const temp=await mkdtemp(join(tmpdir(),'dsh-picker-'));
  t.after(()=>rm(temp,{recursive:true,force:true}));
  execFileSync('subst',[letter+':',temp]); t.after(()=>execFileSync('subst',[letter+':','/d']));
  const drive=letter+':\\';
  assert.ok((await projectDirectories('/')).folders.some(d=>d.path===drive));
  await createProjectDirectory(drive,'project');
  const browse=await projectDirectories(drive);
  assert.equal(browse.crumbs[0].path,drive);
  assert.ok(browse.folders.some(d=>d.path===drive+'project'));
});
test('Windows network selection discards virtual adapters and public addresses',()=>{
  const row=address=>[{family:'IPv4',address,internal:false}];
  assert.deepEqual(windowsLanAddresses({Ethernet:row('192.168.1.12'),'Wi-Fi':row('10.0.0.2'),
    'vEthernet (WSL)':row('172.20.0.2'),Public:row('8.8.8.8')}),['10.0.0.2','192.168.1.12']);
});
test('Windows LAN listener survives adapter changes with the same trusted certificate and desktop routes stay private', async t=>{
  const root=await mkdtemp(join(tmpdir(),'dsh-windows-lan-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const ip='127.0.0.1', next=process.platform==='win32'?'127.0.0.2':ip;
  const reserve=()=>new Promise(resolve=>{const s=createServer();s.listen(0,ip,()=>resolve(s));});
  const blocked=await reserve(), free=await reserve(), first=blocked.address().port, second=free.address().port;
  free.close();await once(free,'close');
  let adapters=[ip], changed=0;
  const reports=[],log=[];
  const lan=startWindowsLan({root,hostId:randomBytes(32).toString('base64url'),ports:[first,second],
    addresses:()=>adapters,log:s=>log.push(s),advertise:(name,address)=>{reports.push([name,address]);return ()=>{};},
    changed:()=>changed++,handle:(_req,res)=>res.end('fixture')});
  try {
    await lan.refresh();
    const status=()=>readFile(join(root,'lan-listener.json'),'utf8').then(JSON.parse);
    const state=await status();
    assert.deepEqual(state.addresses,[ip],log.join('\n'));
    const origin=new URL(state.origin);
    assert.equal(Number(origin.port),second);
    const ca=new X509Certificate(await readFile(join(root,'tls',origin.hostname,'DSH-Mobile-LAN.cer'))).toString();
    const get=(address,path)=>new Promise((resolve,reject)=>{
      const req=request({host:address,port:second,path,servername:origin.hostname,ca,agent:false,headers:{host:origin.host}},res=>{
        res.resume();res.on('end',()=>resolve(res.statusCode));
      });req.on('error',reject);req.end();
    });
    assert.equal(await get(ip,'/api/m/v1/health'),200);
    assert.equal(await get(ip,'/m/panel/update'),404);
    adapters=[];await lan.refresh();assert.deepEqual((await status()).addresses,[]);
    await assert.rejects(get(ip,'/api/m/v1/health'));
    adapters=[next];await lan.refresh();
    const reattached=await status();
    assert.deepEqual(reattached.addresses,[next]);
    // A newly-free port is valid when switching networks. Occupy the first candidate on Windows too.
    if (reattached.origin!==state.origin) {
      assert.equal(new URL(reattached.origin).hostname,origin.hostname);
      assert.equal(new URL(reattached.origin).port,String(first));
    } else assert.equal(await get(next,'/api/m/v1/health'),200);
    assert.equal(reports.at(-1)[1],next);assert.ok(changed>=3);
  } finally {await lan.close();blocked.close();}
});
