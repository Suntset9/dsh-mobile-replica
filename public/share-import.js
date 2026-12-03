export function shareImport({target, upload, append, notice}) {
  const box=document.getElementById('import-dialog'), summary=document.getElementById('import-summary'),
    progress=document.getElementById('import-status'), submit=document.getElementById('import-submit'),
    cancel=document.getElementById('import-cancel');
  let item, active=false;
  function show(files,text,claim) {
    if (box.open || active) {notice('请先处理当前导入');return;}
    const dest=target();
    if (dest.textOnly && files.length) {
      notice('当前 Codex 会话支持导入文字');
      if (!text) { void claim?.(); return; }
      files=[];
    }
    item={files:[...files],text,claim,dest,saved:[]};
    summary.textContent=[dest.name,...files.map(f=>f.name),text].filter(Boolean).join('\n');
    progress.textContent='';
    submit.textContent=files.length ? (dest.otherWorkspace?'上传并在所选工作区新建对话':'上传并引用') : '添加到输入框';
    submit.disabled=cancel.disabled=false; box.showModal();
  }
  cancel.onclick=()=>box.close();
  box.addEventListener('cancel',e=>{if(active)e.preventDefault();});
  box.addEventListener('close',()=>{ if (!box.open && item) {void item.claim?.();item=null;} });
  submit.onclick=async()=>{
    if(active || !item)return;
    const task=item, match=()=>{const c=target();return task.dest.device===c.device && task.dest.workspace===c.workspace && task.dest.session===c.session;};
    if(!match()){box.close();notice('当前工作区或会话已变化，请重新导入');return;}
    active=true;submit.disabled=cancel.disabled=true;
    try {
      if(task.claim) {
        if(!await task.claim())throw new Error('这次分享已处理或过期');
        task.claim=null;
      }
      while(task.files.length) {
        if(!match())throw new Error('当前会话已变化');
        const f=task.files[0];progress.textContent='正在上传 '+f.name;
        const result=await upload(f,task.dest.workspace);
        task.saved.push('@'+result.name);task.files.shift();
      }
      if(!match())throw new Error('当前会话已变化');
      await append([...task.saved,task.text].filter(Boolean).join('\n'),task.dest,task.saved.length>0);
      item=null;box.close();
    } catch(error){progress.textContent=[task.saved.length ? '已上传 '+task.saved.join('、') : '',error.message].filter(Boolean).join(' · ');}
    finally {active=false;submit.disabled=cancel.disabled=false;}
  };
  return {
    paste(event) {
      const files=Array.from(event.clipboardData?.files || []);
      if(!files.length)return;
      event.preventDefault();
      if(files.length>10 || files.reduce((n,f)=>n+f.size,0)>32*1024*1024){notice('一次最多导入 10 个文件、合计 32 MB');return;}
      show(files,event.clipboardData.getData('text/plain').slice(0,12000));
    },
    async open() {
      const id=new URLSearchParams(location.hash.slice(1)).get('share');
      if(!id)return;
      history.replaceState(null,'',location.pathname+location.search);
      if(!/^\d{13}-[a-f0-9-]{36}$/.test(id)){notice(id==='large'?'分享超过 10 个文件、32 MB 或文字上限':'没有收到可导入的分享内容');return;}
      const cache=await caches.open('replica-incoming'), key='/m/incoming/'+id;
      const response=await cache.match(key);
      if(!response || Date.now()-Number(id.slice(0,13))>1800000) {await cache.delete(key);notice('这次分享已处理或过期');return;}
      const form=await response.formData();
      show(form.getAll('files'),form.get('text') || '',()=>cache.delete(key));
    }
  };
}
