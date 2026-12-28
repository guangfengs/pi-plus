const basics=[
  ["outline","先列提纲","先按目标、重点和步骤列出提纲。"],
  ["evidence","核对来源","逐条核对事实，标注来源和待确认项，不要猜测。"],
  ["speech","口播文案","写成自然的中文口播稿，用一句吸引人的开场，结尾给出具体行动。"],
  ["table","对比表格","用表格比较关键差异，最后给出选择建议。"],
  ["todo","行动清单","最后列出按优先级排序的行动清单和验收标准。"],
  ["brief","精简结论","用三句话概括重点，保留数字和关键限制。"]
];
const friendly={update_plan:"跟踪任务进度",run_subagent:"交给子助手复核"};
const builtins=new Set(["read","edit","write","bash","find","ls","grep","codemode","powershell","tool_search"]);
const referencing=()=>!!document.querySelector("#library-ref-bar:not(.hidden)");
function el(tag,label,cls){
  const node=document.createElement(tag);
  if(label)node.textContent=label;
  if(cls)node.className=cls;
  return node;
}
function button(label,click,cls){
  const b=el("button",label,cls);b.type="button";b.onclick=click;return b;
}
export function openBlocks({modal,close,S,getJson,post,showToast}){
  const thread=S.activeThreadId,projectId=S.projectId;
  const key="piPlus.blocks."+projectId;
  let saved=[];
  try{const raw=JSON.parse(localStorage.getItem(key));if(Array.isArray(raw))saved=raw.filter(r=>r&&typeof r.name==="string"&&Array.isArray(r.ids))}catch{}
  let tab="组合",selection=[],info=null,loading=true;
  const items=new Map();
  function add(id,group,name,text,description=text){items.set(id,{id,group,name,text,description})}
  for(const [id,name,text] of basics)add(id,"组合",name,text);
  const customKey=key+".custom";
  let custom=[];
  try{
    const data=JSON.parse(localStorage.getItem(customKey));
    if(Array.isArray(data))custom=data.filter(x=>x&&typeof x.id==="string"&&x.id.startsWith("custom:")&&typeof x.name==="string"&&typeof x.text==="string"&&!x.text.trimStart().startsWith("/"));
  }catch{}
  for(const x of custom)add(x.id,"组合",x.name,x.text);
  for(const cmd of S.commands){
    if(cmd.source==="skill")add(cmd.name,"技能",cmd.name.replace(/^skill:/,""),"/"+cmd.name,cmd.description);
    if(cmd.source==="extension"&&cmd.name!=="mcp"&&cmd.name!=="llama")add("cmd:"+cmd.name,"插件","/"+cmd.name,"/"+cmd.name,cmd.description||"插入命令，单独使用");
  }
  modal.classList.add("blocks");
  modal.setAttribute("aria-label","任务积木");
  modal.innerHTML=`<header><strong>任务积木</strong><button aria-label="关闭">×</button></header>
    <nav></nav><div class="block-scroll"><div class="block-sub"></div><input type="search" placeholder="搜索名称或用途" aria-label="搜索积木"><div class="block-grid"></div><div class="block-extra"></div></div>
    <div class="block-tray"></div><footer><button data-save>保存组合</button><button class="btn primary" data-use>放入输入框</button></footer>`;
  const $=q=>modal.querySelector(q),grid=$(".block-grid"),extra=$(".block-extra"),search=$("input");
  $("header button").onclick=close;
  const labels={组合:"按顺序选择，可搭配资料库。放入后可以继续编辑。",技能:"Skill 是一套做事方法。每次可选一个当前会话已加载的技能。",插件:"选择工具让模型按需调用，或单独插入一条插件命令。",MCP:"连接外部服务。只有当前会话已加载的工具可以加入任务。"};
  for(const name of Object.keys(labels))$("nav").append(button(name,()=>{
    tab=name;search.value="";$(".block-scroll").scrollTop=0;render();
  }));
  search.oninput=drawGrid;
  const warn=msg=>showToast(msg,"warn");
  function toggle(item){
    if(selection.includes(item))selection=selection.filter(x=>x!==item);
    else{
      if(item.id.startsWith("cmd:")&&selection.length||selection.some(x=>x.id.startsWith("cmd:")))return warn("插件命令需单独使用，先移除已选积木");
      if(item.group==="技能")selection=selection.filter(x=>x.group!=="技能");
      if(item.group==="技能")selection.unshift(item);else selection.push(item);
    }
    tray();drawGrid();
  }
  function tray(){
    const container=$(".block-tray");
    container.replaceChildren();
    selection.forEach((x,i)=>container.append(button((i+1)+" · "+x.name+" ×",()=>toggle(x))));
    if(!selection.length)container.textContent="选择积木后，在这里查看顺序";
    $("[data-save]").disabled=$("[data-use]").disabled=!selection.length;
  }
  function drawGrid(){
    grid.replaceChildren();
    const query=search.value.toLowerCase().trim();
    for(const item of items.values()){
      if(item.group!==tab||!(item.name+" "+item.description).toLowerCase().includes(query))continue;
      const b=button("",()=>toggle(item));
      b.setAttribute("aria-pressed",String(selection.includes(item)));
      b.append(el("b",item.name),el("small",item.description||item.text));
      b.title=item.description||item.text;
      grid.append(b);
    }
    if(!grid.children.length)grid.append(el("small",query?"没有匹配的积木":loading?"正在查看本机会话…":"当前会话暂无可用工具"));
  }
  function persist(next){
    try{localStorage.setItem(key,JSON.stringify(next));saved=next;return true}
    catch{warn("浏览器未能保存组合");return false}
  }
  function customEditor(){
    const details=el("details");
    details.append(el("summary","＋ 自定义积木"));
    const name=el("input"),text=el("textarea");
    name.placeholder="名称，例如 我的写作风格";
    text.placeholder="填写常用要求，例如 用第一人称，短句为主，不用夸张的形容词。";
    name.maxLength=36;text.maxLength=1500;text.rows=3;
    function store(next){
      try{localStorage.setItem(customKey,JSON.stringify(next));custom=next;return true}
      catch{warn("未能保存到当前浏览器");return false}
    }
    details.append(name,text,el("small","仅保存在本机浏览器的当前项目中，请勿填写密钥。"),
      button("保存并选用",()=>{
        const label=name.value.trim(),instruction=text.value.trim();
        if(!label||!instruction||instruction.startsWith("/"))return warn("请填写名称和普通文字要求");
        const old=custom.find(x=>x.name===label);
        if(old&&!confirm("更新同名积木和使用它的组合？"))return;
        const id=old?.id||"custom:"+crypto.randomUUID();
        if(!store([...custom.filter(x=>x.id!==id),{name:label,id,text:instruction}]))return;
        add(id,"组合",label,instruction);
        selection=selection.filter(x=>x.id!==id);
        search.value="";toggle(items.get(id));render();
      },"btn"));
    for(const item of custom){
      const row=el("div",null,"block-row");
      row.append(button(item.name,()=>{name.value=item.name;text.value=item.text;text.focus()}),button("移除",()=>{
        if(saved.some(r=>r.ids.includes(item.id)))return warn("组合正在使用这个积木，请先修改组合");
        if(!confirm("移除「"+item.name+"」？")||!store(custom.filter(x=>x!==item)))return;
        items.delete(item.id);selection=selection.filter(x=>x.id!==item.id);render();
      }));
      details.append(row);
    }
    extra.append(details);
  }
  function presets(){
    if(!saved.length)return;
    extra.append(el("b","我的组合"));
    for(const entry of saved){
      const row=el("div",null,"block-row");
      row.append(button(entry.name,()=>{
        const resolved=entry.ids.map(id=>items.get(id));
        if(resolved.some(x=>!x))return warn(loading?"请稍候再选":"当前会话缺少组合里的技能或工具");
        selection=resolved;tray();drawGrid();
      }),button("移除",()=>{if(confirm("移除组合「"+entry.name+"」？")&&persist(saved.filter(x=>x!==entry)))render()}));
      extra.append(row);
    }
  }
  $("[data-save]").onclick=()=>{
    const name=prompt("给这组积木取个名字",selection.map(x=>x.name).join(" + "))?.trim();
    if(!name)return;
    if(saved.some(r=>r.name===name)&&!confirm("覆盖同名组合？"))return;
    if(persist([{name,ids:selection.map(x=>x.id)},...saved.filter(x=>x.name!==name)])){
      tab="组合";search.value="";render();showToast("已保存到本项目的「我的组合」","ok");
    }
  };
  $("[data-use]").onclick=()=>{
    if(!thread||thread!==S.activeThreadId)return warn("请先打开要使用的会话");
    const input=document.querySelector("#input"),draft=input.value;
    if(draft.trimStart().startsWith("/"))return warn("请先处理草稿中的命令，再加入积木");
    if(referencing()&&selection.some(x=>x.group!=="组合"))return warn("资料问答只使用文字积木。使用外部工具前请先移除引用。");
    const prefix=selection.filter(x=>x.text.startsWith("/")).map(x=>x.text+" ").join("");
    const steps=selection.filter(x=>!x.text.startsWith("/")).map(x=>x.text);
    input.value=prefix+[draft,...steps].filter(Boolean).join("\n");
    close();
    input.dispatchEvent(new Event("input",{bubbles:true}));
    input.focus();
    input.setSelectionRange(input.value.length,input.value.length);
  };
  function management(){
    const mcp=tab==="MCP";
    if(mcp&&info)for(const [scope,names] of [["本机",info.user],["项目",info.project]])for(const name of names){
      const row=el("div",null,"block-row");
      row.append(el("span",name+" · "+scope+"已配置"));
      if(scope==="本机")row.append(button("移除",async e=>{
        if(!confirm("从本机 Pi 移除 "+name+"？所有项目的新会话都会生效。"))return;
        e.target.disabled=true;
        try{await post("/api/blocks/mcp",{projectId,action:"remove",name,confirmed:true});await load();showToast("已移除配置，请新建会话","ok")}
        catch(err){warn(err.message);e.target.disabled=false}
      }));
      extra.append(row);
    }
    const details=el("details"),summary=el("summary",mcp?"＋ 添加 MCP 连接":"＋ 安装技能或插件包");
    details.append(summary,el("p",mcp?"填写服务商提供的 MCP 地址。仅支持无需登录的 HTTPS 或本机 HTTP，勿填密钥。":"填写可信的 Pi 包来源。安装包可以执行本机代码，请先核对来源。"));
    const name=el("input"),source=el("input");
    name.placeholder="英文名称，例如 notes";
    source.placeholder=mcp?"https://…/mcp":"npm:包名 或本地包目录的完整路径";
    if(mcp)details.append(name);
    details.append(source,button(mcp?"添加连接":"安装到本机",async e=>{
      const value=source.value.trim();
      if(!value||mcp&&!name.value.trim())return warn("请补全上面的内容");
      if(!confirm((mcp?"确认允许 Pi 连接服务？工具可能向该服务发送数据。":"确认安装此包？它可以在本机执行代码。")+"\n"+value+"\n对所有项目生效，请仅添加可信来源。"))return;
      const b=e.target;b.disabled=true;
      try{
        const r=mcp?await post("/api/blocks/mcp",{projectId,name:name.value,url:value,action:"add",confirmed:true}):await post("/api/meta/install",{projectId,source:value,local:false});
        if(!r.ok)throw Error("安装未完成，请检查包来源");
        showToast("配置已更新，新建会话后查看加载结果","ok");
        if(mcp)await load();else details.open=false;
      }catch(err){warn(err.message)}finally{b.disabled=false}
    },"btn"));
    extra.append(details);
  }
  function render(){
    for(const b of $("nav").children)b.setAttribute("aria-pressed",String(b.textContent===tab));
    $(".block-sub").textContent=labels[tab];
    extra.replaceChildren();
    if(tab==="组合"){customEditor();presets();}
    else management();
    drawGrid();tray();
  }
  async function load(){
    try{
      if(!thread)return;
      info=await getJson("/api/blocks?thread="+encodeURIComponent(thread));
      for(const name of info.tools){
        if(builtins.has(name))continue;
        const mcp=name.startsWith("mcp__");
        add("tool:"+name,mcp?"MCP":"插件",friendly[name]||name.replace(/^mcp__/,"").replaceAll("__"," · "),
          "本次任务请按需使用工具 "+name+"，如不可用请说明。",friendly[name]?name:"让模型按需使用此工具");
      }
    }catch(e){warn(e.message)}finally{loading=false;if(modal.isConnected&&!extra.querySelector("details[open]"))render()}
  }
  render();queueMicrotask(()=>search.focus());load();
}
