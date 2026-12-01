// Isolated stdio MCP server for the Codex desktop / phone form acceptance test.
import { createInterface } from 'node:readline';

const pending = new Map();
let sequence = 0;
const send = (value) => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\n');
for await (const line of createInterface({input:process.stdin})) {
  const request=JSON.parse(line);
  if(request.id===undefined) continue;
  if(!request.method && pending.has(request.id)) {
    send({id:pending.get(request.id),result:{content:[{type:'text',text:JSON.stringify(request.result || {})}]}});
    pending.delete(request.id);
  } else if(request.method==='initialize') {
    send({id:request.id,result:{protocolVersion:request.params.protocolVersion,serverInfo:{name:'mobile-form',version:'1'},capabilities:{tools:{}}}});
  } else if(request.method==='tools/list') {
    send({id:request.id,result:{tools:[{name:'ask',description:'Open the test form',inputSchema:{type:'object',properties:{}}}]}});
  } else if(request.method==='tools/call') {
    const id='form-'+(++sequence);
    pending.set(id,request.id);
    send({id,method:'elicitation/create',params:{mode:'form',message:'测试表单',requestedSchema:{
      type:'object',properties:{count:{type:'integer',minimum:1,maximum:7,title:'数量'},enabled:{type:'boolean',title:'启用'}},required:['count','enabled']}}});
  } else if(request.method==='ping') send({id:request.id,result:{}});
  else send({id:request.id,error:{code:-32601,message:'Unknown fixture method'}});
}
