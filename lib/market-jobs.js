import { randomUUID } from 'node:crypto';
import { HttpError } from './store.js';

const events = ['plugin-manager/install-state','plugin-manager/update-state'];
const phases = new Set(['checking','installing','applying','cancelling','removing','restoring','resolving']);
export function marketJobs(ctx, store) {
  const running = new Map();
  const read = () => store.setting('market-jobs') || [];
  function save(job) {
    const all = read().filter(item => item.requestId !== job.requestId);
    const active = all.filter(item => running.has(item.requestId));
    const archive = all.filter(item => !running.has(item.requestId)).slice(0,48);
    store.setting('market-jobs',[job,...active,...archive]);
  }
  function visible(job, device) {
    if (!job || job.device !== device) throw new HttpError(404,'没有这次安装记录');
    const active = running.get(job.requestId);
    return {requestId:job.requestId,name:job.name,version:job.version,state:active ? 'running' : job.state === 'running' ? 'unknown' : job.state,
      phase:active?.phase || job.phase, problem:job.problem, application:job.application,
      canCancel:!!active && typeof ctx.get('pluginManager')?.cancelInstall === 'function' && !['applying','cancelling'].includes(active.phase)};
  }
  return {
    list(device) { return read().filter(job=>job.device === device).map(job=>visible(job,device)); },
    get(requestId,device) { return visible(read().find(job=>job.requestId === requestId),device); },
    start(d,device,install) {
      if (!/^[\w-]{16,80}$/.test(d.requestId || '') || typeof d.name !== 'string' || d.name.length>160 ||
          typeof d.version !== 'string' || d.version.length>64 || typeof d.index !== 'string' || d.index.length>2000)
        throw new HttpError(400,'无效的安装请求');
      const old = read().find(job=>job.requestId===d.requestId);
      if (old) {
        if (old.device!==device || old.name!==d.name || old.version!==d.version || old.index!==d.index) throw new HttpError(409,'安装请求已用于其他操作');
        return visible(old,device);
      }
      if ([...running.values()].some(item => item.name === d.name)) throw new HttpError(409,'此插件有安装正在进行');
      const job = {requestId:d.requestId,device,name:d.name,version:d.version,index:d.index,state:'running'};
      const task = {name:d.name,id:randomUUID(),phase:'checking',cancel:false};
      save(job); running.set(job.requestId,task);
      const off = events.map(event=>ctx.on?.(event, progress=>{
        const phase=progress?.phase || progress?.step;
        if (progress?.requestId===task.id && phases.has(phase)) task.phase=phase;
      }));
      Promise.resolve().then(()=>install(task.id,()=>task.cancel)).then(result=>{
        const outcome=result?.result || result || {};
        job.application=outcome.application;
        job.state=outcome.application==='cancelled'?'cancelled':outcome.application==='failed'||outcome.ok===false?'failed':'done';
        if (job.state==='failed') job.problem=outcome.error?.diagnostic || '宿主未完成安装';
      }, error=>{ job.state=task.cancel?'cancelled':'failed'; job.problem=task.cancel?'':String(error.message).slice(0,280); })
        .finally(()=>{running.delete(job.requestId); for(const dispose of off) if(typeof dispose==='function')dispose(); save(job);});
      return visible(job,device);
    },
    async cancel(id,device) {
      const previous=this.get(id,device), task=running.get(id);
      if (!task) return previous;
      if (!previous.canCancel) throw new HttpError(409,'当前阶段无法取消安装');
      task.cancel=true;
      const result=await ctx.get('pluginManager').cancelInstall(task.id);
      if(result?.status==='too-late') {task.cancel=false; throw new HttpError(409,'宿主正在应用变更，已经无法取消');}
      return this.get(id,device);
    }
  };
}
