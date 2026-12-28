import {memoryCenter} from "./memory-center.js";

const refs=items=>items.map(({id,revision})=>({id,revision}));
const labels={personal:"个人",project:"项目",experience:"经验"};
const node=(tag,text)=>{const el=document.createElement(tag);el.textContent=text;return el};
function button(text,fn){
  const b=node("button",text);b.type="button";b.onclick=fn;return b;
}
function match(items,query){
  if(query.length<2||query.startsWith("/"))return;
  const terms=query.toLowerCase().match(/[a-z0-9]{3,}|[\u4e00-\u9fff]{2,}/g)||[];
  const groups=new Set(terms.flatMap(s=>/^[a-z0-9]/.test(s)?[s]:Array.from({length:s.length-1},(_,i)=>s.slice(i,i+2))));
  for(const k of ["帮我","整理","一下","可以","这个","需要","问题","任务","一个","请你","我想","内容","下面","使用"])groups.delete(k);
  let best,score=0;
  for(const item of items){
    if(!item.enabled)continue;
    const text=item.text.toLowerCase();
    let n=0;
    for(const k of groups)if(text.includes(k))n++;
    if(n>score){score=n;best=item}
  }
  return best;
}

export function setupMemory({S,getJson,post,showToast,showModal,closeSidebarMobile}){
  const bar=document.querySelector("#memory-use"),input=document.querySelector("#input");
  const choices=new Map(),suggestions=new Map(),ignored=new Map();
  let project="",thread="",items=[],loading=0,timer;
  const chosen=()=>choices.get(S.activeThreadId)||[];
  function update(list){
    items=list;
    for(const [id,chosen] of choices){
      const keep=chosen.filter(x=>(x.kind!=="personal"&&x.projectId!==project)||list.some(y=>x.id===y.id&&x.revision===y.revision&&y.enabled));
      choices.set(id,keep);
    }
    render();
  }
  async function load(){
    const seq=++loading,p=S.projectId;
    if(!p)return;
    try{
      const data=await getJson("/api/memories?projectId="+encodeURIComponent(p));
      if(seq===loading&&p===S.projectId)update(data.items);
    }catch{if(seq===loading){items=[];render()}}
  }
  function open(prefill){
    if(S.modalOpen)return;
    if(!S.projectId)return showToast("请先打开项目","warn");
    closeSidebarMobile();
    const id=S.activeThreadId,p=S.projectId;
    showModal((modal,close)=>memoryCenter({modal,close,S,getJson,post,showToast,selected:chosen().slice(),prefill,
      apply:rows=>{
        if(id!==S.activeThreadId||p!==S.projectId)return;
        choices.set(id,rows.slice());ignored.set(id,true);render();
      },
      changed:list=>{
        if(p!==S.projectId)return;
        ++loading;
        if(Array.isArray(list))update(list);else load();
        suggestions.delete(id);render();
      }
    }),true);
  }
  function render(){
    bar.replaceChildren();
    const id=S.activeThreadId,rows=chosen(),text=suggestions.get(id);
    bar.hidden=true;
    if(!id||S.restate||S.sending)return;
    if(rows.length){
      const model=S.stateInfo?.model;
      bar.append(node("small","本次记忆 · "+(model?.name||model?.id||"当前模型")));
      for(const item of rows){
        const chip=button(item.text,()=>open());chip.title=labels[item.kind]+" · "+item.text;
        chip.className="memory-chip";
        const remove=button("×",()=>{choices.set(id,rows.filter(x=>x.id!==item.id));render()});
        remove.setAttribute("aria-label","移除本次记忆");
        const wrap=node("span","");wrap.append(chip,remove);bar.append(wrap);
      }
    }else if(text&&!input.value){
      bar.append(node("small","建议记住"),node("em",text),button("查看并保存",()=>open({kind:"personal",text})),
        button("忽略",()=>{suggestions.delete(id);render()}));
    }else if(!ignored.get(id)&&!S.streaming){
      const item=match(items,input.value.trim().slice(0,400));
      if(!item)return;
      bar.append(node("small","相关记忆"),node("em",item.text),button("本次使用",()=>{choices.set(id,[item]);ignored.set(id,true);render()}),
        button("忽略",()=>{ignored.set(id,true);render()}));
    }else return;
    bar.hidden=false;
  }
  function sync(){
    if(project!==S.projectId||thread!==S.activeThreadId){
      project=S.projectId;thread=S.activeThreadId;items=[];load();
    }
    render();
  }
  function sent(id,used,suggestion){
    const submitted=used||[];
    choices.set(id,(choices.get(id)||[]).filter(x=>!submitted.some(y=>y.id===x.id&&y.revision===x.revision)));
    ignored.delete(id);suggestions.delete(id);
    if(suggestion&&!items.some(x=>x.text===suggestion))suggestions.set(id,suggestion);
    render();
  }
  function picker(container,subject){
    const group=document.createElement("details");group.className="memory-picker";
    const summary=node("summary","选用记忆（可选）");
    group.append(summary);
    for(const item of items.filter(x=>x.enabled)){
      const label=node("label","");
      const box=document.createElement("input");box.type="checkbox";
      box.onchange=()=>{
        const next=box.checked?[...subject.memories,item]:subject.memories.filter(x=>x.id!==item.id);
        if(next.length>5||next.reduce((n,x)=>n+Array.from(x.text).length,0)>1200){
          box.checked=false;showToast("最多选择 5 条，共 1200 字","warn");return;
        }
        subject.memories=next;
        summary.textContent=next.length?"本次选用 "+next.length+" 条记忆":"选用记忆（可选）";
      };
      box.checked=subject.memories.some(x=>x.id===item.id&&x.revision===item.revision);
      label.append(box,node("span",labels[item.kind]+" · "+item.text));group.append(label);
    }
    if(group.children.length>1)container.append(group);
  }
  document.querySelector("#btn-memory").onclick=()=>open();
  input.addEventListener("input",()=>{clearTimeout(timer);timer=setTimeout(render,140)});
  window.addEventListener("focus",load);
  sync();
  return {sync,open,chosen,use:rows=>{choices.set(S.activeThreadId,rows.slice());render()},refs:()=>refs(chosen()),sent,picker};
}
