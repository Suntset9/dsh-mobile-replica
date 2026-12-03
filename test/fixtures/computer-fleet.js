import { randomBytes } from 'node:crypto';
import worker, { ComputerDirectory } from '../../cloud/worker.js';
import { digestToken, directoryOrigin, directoryPath } from '../../public/computer-routes.js';

const token = () => randomBytes(32).toString('base64url');
export async function fleetFixture() {
  const values = new Map(), parentWriter = token(), grant = token();
  let previous = Promise.resolve();
  const storage = {
    get:key => Array.isArray(key) ? new Map(key.filter(k=>values.has(k)).map(k=>[k,structuredClone(values.get(k))])) : structuredClone(values.get(key)),
    put:(key,value)=>values.set(key,structuredClone(value)),
    delete:key=>values.delete(key),
    list:({prefix,startAfter='',limit=1000})=>new Map([...values].filter(([k])=>k.startsWith(prefix) && k>startAfter)
      .sort(([a],[b])=>a<b ? -1 : a>b ? 1 : 0).slice(0,limit).map(([k,v])=>[k,structuredClone(v)])),
    transaction:fn => {
      const result = previous.then(()=>fn(storage));
      previous = result.catch(()=>{});
      return result;
    },
  };
  const parent = await digestToken(parentWriter);
  const env = {OWNER_SLOT:parent};
  const dir = new ComputerDirectory({storage},env);
  env.COMPUTERS = {idFromName:name=>name,get:()=>dir};
  const call = (path,method,secret,data,headers) => worker.fetch(new Request(directoryOrigin + directoryPath + path, {
    method, headers:{...(secret ? {Authorization:'Bearer ' + secret} : {}), ...headers},body:data && JSON.stringify(data),
  }),env);
  const box = {iv:'a'.repeat(16),data:'b'.repeat(64)};
  const heartbeat = async (stamp=Date.now()) => call(parent,'PUT',parentWriter,{stamp,box,delegateHash:await digestToken(grant)});
  return {values,env,call,heartbeat,parent,parentWriter,grant,box};
}
