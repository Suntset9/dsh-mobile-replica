import { runtimeRequire } from './desktop-model.js';
import { HttpError } from './store.js';

const limit = 4 * 1024 * 1024;
export function ownMarket(store, manager) {
  let document;
  const configured = () => store?.setting?.('own-market-index') || '';
  async function read(url) {
    if (!url || configured() !== url) throw new HttpError(400,'请选择已登记的自有市场');
    if (document?.url===url && document.until>Date.now()) return document.index;
    const response = await fetch(url,{redirect:'error',signal:AbortSignal.timeout(12000),headers:{accept:'application/json'}});
    if (!response.ok || !response.body) {await response.body?.cancel(); throw new HttpError(502,'市场索引返回 HTTP '+response.status);}
    const blocks=[]; let bytes=0;
    for await(const block of response.body) {
      bytes+=block.length;
      if(bytes>limit)throw new HttpError(413,'市场索引超过 4 MB');
      blocks.push(block);
    }
    const {parseMarketIndex}=runtimeRequire()('@deepseek-ai/dsh-plugin-market-index');
    let index;
    try {index=parseMarketIndex(JSON.parse(Buffer.concat(blocks).toString('utf8')),url);}
    catch { throw new HttpError(422,'文件不是有效的 DSH 市场索引'); }
    if(configured()!==url)throw new HttpError(409,'自有市场地址已变化');
    document={url,index,until:Date.now()+60000}; return index;
  }
  function item(plugin) {
    const require=runtimeRequire(), {marketInstallTarget}=require('@deepseek-ai/dsh-plugin-market-index');
    const {evaluatePluginCompatibility,getDshRuntimeVersion}=require('@deepseek-ai/dsh-app-boot');
    const exemptions=manager()?.listVersionExemptions?.().exemptions || {}, runtime=getDshRuntimeVersion();
    const versions=plugin.versions.map(v=>({...v,install:marketInstallTarget(plugin.name,v),
      compatibility:{compatible:!evaluatePluginCompatibility({name:plugin.name,version:v.version,engines:v.engines},exemptions,runtime)}}));
    const eligible=versions.filter(v=>v.compatibility.compatible);
    return {...plugin,versions,defaultVersion:(eligible.find(v=>!v.version.includes('-')) || eligible[0])?.version};
  }
  return {
    listIndexes() { const url=configured();return url?[{url,title:document?.url===url?document.index.title:'自有插件市场'}]:[]; },
    configure(value) {
      let address='';
      if(value !== '') {
        let url;try {url=new URL(value);} catch {}
        if(typeof value!=='string' || value.length>1500 || !url || url.protocol!=='https:' || url.username || url.password || url.hash || url.search)
          throw new HttpError(400,'请输入不含账号、查询参数和片段的 HTTPS 索引地址');
        address=url.href;
      }
      store.setting('own-market-index',address);document=null;return {url:address};
    },
    async entry(url,name) { const p=(await read(url)).plugins.find(p=>p.name===name);return p && item(p); },
    async search(url,q) {
      const data=await read(url),term=q.text.toLowerCase(),offset=q.offset;
      const filtered=data.plugins.filter(p=>JSON.stringify([p.name,p.title,p.description]).toLowerCase().includes(term));
      return {entries:filtered.slice(offset,offset+q.limit).map(item),nextOffset:offset+q.limit<filtered.length?offset+q.limit:null};
    }
  };
}
