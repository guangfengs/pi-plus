const make=(tag,cls,label)=>{
  const el=document.createElement(tag);
  if(cls)el.className=cls;
  if(label!=null)el.textContent=label;
  return el;
};
const button=(label,fn,cls="btn small")=>{
  const b=make("button",cls,label);b.onclick=fn;return b;
};
const icons={
  python:["运行 Python","M10 2h5q3 0 3 3v6H9q-3 0-3 3v3H5q-3 0-3-3v-3q0-3 3-3h7M14 22H9q-3 0-3-3v-6h9q3 0 3-3V7h1q3 0 3 3v3q0 3-3 3h-7M11 5h.2M13 19h.2"],
  node:["执行 JavaScript 工具","M12 2 3 7v10l9 5 9-5V7zM9 16V8l6 8V8"],
  git:["操作 Git","M6 5v14m0-4q12 0 12-8M4 5a2 2 0 1 0 4 0 2 2 0 1 0-4 0M16 5a2 2 0 1 0 4 0 2 2 0 1 0-4 0"],
  terminal:["执行命令","M4 5l7 7-7 7m8 0h8"],
  read:["读取文件","M5 3h10l4 4v14H5zM9 11h6m-6 4h6"],
  search:["查找资料","M16 10a6 6 0 1 1-12 0 6 6 0 1 1 12 0m-2 4 6 6"],
  edit:["编辑文件","M4 20l1-5L17 3l4 4L9 19zM14 6l4 4"],
  plan:["更新计划","M3 7l2 2 4-5m3 3h9M3 16l2 2 4-5m3 3h9"],
  tool:["调用工具","M8 5 2 12l6 7m8-14 6 7-6 7"],
  wait:["等待审批","M12 4v10m0 4v1"],
  qa:["资料问答","M3 4h6l3 2 3-2h6v15h-6l-3 2-3-2H3zm9 2v15"],
  working:["正在处理","M6 12h.4M12 12h.4M18 12h.4"]
};
export function paintActivity(item,t,waiting,qa){
  const kind=waiting?"wait":qa?"qa":t.activity||(t.streaming?"working":"");
  const badge=item.querySelector(".activity");
  if(!kind){badge?.remove();return;}
  if(badge?.dataset.kind===kind)return;
  const [label,d]=icons[kind]||icons.tool;
  const icon=make("span","activity");
  icon.dataset.kind=kind;icon.title=label;
  icon.setAttribute("role","img");icon.setAttribute("aria-label",label);
  icon.innerHTML='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="'+d+'"/></svg>';
  if(badge)badge.replaceWith(icon);else item.querySelector(".session-title").append(icon);
}

