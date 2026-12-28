// Uses the isolated Chrome + fake pi service owned by ui-smoke.mjs.
import path from "node:path";
export async function experience(page,check){
  const shot=async name=>{
    if(process.env.PI_UI_SHOTS)await page.screenshot({path:path.join(process.env.PI_UI_SHOTS,name+".png")});
  };
  const wait=()=>page.waitForTimeout(220);
  await page.fill("#input","未发送草稿");
  await page.click("#preferences");
  await wait();
  await shot("settings");
  await page.keyboard.press("Control+,");
  await page.keyboard.press("Control+,");
  await wait();
  check("快速开合设置只保留一个窗口",await page.locator(".preferences").count()===1);
  for(const [width,height,theme] of [[1440,920,"light"],[830,560,"dark"],[390,844,"dark"],[320,568,"light"]]){
    await page.setViewportSize({width,height});
    await page.click('[data-page="look"]');
    await page.click('[data-theme="'+theme+'"]');
    await wait();
    await shot("look"+width);
    const errors=[];
    for(const id of ["look","model","chat","books","safety","system"]){
      await page.click('[data-page="'+id+'"]');
      await page.waitForTimeout(60);
      const extra=await page.evaluate(()=>[...document.querySelectorAll(".pref-main,.settings-grid,.settings-row,.pref-page,.preferences")].filter(el=>el.scrollWidth-el.clientWidth>2 && el.clientWidth).map(el=>[el.className,el.scrollWidth-el.clientWidth]));
      if(extra.length)errors.push([id,extra]);
    }
    check(width+"px 设置各页无横向溢出",!errors.length,JSON.stringify(errors));
    await page.keyboard.press("Escape");
    await wait();
    await shot("home"+width);
    check(width+"px 关闭设置保留草稿且输入框可见",await page.evaluate(()=>{const el=document.querySelector("#input"),r=el.getBoundingClientRect();return el.value==="未发送草稿" && r.bottom<=innerHeight && r.left>=0 && r.right<=innerWidth}));
    if(width<=900)await page.click("#btn-toggle-sidebar");
    await page.click("#preferences");
  }
  await page.emulateMedia({reducedMotion:"reduce"});
  await page.click('[data-page="chat"]');
  check("系统减少动态效果时无过渡",await page.evaluate(()=>!document.getAnimations().length));
  await page.keyboard.press("Escape");
  await page.emulateMedia({reducedMotion:"no-preference"});
  await page.setViewportSize({width:1400,height:900});
  await page.fill("#input","");
  await wait();
  if(!process.env.PI_UI_BENCH)return;
  const numbers=await page.evaluate(async()=>{
    const pi=window.__PIWEB__, list=document.querySelector("#messages");
    const frame=()=>new Promise(r=>requestAnimationFrame(r));
    async function sample(scroll){
      const times=[];
      let last=await frame();
      for(let i=0;i<135;i++){
        if(scroll)list.scrollTop-=25;
        const now=await frame();if(i>=15)times.push(now-last);last=now;
      }
      times.sort((a,b)=>a-b);
      return {median:times[60],p95:times[114],over25ms:times.filter(x=>x>25).length};
    }
    const idle=await sample(false);
    const old=pi.state.messages;
    pi.state.messages=Array.from({length:600},(_,i)=>({role:i%2?"assistant":"user",content:[{type:"text",text:i%2?"### 第 "+i+" 条答复\n\n这是一个长对话测试。\n\n- 整理记录\n- **检查来源**\n- 形成可用清单":"请帮我整理这份资料。"}]}));
    const t=performance.now();pi.renderMessages();
    const renderMs=performance.now()-t,height=list.scrollHeight, start=list.scrollTop;
    const scroll=await sample(true),distance=start-list.scrollTop;
    pi.state.messages=old;pi.renderMessages();
    return {height,distance,renderMs,idle,scroll};
  });
  console.log("PI_UI_BENCH",JSON.stringify(numbers));
  check("600 条长对话真实滚动",numbers.distance>3000);
}
