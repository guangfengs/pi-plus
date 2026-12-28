import path from "node:path";

// 隔离回归：由 tests/ui-smoke.mjs 在 documents-ui.mjs 之后调用。
// 前置：已有一个已验收文稿（含要求）和一个待验收文稿、会话已打开、模拟 Pi 支持 pi-web-memory。
// 仅通过页面与隔离测试服务交互，不读写真实项目数据。
export async function memoryTests(page,check){
  const root=page.locator("#modal-root");
  const shot=async name=>{
    if(!process.env.PI_UI_SHOTS)return;
    await page.waitForTimeout(280);
    await page.screenshot({path:path.join(process.env.PI_UI_SHOTS,name+".png")});
  };
  const memoryReady=async()=>{
    await root.locator(".memory-center").waitFor({timeout:8000});
    await page.waitForFunction(()=>{
      const m=document.querySelector("#modal-root .memory-center");
      if(!m)return false;
      const list=m.querySelector("[data-mem-list]");
      const btn=m.querySelector("[data-mem-new]");
      return !!list && !list.textContent.includes("正在读取本机记忆") && !list.querySelector(".mem-err") && !!btn && !btn.disabled;
    },null,{timeout:8000});
    return root.locator(".memory-center");
  };
  const waitNoModal=()=>page.waitForFunction(()=>!document.querySelector("#modal-root .modal") && !document.querySelector("body > .modal-overlay"),null,{timeout:6000});
  const openMemory=async()=>{
    await page.click("#btn-memory");
    return memoryReady();
  };
  const closeMemory=async()=>{
    await root.locator(".memory-center [data-mem-close]").click();
    await waitNoModal();
  };
  const apiMemories=()=>page.evaluate(async()=>{
    const r=await fetch("/api/memories?projectId="+encodeURIComponent(window.__PIWEB__.state.projectId),{headers:{"x-pi-web-request":"1"}});
    if(!r.ok)throw new Error("读取记忆失败 "+r.status);
    return (await r.json()).items||[];
  });
  const apiDeliveries=()=>page.evaluate(async()=>{
    const r=await fetch("/api/deliveries?projectId="+encodeURIComponent(window.__PIWEB__.state.projectId),{headers:{"x-pi-web-request":"1"}});
    if(!r.ok)throw new Error("读取文稿失败 "+r.status);
    return (await r.json()).tasks||[];
  });
  const waitFor=async(fn,timeout=6000)=>{
    const start=Date.now();
    while(Date.now()-start<timeout){if(await fn())return true;await page.waitForTimeout(50)}
    return false;
  };
  const promptBodies=[];
  const onRequest=req=>{
    try{
      if(req.method()!=="POST")return;
      if(new URL(req.url()).pathname!=="/api/thread/prompt")return;
      promptBodies.push(req.postDataJSON());
    }catch{/* 忽略无法解析的请求体 */}
  };
  page.on("request",onRequest);
  try{
    const startState=await page.evaluate(()=>({thread:window.__PIWEB__.state.activeThreadId,project:window.__PIWEB__.state.projectId}));
    const startTaskCount=(await apiDeliveries()).length;
    const personalText="个人偏好：结论用分点清单呈现";
    const projectText="项目约定：部署说明要列出检查步骤";
    const projectEdited="项目约定：部署说明要列出回滚步骤";

    // ---------- 打开记忆管理，新建个人与项目记忆 ----------
    let mem=await openMemory();
    await mem.locator("[data-mem-new]").click();
    await mem.locator("[data-mem-form]").waitFor();
    check("新建记忆表单默认选中项目范围",await mem.locator("[data-mem-kind]").inputValue()==="project");
    await mem.locator("[data-mem-kind]").selectOption("personal");
    check("个人记忆显示跨项目范围说明",(await mem.locator("[data-mem-scope]").innerText()).includes("跨项目"));
    await mem.locator("[data-mem-text]").fill(personalText);
    await mem.locator("[data-mem-save]").click();
    await mem.locator("[data-mem-item]").filter({hasText:personalText}).waitFor({timeout:5000});
    check("新建个人记忆后出现在列表并标记个人偏好",(await mem.locator("[data-mem-item]").filter({hasText:personalText}).innerText()).includes("个人偏好"));

    await mem.locator("[data-mem-new]").click();
    await mem.locator("[data-mem-kind]").selectOption("project");
    check("项目记忆显示仅本项目范围说明",(await mem.locator("[data-mem-scope]").innerText()).includes("仅本项目"));
    await mem.locator("[data-mem-text]").fill(projectText);
    await mem.locator("[data-mem-save]").click();
    await mem.locator("[data-mem-item]").filter({hasText:projectText}).waitFor({timeout:5000});
    let items=await apiMemories();
    check("个人与项目记忆分别保存且共 2 条",items.length===2 && items.some(x=>x.kind==="personal"&&x.text===personalText) && items.some(x=>x.kind==="project"&&x.text===projectText),JSON.stringify(items));

    // ---------- 编辑、停用与重新启用 ----------
    let projectRow=mem.locator("[data-mem-item]").filter({hasText:projectText});
    await projectRow.locator("[data-mem-edit]").click();
    await mem.locator("[data-mem-form]").waitFor();
    check("编辑记忆时类型不可修改",(await mem.locator("[data-mem-form-title]").innerText()).includes("编辑") && await mem.locator("[data-mem-kind]").isDisabled());
    await mem.locator("[data-mem-text]").fill(projectEdited);
    await mem.locator("[data-mem-save]").click();
    await mem.locator("[data-mem-item]").filter({hasText:projectEdited}).waitFor({timeout:5000});
    check("编辑保存后列表更新为新内容且旧内容消失",(await mem.locator("[data-mem-item]").filter({hasText:projectText}).count())===0);
    let editedItem=(await apiMemories()).find(x=>x.kind==="project"&&x.text===projectEdited);
    check("编辑后记忆版本号增加",!!editedItem && editedItem.revision===2,JSON.stringify(editedItem));

    projectRow=mem.locator("[data-mem-item]").filter({hasText:projectEdited});
    await projectRow.locator("[data-mem-toggle]").click();
    await projectRow.locator(".mem-offtag").waitFor({timeout:5000});
    check("停用后标记已停用且禁止勾选",await projectRow.locator(".mem-offtag").innerText()==="已停用" && await projectRow.locator("[data-mem-pick]").isDisabled());
    await projectRow.locator("[data-mem-toggle]").click();
    await projectRow.locator(".mem-offtag").waitFor({state:"detached",timeout:5000});
    check("重新启用后恢复可选且不再显示已停用",!(await projectRow.locator("[data-mem-pick]").isDisabled()) && (await projectRow.locator(".mem-offtag").count())===0);
    check("启用状态持久化",(await apiMemories()).find(x=>x.id===editedItem.id)?.enabled===true);

    // ---------- 选用后输入框出现条目，发送一次后消失且下一条不带 ----------
    const personalRow=mem.locator("[data-mem-item]").filter({hasText:personalText});
    await personalRow.locator("[data-mem-pick]").check();
    check("勾选记忆后底部显示已选数量",(await mem.locator("[data-mem-picked]").innerText()).includes("已选 1/5"));
    await shot("memory-center");
    await mem.locator("[data-mem-apply]").click();
    await waitNoModal();
    await page.waitForSelector("#memory-use:not([hidden]) .memory-chip",{timeout:5000});
    const chosenText=await page.locator("#memory-use .memory-chip").first().innerText();
    check("本次使用后输入框上方出现所选记忆条目",chosenText===personalText,chosenText);

    const personalItem=(await apiMemories()).find(x=>x.kind==="personal"&&x.text===personalText);
    const beforeFirst=promptBodies.length;
    await page.fill("#input","第一轮请检查部署说明");
    await page.click("#btn-send");
    check("带记忆发送时请求携带所选记忆引用",await waitFor(()=>{
      const b=promptBodies[beforeFirst];
      const ref=Array.isArray(b?.memories)?b.memories[0]:null;
      return !!b && b.message==="第一轮请检查部署说明" && Array.isArray(b.memories) && b.memories.length===1 &&
        !!ref && ref.id===personalItem?.id && ref.revision===personalItem?.revision &&
        JSON.stringify(Object.keys(ref).sort())==='["id","revision"]' &&
        typeof b.recipient==="string" && b.recipient.includes("::");
    },5000),JSON.stringify(promptBodies[beforeFirst]));
    check("发送成功后输入框清空",await waitFor(async()=>await page.inputValue("#input")==="",5000));
    await page.waitForFunction(()=>document.querySelector("#memory-use")?.hidden===true,null,{timeout:5000});
    check("发送一次后所选记忆条目从输入框消失",(await page.locator("#memory-use .memory-chip").count())===0);

    const beforeSecond=promptBodies.length;
    await page.fill("#input","第二轮普通对话");
    await page.click("#btn-send");
    await waitFor(()=>promptBodies.length>beforeSecond,5000);
    await waitFor(async()=>await page.inputValue("#input")==="",5000);
    const secondBody=promptBodies[beforeSecond];
    check("下一条消息不携带上一次选用过的记忆",!!secondBody && secondBody.message==="第二轮普通对话" && !(secondBody.memories&&secondBody.memories.length),JSON.stringify(secondBody));

    // ---------- 明确偏好消息 → 建议 → 保存确认 ----------
    const beforePreference=promptBodies.length;
    const beforeSuggestionCount=(await apiMemories()).length;
    await page.fill("#input","以后回答都用中文。");
    await page.click("#btn-send");
    await waitFor(()=>promptBodies.length>beforePreference,5000);
    await page.waitForFunction(()=>document.querySelector("#memory-use")?.innerText.includes("建议记住"),null,{timeout:5000});
    const suggestionText=await page.locator("#memory-use").innerText();
    const afterSuggestionItems=await apiMemories();
    check("明确偏好消息发送后出现建议记住且不自动保存",
      suggestionText.includes("建议记住") && suggestionText.includes("回答都用中文") &&
      suggestionText.includes("查看并保存") && suggestionText.includes("忽略") &&
      afterSuggestionItems.length===beforeSuggestionCount,JSON.stringify({suggestionText,count:afterSuggestionItems.length}));
    await shot("memory-suggestion");
    await page.locator('#memory-use button:has-text("查看并保存")').click();
    mem=await memoryReady();
    await mem.locator("[data-mem-form]").waitFor({state:"visible",timeout:5000});
    check("建议打开记忆弹窗为待确认草稿，不自动保存",
      await mem.locator("[data-mem-kind]").inputValue()==="personal" &&
      await mem.locator("[data-mem-text]").inputValue()==="回答都用中文" &&
      (await apiMemories()).length===beforeSuggestionCount);
    await mem.locator("[data-mem-save]").click();
    await mem.locator("[data-mem-item]").filter({hasText:"回答都用中文"}).waitFor({timeout:5000});
    items=await apiMemories();
    check("确认后建议保存为个人记忆",items.length===beforeSuggestionCount+1 && items.some(x=>x.kind==="personal"&&x.text==="回答都用中文"),JSON.stringify(items));
    await closeMemory();

    // ---------- 已验收文稿存为工作经验 ----------
    await page.click("#btn-deliveries");
    await root.locator(".delivery-center").waitFor({timeout:8000});
    await root.locator("[data-dc-task]").first().waitFor({timeout:8000});
    const tasks=await apiDeliveries();
    const doneTask=tasks.find(t=>t.status==="done" && t.criteria && String(t.criteria).trim());
    check("存在可存为工作经验的已验收文稿",!!doneTask,JSON.stringify(tasks.map(t=>({id:t.id,status:t.status,criteria:t.criteria}))));
    if(doneTask){
      await root.locator('[data-dc-task="'+doneTask.id+'"]').click();
      const remember=root.locator("[data-dc-remember]");
      await remember.waitFor({timeout:8000});
      const beforeExperience=(await apiMemories()).length;
      await remember.click();
      mem=await memoryReady();
      await mem.locator("[data-mem-form]").waitFor({state:"visible",timeout:5000});
      const prefillExpected=Array.from(String(doneTask.criteria)).slice(0,400).join("");
      const storedExpected=prefillExpected.trim();
      check("存为工作经验打开新建弹窗并预填要求，类型为工作经验且未保存",
        await mem.locator("[data-mem-kind]").inputValue()==="experience" &&
        await mem.locator("[data-mem-text]").inputValue()===prefillExpected &&
        (await mem.locator("[data-mem-scope]").innerText()).includes("工作经验") &&
        (await apiMemories()).length===beforeExperience,
        JSON.stringify({kind:await mem.locator("[data-mem-kind]").inputValue(),value:await mem.locator("[data-mem-text]").inputValue(),expected:prefillExpected}));
      await shot("memory-experience");
      await mem.locator("[data-mem-save]").click();
      await mem.locator("[data-mem-item]").filter({hasText:storedExpected}).first().waitFor({timeout:5000});
      items=await apiMemories();
      check("确认保存工作经验并标记仅本项目",items.length===beforeExperience+1 && items.some(x=>x.kind==="experience"&&x.text===storedExpected&&x.projectId==="p-ui"));
      await closeMemory();
    }

    // ---------- 删除 ----------
    mem=await openMemory();
    const beforeDelete=(await apiMemories()).length;
    const deleteRow=mem.locator("[data-mem-item]").filter({hasText:projectEdited});
    page.once("dialog",d=>d.accept());
    await deleteRow.locator("[data-mem-remove]").click();
    await mem.locator("[data-mem-item]").filter({hasText:projectEdited}).waitFor({state:"detached",timeout:5000});
    const afterDeleteItems=await apiMemories();
    check("确认删除后记忆从列表和本机存储移除",afterDeleteItems.length===beforeDelete-1 && !afterDeleteItems.some(x=>x.text===projectEdited),JSON.stringify(afterDeleteItems));

    // ---------- 窄屏 ----------
    await page.setViewportSize({width:375,height:730});
    await page.waitForTimeout(220);
    const geo=await root.locator(".memory-center").evaluate(el=>{
      const r=el.getBoundingClientRect();
      const sc=el.querySelector(".mem-scroll");
      const apply=el.querySelector("[data-mem-apply]")?.getBoundingClientRect();
      return {left:r.left,right:r.right,bottom:r.bottom,iw:innerWidth,ih:innerHeight,overflow:sc?sc.scrollWidth-sc.clientWidth:0,applyVisible:!!apply&&apply.right<=innerWidth&&apply.bottom<=innerHeight};
    });
    check("窄屏记忆管理弹窗在视口内且无横向溢出",geo.left>=-1 && geo.right<=geo.iw+1 && geo.bottom<=geo.ih+1 && geo.overflow<=2 && geo.applyVisible,JSON.stringify(geo));
    await shot("memory-narrow");
    await page.setViewportSize({width:1400,height:900});
    await page.waitForTimeout(220);

    // ---------- 清空测试记忆并刷新恢复 ----------
    mem=root.locator(".memory-center");
    for(let i=0;i<12;i++){
      const n=await mem.locator("[data-mem-item]").count();
      if(!n)break;
      page.once("dialog",d=>d.accept());
      await mem.locator("[data-mem-item]").first().locator("[data-mem-remove]").click();
      const done=await waitFor(async()=>await mem.locator("[data-mem-item]").count()<n,5000);
      if(!done)break;
    }
    await mem.locator("[data-mem-list] .mem-empty").waitFor({timeout:5000});
    check("清空后记忆列表为空且接口无残留",(await mem.locator("[data-mem-item]").count())===0 && (await mem.locator("[data-mem-list]").innerText()).includes("还没有记忆") && (await apiMemories()).length===0);
    await closeMemory();
    await waitFor(async()=>await page.locator("#memory-use .memory-chip").count()===0 && await page.evaluate(()=>document.querySelector("#memory-use")?.hidden===true),3000);
    page.off("request",onRequest);
    const beforeReload=await page.evaluate(()=>({thread:window.__PIWEB__.state.activeThreadId,project:window.__PIWEB__.state.projectId}));
    await page.reload();
    await page.waitForFunction(()=>window.__PIWEB__?.state.bootstrapped && window.__PIWEB__?.state.activeThreadId,null,{timeout:15000});
    await page.waitForFunction(()=>document.querySelector("#memory-use")?.hidden===true,null,{timeout:5000});
    const afterReload=await page.evaluate(()=>({thread:window.__PIWEB__.state.activeThreadId,project:window.__PIWEB__.state.projectId,input:document.querySelector("#input")?.value,chips:document.querySelectorAll("#memory-use .memory-chip").length}));
    mem=await openMemory();
    check("刷新后记忆管理仍为空",(await mem.locator("[data-mem-item]").count())===0 && (await mem.locator("[data-mem-list]").innerText()).includes("还没有记忆"));
    await closeMemory();
    check("刷新恢复原项目与会话且无残留选中记忆",
      afterReload.project===beforeReload.project && afterReload.thread===beforeReload.thread &&
      afterReload.project===startState.project && afterReload.thread===startState.thread &&
      afterReload.input==="" && afterReload.chips===0 && (await apiMemories()).length===0,
      JSON.stringify({beforeReload,afterReload,startState}));
    check("文稿任务未因记忆回归被改动",(await apiDeliveries()).length===startTaskCount);
  }finally{
    page.off("request",onRequest);
    await page.setViewportSize({width:1400,height:900}).catch(()=>{});
  }
}
