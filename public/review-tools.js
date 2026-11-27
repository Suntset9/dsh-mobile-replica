const row = (label, run, hint) => ({label,run,hint});

export function reviewTools({sheet, show, ask, notice}) {
  return async function discussions(g, pr, detail, after) {
    const list = await g('pr-discussions',{number:pr.number,after});
    const apply = async (op, label, values) => {
      if (!confirm(label+' · #'+pr.number+'？')) return;
      await g('pr-'+op,{number:pr.number,head:list.head,confirm:true,...values});
      notice(label+'已完成'); await discussions(g,pr,detail);
    };
    const addLine = path => sheet(path,['RIGHT','LEFT'].map(side=>row(side==='RIGHT'?'改动后的行':'改动前的行',async()=>{
      const input=await ask('差异中的行号');
      if (!input) return;
      const line=Number(input);
      if (!Number.isSafeInteger(line) || line < 1) throw new Error('请输入有效行号');
      const text=await ask('行级评审意见');
      if(text) await apply('line-draft','保存行评审草稿',{path,side,line,text});
    })));
    async function thread(item, cursor) {
      const comments=await g('pr-comments',{number:pr.number,thread:item.id,after:cursor});
      const result=comments.items.map(c=>row(c.author?.login || 'GitHub',()=>show(c.author?.login || 'GitHub',c.bodyText),c.bodyText));
      if (comments.next) result.push(row('下一页回复',()=>thread(item,comments.next)));
      result.push(row('回复讨论',async()=>{ const text=await ask('回复内容','',true); if(text)await apply('reply','回复讨论',{thread:item.id,text}); }));
      result.push(row(item.isResolved?'重新打开讨论':'标记为已解决',()=>apply(item.isResolved?'unresolve':'resolve',item.isResolved?'重新打开讨论':'解决讨论',{thread:item.id})));
      sheet(item.path+' · '+(item.line || item.originalLine || '文件'),result);
    }
    const entries=[
      row('查看这次改动', async()=>show('拉取请求差异',(await g('pr-diff',{number:pr.number})).text)),
      row('添加行评审草稿',()=>sheet('选择改动文件',detail.files.map(path=>row(path,()=>addLine(path))))),
      ...list.items.map(t=>row(t.path+' · '+(t.line || t.originalLine || '文件'),()=>thread(t),
        [t.isResolved?'已解决':'待处理',t.isOutdated?'旧版差异':'',t.comments.nodes[0]?.bodyText].filter(Boolean).join(' · ')))
    ];
    if(list.pending) entries.unshift(row('提交我的评审草稿',()=>sheet('提交评审',[
      ['COMMENT','发表评论'],['APPROVE','批准'],['REQUEST_CHANGES','要求修改']
    ].map(([event,label])=>row(label,async()=>{ const text=await ask('评审总结','',true);if(text)await apply('submit-draft',label,{review:list.pending,event,text}); })))));
    if(list.next) entries.push(row('下一页讨论',()=>discussions(g,pr,detail,list.next)));
    sheet('评审讨论 #'+pr.number,entries);
  };
}
