const node = (tag, cls, label) => {
  const el = document.createElement(tag);
  if (cls) el.className=cls;
  if (label!==undefined) el.textContent=label;
  return el;
};
const paths = {
  look:"M3 4h18v13H3zM9 21h6m-3-4v4M6 8h5",
  chat:"M3 5h18v13H9l-6 3zM7 10h10m-10 4h6",
  model:"M12 2l9 5v10l-9 5-9-5V7zM3 7l9 5 9-5M12 12v10",
  safety:"M12 2l8 3v6q0 7-8 11-8-4-8-11V5zM9 11l2 2 4-4",
  books:"M3 4q5-2 9 1 4-3 9-1v15q-5-2-9 1-4-3-9-1zM12 5v15",
  system:"M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M12 11v5m0-9v.6",
};
const get = (key, fallback) => localStorage.getItem("piweb."+key) ?? fallback;
function set(key,value) {
  localStorage.setItem("piweb."+key,value);
  window.applyPiAppearance();
}
export function settingsPage({modal,close,S,getJson,post,refreshOverview,renderPanel,refreshPanelData,copyText,showToast,setWrap}) {
  modal.classList.add("preferences");
  modal.setAttribute("aria-label","设置");
  modal.innerHTML = `<aside><strong>设置</strong><nav aria-label="设置分类"></nav><small>Pi Plus</small></aside>
    <div class="pref-main"><header><h2></h2><span role="status"></span><button class="icon-btn" aria-label="关闭设置" title="关闭设置 (Esc)">✕</button></header><div class="settings-grid"></div></div>`;
  const find = s=>modal.querySelector(s);
  const nav=find("nav"),grid=find(".settings-grid"),notice=find("[role=status]");
  find("header button").onclick=close;
  const project=S.projectId, projectName=S.project?.name || "当前项目";
  let timer;
  function saved(){
    notice.textContent="✓ 已保存"; clearTimeout(timer);
    timer=setTimeout(()=>notice.textContent="",1800);
  }
  let current, page;
  const pages=new Map();
  function tab(id,title){
    const btn=node("button","pref-tab");
    btn.dataset.page=id;
    btn.innerHTML='<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="'+paths[id]+'"/></svg>'+title;
    nav.append(btn);
    page=node("div","pref-page hidden");
    pages.set(id,page); grid.append(page);
    btn.onclick=()=>{
      if(current===id)return;
      current=id;
      for(const b of nav.children) b.setAttribute("aria-current",String(b===btn));
      for(const [key,el] of pages)el.classList.toggle("hidden",key!==id);
      find("h2").textContent=title;grid.scrollTop=0;
      if(nav.scrollWidth>nav.clientWidth)nav.scrollLeft=btn.offsetLeft-nav.offsetLeft-24;
      if(id==="books")loadBooks();
    };
  }
  function section(title){
    const box=node("section","settings-sect");
    box.append(node("h3","settings-sect-title",title));page.append(box);
    return box;
  }
  function row(box,title,control,note){
    const r=node("div","settings-row");
    const text=node("div","pref-label",title);
    if(note)text.append(node("div","settings-note",note));
    control.setAttribute("aria-label",title);
    r.append(text,control);box.append(r);return r;
  }
  function action(label,onClick){
    const btn=node("button","btn small",label);
    btn.onclick=onClick;
    return btn;
  }
  function control(el,onChange){
    let prev=el.type==="checkbox"?el.checked:el.value;
    el.onchange=async()=>{
      const check=el.type==="checkbox", val=check?el.checked:el.value;
      try{
        if (val==="auto" && !window.confirm("允许"+(el.closest("section")===defaults?"所有跟随默认的项目":"当前项目")+"直接执行命令和修改文件？仅对可信项目开启完全访问。")){el.value=prev;return;}
        const result=onChange(val);
        if(result?.then){el.disabled=true;notice.textContent="保存中…";await result;}
        prev=val;saved();
      }catch(e){
        if(check)el.checked=prev;else el.value=prev;
        notice.textContent="保存失败";showToast(e.message,"error");
      }finally{el.disabled=false;}
    };
    return el;
  }
  function select(items,value,change){
    const el=node("select","select");
    for(const [v,t] of items)el.add(new Option(t,v));
    el.value=value;
    return control(el,change);
  }
  function toggle(value,change){
    const input=node("input","pref-switch");input.type="checkbox";input.checked=value;
    return control(input,change);
  }
  tab("look","外观");
  const display=section("界面偏好");
  const themes=node("div","theme-cards");
  const themeOptions=[["system","跟随系统"],["light","浅色"],["dark","深色"]];
  function syncCards(v) {
    for(const b of themes.children)b.setAttribute("aria-pressed",String(b.dataset.theme===v));
  }

  for(const [id,label] of themeOptions) {
    const btn=node("button","theme-card");
    btn.dataset.theme=id;
    btn.innerHTML='<span class="mini-ui"><i></i><b></b><em></em></span><span>'+label+'</span>';
    btn.onclick=()=>{set("theme",id);syncCards(id);saved();};
    themes.append(btn);
  }
  syncCards(get("theme","system"));
  display.append(themes);
  row(display,"对话字号",select([["small","小"],["normal","标准"],["large","大"],["xl","特大"]],get("fontSize","normal"),v=>set("fontSize",v)));
  row(display,"代码自动换行",toggle(S.codeWrap,setWrap),"适用于对话和文件预览");
  row(display,"显示用量和费用",toggle(get("details","show")==="show",v=>set("details",v?"show":"hide")));
  row(display,"动态效果",select([["system","跟随系统"],["off","关闭"]],get("motion","system"),v=>set("motion",v)),"开启系统「减少动态效果」时自动停用");
  tab("chat","对话与操作");
  const chat=section("输入与工作区");
  const mod=navigator.platform.includes("Mac")?"⌘":"Ctrl";
  row(chat,"发送消息",select([["enter","Enter"],["mod",mod+" + Enter"]],get("sendKey","enter"),v=>set("sendKey",v)),"Shift + Enter 始终换行");
  row(chat,"启动时展开右栏",toggle(get("panelOpen","0")==="1",v=>set("panelOpen",v?"1":"0")),"窄窗口自动收起");
  row(chat,"右栏起始页",select([["files","文件"],["changes","变更"],["tree","会话树"],["system","系统"]],get("panelTab","files"),v=>{
    set("panelTab",v);S.panelTab=v;
    if(S.rightPanelOpen){renderPanel();refreshPanelData();}
  }));
  const keys=section("快捷键");
  for(const [name,key] of [["设置",mod+" ,"],["新会话",mod==="⌘"?"⌥ N":"Alt N"],["终端","Ctrl "+String.fromCharCode(96)],["引用文件","@"],["命令与技能","/"]])row(keys,name,node("kbd","shortcut",key));
  tab("model","模型");
  const models=section("模型选择");
  const currentModel=S.stateInfo?.model;
  const choices=[...document.querySelector("#model-select").options].filter(o=>o.value).map(o=>[o.value,o.title||o.textContent]);
  row(models,"当前会话",node("span","pref-value",currentModel?.name||currentModel?.id||"尚未选择"),currentModel?.provider);
  if(choices.length) {
    const chosen=get("newModel","");
    const options=[["","跟随 pi 默认"],...choices];
    if(chosen&&!choices.some(([id])=>id===chosen))options.push([chosen,"暂不可用 · "+chosen]);
    const pref=select(options,chosen,v=>set("newModel",v));
    row(models,"新会话默认模型",pref,"仅影响当前浏览器中新建的会话，不改变已打开的对话。");
    getJson("/api/model-default").then(d=>{
      const known=S.models.find(m=>m.id===d.model && m.provider===d.provider);
      if(known)pref.options[0].text="跟随 pi · "+(known.name||known.id);
    }).catch(()=>{});
    const selected=S.models.find(m=>m.id===currentModel?.id && m.provider===currentModel?.provider);
    if(selected?.contextWindow)row(models,"上下文窗口",node("span","pref-value",selected.contextWindow.toLocaleString()+" tokens"));
    const levels=document.querySelector("#thinking-select");
    if(!levels.closest("label").classList.contains("hidden"))row(models,"当前思考强度",node("span","pref-value",levels.selectedOptions[0]?.text||"自动"));
  } else models.append(node("p","settings-note","暂未发现模型，请先在 pi 中配置服务商。"));
  models.append(node("p","settings-note","在输入框下方切换当前模型。仅列出 pi 返回的可用模型。"));
  const detail=node("details","model-reference");
  detail.append(node("summary","","国内模型默认配置参考"));
  detail.append(node("p","settings-note","以下为 pi 1.12.0 的内置候选和厂商接口行为。账号配置优先，未接入的服务不会自动启用。"));
  for(const [brand,id,hint,url] of [
    ["Kimi Code","kimi-for-coding","以账号返回的可用型号为准","https://www.kimi.com/code/docs/en/"],
    ["DeepSeek","deepseek-v4-pro","默认开启思考，强度高","https://api-docs.deepseek.com/zh-cn/guides/thinking_mode/"],
    ["千问 Token Plan","qwen3.8-max","默认开启思考","https://help.aliyun.com/zh/model-studio/deep-thinking"],
    ["智谱 GLM","glm-5.3","此型号必须开启思考","https://docs.bigmodel.cn/cn/guide/capabilities/thinking-mode"],
    ["MiniMax 国内版","MiniMax-M3","Chat 默认开，Messages 和 Responses 默认关","https://platform.minimaxi.com/docs/api-reference/text-openai-api"]
  ]){
    const ref=node("a","pref-value",id+" ↗");ref.href=url;ref.target="_blank";ref.rel="noreferrer";
    row(detail,brand,ref,hint);
  }
  models.append(detail);
  tab("safety","权限与确认");
  const projectBox=section("当前项目 · "+projectName), defaults=section("全局默认");
  const modes=[["readonly","只读"],["ask","询问"],["auto","完全访问"]];
  const review=[["off","关闭"],["on","开启"]];
  const infoApproval="「完全访问」允许直接执行命令和修改文件，请仅用于可信项目。";
  async function loadPolicy(){
    projectBox.append(node("p","loading","正在读取设置…"));
    const clear=()=>{for(const box of [projectBox,defaults])box.replaceChildren(box.firstChild);};
    try{
      const global=await getJson("/api/settings");
      const local=project?await getJson("/api/settings?projectId="+encodeURIComponent(project)):global;
      clear();
      for(const [key,name,list,note] of [["approvalMode","审批模式",modes,infoApproval],["restateConfirm","先复述再执行",review,"发送后先让模型复述要求，确认后才执行。会增加一次模型调用。"]]){
        const str=x=>typeof x==="boolean"?(x?"on":"off"):x;
        const label=v=>"跟随默认 · "+list.find(([k])=>k===v)?.[1];
        const inherited=new Option(label(str(global[key])),"");
        let localSel;
        const update=async(isLocal,v)=>{
          const value=v===""?null:key==="approvalMode"?v:v==="on";
          const data={[key]:value};
          if(isLocal)data.projectId=project;
          await post("/api/settings",data);
          if (!isLocal && localSel) localSel.options[0].text=label(v);
          await refreshOverview();
        };
        if(project){
          localSel=select([["",inherited.text],...list],local.override?.[key]?str(local[key]):"",v=>update(true,v));
          row(projectBox,name,localSel,note);
        } else projectBox.hidden=true;
        row(defaults,name,select(list,str(global[key]),v=>update(false,v)),project?null:note);
      }
    }catch(e){clear();projectBox.append(node("p","settings-note",e.message),action("重试",loadPolicy));}
  }
  loadPolicy();
  tab("books","资料与隐私");
  const books=section("本机资料库");
  const archive=section("会话归档");
  const enabled=toggle(get("flowDoc","0")==="1",v=>set("flowDoc",v?"1":"0"));
  row(archive,"关闭会话时起草项目流程",enabled,"会将本次会话和已有流程文档交给模型。预览后由你决定是否写入资料库。");
  const loadBooks=async()=>{
    books.replaceChildren(books.firstChild,node("p","loading","正在读取…"));
    try{
      const res=await fetch("/api/library/list",{headers:{"x-pi-library-request":"1"},cache:"no-store"});
      const data=await res.json();if(!res.ok)throw new Error(data.error);
      books.replaceChildren(books.firstChild);
      archive.hidden=!data.libraries.some(l=>l.available);
      for(const lib of data.libraries)row(books,lib.name,node("span","pref-value",lib.available?lib.fileCount+" 篇":"不可用"),lib.dir);
      books.append(node("p","settings-note","索引和问答记录保存在本机。使用云端模型时，勾选的片段和问题会发给服务商。断开会清除索引，历史需单独清除。"));
      books.append(action(data.libraries.length?"查资料与管理资料库":"连接笔记文件夹",()=>{close();document.querySelector("#btn-library")?.click();}));
    }catch(e){books.replaceChildren(books.firstChild,node("p","settings-note",e.message),action("重试",loadBooks));}
  };
  tab("system","系统信息");
      // ---- 实验日志 ----
      const esec = section("实验日志（复述确认事件）");
      const logArea = node("div");
      esec.append(logArea);
      const loadLog = async () => {
        logArea.innerHTML = "";
        logArea.append(node("div", "loading", "读取中…"));
        try {
          const d = await getJson("/api/experiment/log?limit=100");
          logArea.innerHTML = "";
          const entries = d.entries || [];
          if (!entries.length) { logArea.append(node("div", "settings-note", "暂无实验日志。开启复述确认并操作后会记录到这里。")); return; }
          const lines = entries.map((e) => {
            const head = (e.ts || "") + "  " + (e.type || "");
            const mid = [e.threadId && ("thread=" + e.threadId), e.projectId && ("project=" + e.projectId)].filter(Boolean).join(" ");
            const body = e.restatement || e.message || e.error || (e.data && JSON.stringify(e.data)) || "";
            return head + (mid ? "  " + mid : "") + "\n  " + String(body).replace(/\n/g, "\n  ");
          });
          const pre = node("pre", "settings-info settings-log-pre", lines.join("\n\n"));
          logArea.append(pre);
          const cp = node("button", "btn small", "复制日志"); cp.type = "button";
          cp.addEventListener("click", () => copyText(lines.join("\n\n")));
          logArea.append(cp);
        } catch (e) {
          logArea.innerHTML = "";
          logArea.append(node("div", "settings-note", "读取失败：" + (e.message || e)));
        }
      };
      const logBtn = node("button", "btn small", "查看最近 100 条"); logBtn.type = "button";
      logBtn.addEventListener("click", loadLog);
      esec.append(logBtn);

      // ---- 服务与数据（只读） ----
      const isec = section("服务与数据");
      getJson("/api/sysinfo").catch(()=>null).then(info=>{
      const infoText = info ? [
        "服务地址：" + info.url,
        "默认项目目录：" + info.defaultCwd,
        "运行数据目录：" + info.dataDir,
        "设置文件：" + info.settingsFile,
        "审批审计日志：" + info.auditFile,
        "实验日志：" + info.experimentLogFile,
        "pi Agent 目录：" + info.agentDir,
        "最大同时存活线程：" + info.maxWorkers,
        "Node 版本：" + info.node,
      ].join("\n") : "无法读取服务信息。";
      isec.append(node("pre", "settings-info", infoText));
      isec.append(node("div", "settings-note", "服务默认仅监听本机回环地址；运行数据（含日志）已在 .gitignore 中排除，不会进入 Git。"));
  });
  nav.firstChild.click();
  requestAnimationFrame(()=>find("header button").focus({preventScroll:true}));
  modal.addEventListener("keydown",e=>{
    if(e.key!=="Tab")return;
    const all=[...modal.querySelectorAll('button,input,select')].filter(b=>!b.disabled&&b.tabIndex>=0&&b.getClientRects().length);
    if(!all.length)return;
    if(e.shiftKey && e.target===all[0]){e.preventDefault();all.at(-1).focus();}
    if(!e.shiftKey && e.target===all.at(-1)){e.preventDefault();all[0].focus();}
  });
}
