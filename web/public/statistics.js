const fmt=n=>n.toLocaleString("zh-CN");
const escape=s=>String(s??"").replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;");
const fields=[["input","输入"],["output","输出"],["cacheRead","缓存读取"],["cacheWrite","缓存写入"]];
const labels={done:"已完成",running:"进行中",error:"失败",aborted:"已停止",unfinished:"未完成"};
const sum=(rows,key)=>rows.reduce((n,row)=>n+row[key],0);
const amount=r=>!r.calls||r.missing===r.calls?"—":fmt(r.total)+(r.missing?"*":"");
const modelName=m=>[m.provider,m.model].filter(Boolean).join(" / ")||"模型未知";
function breakdown(r){
  return fields.map(([key,label],i)=>`<span style="--ink:var(--c${i})">${label} <b>${fmt(r[key])}</b></span>`).join("");
}
function byModel(rows){
  const groups=new Map();
  for(const row of rows)for(const m of row.models){
    const name=modelName(m);
    if(!groups.has(name))groups.set(name,{name,calls:0,total:0,missing:0});
    const item=groups.get(name);
    for(const k of ["total","calls","missing"])item[k]+=m[k];
  }
  return [...groups.values()].sort((a,b)=>b.total-a.total).map(m=>
    `<div class="usage-model"><span>${escape(m.name)}</span><small>${fmt(m.calls)} 次</small><b>${amount(m)}</b></div>`).join("");
}

export function statistics(modal,close,getJson){
  modal.classList.add("usage");
  modal.setAttribute("aria-label","任务统计");
  modal.innerHTML=`
    <header><strong>任务统计</strong><select aria-label="筛选项目" hidden></select>
      <button data-refresh>刷新</button><button data-close aria-label="关闭">×</button></header>
    <div class="usage-scroll">
      <nav>${[[1,"今天"],[7,"近 7 天"],[30,"近 30 天"],[0,"全部"]].map(([d,l])=>`<button data-days="${d}" aria-pressed="${d===7}">${l}</button>`).join("")}</nav>
      <div data-report>正在读取本机记录…</div>
    </div>`;
  const $=q=>modal.querySelector(q),body=$("[data-report]"),projects=$("select");
  let data,days=7,page=0;
  const size=8;
  $("[data-close]").onclick=close;
  queueMicrotask(()=>$("[aria-pressed=true]").focus());
  projects.onchange=reset;
  $("nav").onclick=e=>{
    if(e.target.dataset.days===undefined)return;
    days=Number(e.target.dataset.days);
    for(const b of modal.querySelectorAll("[data-days]"))b.setAttribute("aria-pressed",Number(b.dataset.days)===days);
    reset();
  };
  function reset(){page=0;render()}
  function render(){
    if(!data)return;
    const date=new Date();
    date.setHours(0,0,0,0);
    date.setDate(date.getDate()-days+1);
    const rows=data.tasks.filter(t=>(!days||t.at>=date.getTime())&&(!projects.value||t.projectId===projects.value));
    const names=new Map(data.projects.map(p=>[p.id,p.name]));
    const totals=Object.fromEntries([...fields,["total"],["calls"],["missing"]].map(([key])=>[key,sum(rows,key)]));
    const known=totals.calls>totals.missing;
    
    const completed=rows.filter(t=>t.status==="done").length;
    const warnings=[data.invalid||data.skipped?`跳过 ${data.skipped} 个文件、${data.invalid} 行异常记录。`:"",
      totals.missing?`有 ${totals.missing} 次请求缺少用量记录，未计入 Token。— 表示无数据，* 表示部分缺失。`:""].filter(Boolean);
    body.innerHTML=`<section class="usage-numbers">
      <div>请求轮次<b>${fmt(rows.length)}</b></div><div>正常结束<b>${fmt(completed)}</b></div>
      <div>模型请求<b>${fmt(totals.calls)}</b></div><div>已记录 Token<b>${known?fmt(totals.total):"—"}</b></div></section>
      ${known?`<div class="usage-bar">${fields.map(([k],i)=>`<i style="background:var(--c${i});flex:${totals[k]}"></i>`).join("")}</div>
      <div class="usage-parts">${breakdown(totals)}</div>`:""}
      ${warnings.length?`<p>${warnings.join(" ")}</p>`:""}
      ${rows.length?`${totals.calls?`<h3>模型用量 <small>请求次数 / Token</small></h3>${byModel(rows)}`:""}
      <h3>任务明细 <small>按发起时间排序</small></h3><div data-list></div>`:`<p class="usage-empty">这段时间还没有任务</p>`}
      <footer>每条用户消息、文稿请求或资料提问算一轮。正常结束只代表模型返回，文稿验收见「任务与成果」。工具调用后的模型回复单独计次。仅统计本机已保存的项目会话和资料问答，未含复述、起草流程等辅助请求。Token 含缓存，实际费用以服务商账单为准。</footer>`;
    if(!rows.length)return;
    function list(){
      const pages=Math.ceil(rows.length/size);
      page=Math.min(page,pages-1);
      $("[data-list]").innerHTML=rows.slice(page*size,page*size+size).map(t=>{
        const when=new Date(t.at).toLocaleString("zh-CN",{year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit"});
        return `<details><summary><span><span>${escape(t.title||"无文字任务")}</span>
          <small>${when} · ${escape(names.get(t.projectId))} · ${t.kind==="library"?"资料问答":t.kind==="document"?"文稿":"对话"}</small></span>
          <small class="${t.status==="done"?"ok":""}">${labels[t.status]||"未知"}</small><b>${amount(t)}</b></summary>
          <div class="usage-detail">${escape(t.title)}${byModel([t])}
          ${t.calls>t.missing?`<div class="usage-parts">${breakdown(t)}</div>`:""}
          ${t.missing?"<small>用量记录不完整</small>":""}</div></details>`;
      }).join("")+(pages>1?`<div class="usage-pages"><button data-prev ${page?"":"disabled"}>上一页</button>${page+1} / ${pages}<button data-next ${page+1===pages?"disabled":""}>下一页</button></div>`:"");
      if(pages>1)for(const [selector,delta] of [["[data-prev]",-1],["[data-next]",1]])$(selector).onclick=()=>{
        page+=delta;list();$("[data-list]").scrollIntoView({block:"nearest"});
      };
    }
    list();
  }
  async function refresh(){
    const btn=$("[data-refresh]");
    btn.disabled=true;
    try{
      data=await getJson("/api/tasks");
      const selected=projects.value;
      projects.replaceChildren(new Option("全部项目",""),...data.projects.map(p=>new Option(p.name,p.id)));
      projects.hidden=data.projects.length<2;
      if(data.projects.some(p=>p.id===selected))projects.value=selected;
      render();
    }catch{
      data=null;
      body.textContent="无法读取任务记录，请点击刷新重试。";
    }finally{btn.disabled=false}
  }
  $("[data-refresh]").onclick=refresh;
  refresh();
}