export function projectPage({S,getJson,post,activateProject,refreshOverview,closeSidebarMobile}){
  const page=document.getElementById("projects-page"),list=page.querySelector(".project-list");
  const find=page.querySelector("input"),notice=page.querySelector("[role=status]");
  const add=page.querySelector(".project-add"),back=page.querySelector(".project-back");
  const trigger=document.getElementById("btn-add-project");
  let rows=[],picker=false,version=0,pending=false,editing=null;
  const pins=new Set(JSON.parse(localStorage.getItem("piweb.pinned")||"[]"));
  function close(){
    version++;page.classList.add("hidden");trigger.setAttribute("aria-expanded","false");
    document.getElementById("main").inert=false;
    editing=null;find.value="";notice.textContent="";
  }
  async function load(){
    const key=++version;
    notice.textContent="读取项目…";
    try{
      const data=await getJson("/api/projects");
      if(key!==version)return;
      rows=data.projects;picker=data.picker;notice.textContent="";
      page.querySelector(".project-path").classList.toggle("hidden",!picker);draw();
    }catch(e){if(key===version){notice.textContent=e.message;list.replaceChildren(button("重试",load));}}
  }
  async function work(fn){
    if(pending)return;
    pending=true;page.setAttribute("aria-busy","true");notice.textContent="处理中…";
    try{await fn();}catch(e){notice.textContent=e.message;}
    finally{pending=false;page.removeAttribute("aria-busy");}
  }
  function open(){
    if(!page.classList.contains("hidden"))return close();
    closeSidebarMobile();page.classList.remove("hidden");trigger.setAttribute("aria-expanded","true");
    document.getElementById("main").inert=true;list.replaceChildren();load();find.focus();
  }
  function edit(p,mode){
    editing={p,mode};draw();
    const form=list.querySelector(".project-editor");
    const input=make("input","project-input");
    input.maxLength=mode==="rename"?80:2048;
    input.value=p?.name||"";input.placeholder=mode==="rename"?"项目名称":"文件夹路径，例如 ~/Documents/写作";
    input.setAttribute("aria-label",input.placeholder);
    const cancel=button("取消",()=>{editing=null;draw()});
    const remove=mode==="remove";
    const ok=button(remove?"确认移除":p?"保存":"添加",()=>work(async()=>{
      const body=p?{id:p.id,name:input.value}:{path:input.value};
      const res=await post("/api/projects"+(p?"/"+mode:""),body);
      editing=null;find.value="";await refreshOverview();await load();
      notice.textContent=remove?"已移出列表，文件仍保留":p?"已更新名称":"已添加 "+res.project.name;
    }),"btn small "+(remove?"danger":"primary"));
    if(remove)form.append(make("span","","仅从列表中移除「"+p.name+"」，保留文件与历史会话。"));
    else form.append(input);
    form.append(cancel,ok);
    input.onkeydown=e=>{if(e.key==="Enter"&&!e.isComposing)ok.click()};
    (remove?cancel:input).focus();
  }
  function draw(){
    const q=find.value.trim().toLowerCase();
    list.replaceChildren();
    if(editing&&!editing.p)list.append(make("div","project-editor"));
    const shown=rows.filter(p=>(p.name+" "+p.path).toLowerCase().includes(q))
      .sort((a,b)=>Number(pins.has(b.id))-Number(pins.has(a.id))||Number(b.id===S.projectId)-Number(a.id===S.projectId));
    if(!shown.length&&!editing)list.append(make("p","project-note","没有匹配的项目"));
    for(const p of shown){
      const current=p.id===S.projectId;
      const row=make("div","project-entry");
      const launch=button("",async()=>{
        if(pending)return;
        close();if(!current)await activateProject(p.id);
      },"project-open");
      const folder=make("span","project-folder");
      folder.innerHTML='<svg viewBox="0 0 24 24" class="ico"><path d="M2 7V5q0-1 2-1h5l3 3h8q2 0 2 2v9q0 2-2 2H4q-2 0-2-2z"/></svg>';
      const info=make("span","project-info"),name=make("b","",p.name);
      if(current)name.append(make("small","","当前"));
      if(!current&&p.open&&!p.busy)name.append(make("small","",p.open+" 个打开的会话"));
      if(p.busy)name.append(make("small","",p.busy+" 个任务进行中"));
      info.append(name,make("span","",p.path));launch.append(folder,info);
      launch.title=current?"返回当前会话":"打开 "+p.name;
      const pin=button(pins.has(p.id)?"取消置顶":"置顶",()=>{
        if(pins.has(p.id))pins.delete(p.id);else pins.add(p.id);
        localStorage.setItem("piweb.pinned",JSON.stringify([...pins]));draw();
      },"project-link");
      row.append(launch,pin,button("改名",()=>edit(p,"rename"),"project-link"));
      if(!current && !p.open && rows.length>1)row.append(button("移除",()=>edit(p,"remove"),"project-link remove"));
      if(editing?.p?.id===p.id)row.append(make("div","project-editor"));
      list.append(row);
    }
  }
  trigger.onclick=open;back.onclick=close;
  find.oninput=()=>{editing=null;draw()};
  add.onclick=()=>{if(!picker)return edit(null,"add");work(async()=>{
    const key=version;notice.textContent="请选择项目文件夹…";
    const chosen=await post("/api/projects/pick",{});
    if(key!==version||chosen.cancelled){notice.textContent="";return;}
    const res=await post("/api/projects",{path:chosen.path});
    const existed=rows.some(p=>p.id===res.project.id);
    find.value="";editing=null;await refreshOverview();await load();
    notice.textContent=(existed?"项目已在列表中 · ":"已添加 · ")+res.project.name;
  })};
  page.querySelector(".project-path").onclick=()=>edit(null,"add");
  document.addEventListener("keydown",e=>{
    if(page.classList.contains("hidden")||e.key!=="Escape"||e.isComposing||S.modalOpen)return;
    e.stopImmediatePropagation();e.preventDefault();
    if(editing){editing=null;draw();find.focus()}else close();
  },true);
  return {close};
}
