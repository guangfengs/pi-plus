export async function statisticsTests(page,check){
  const row={title:"<img src=x> 统计测试",projectId:"a",status:"done",kind:"chat",at:Date.now(),calls:2,missing:0,total:1200,input:60,output:140,cacheRead:1000,cacheWrite:0};
  row.models=[{...row,provider:"Pi",model:"Demo"}];
  const tasks=Array.from({length:9},()=>row);
  tasks.push({...row,at:Date.now()-40*86400000,projectId:"b",missing:2,total:0,models:[]});
  await page.route("**/api/tasks",route=>route.fulfill({json:{tasks,projects:[{id:"a",name:"A"},{id:"b",name:"B"}]}}));
  await page.click("#btn-statistics");
  const view=page.locator(".modal.usage");
  await view.locator("summary").first().waitFor();
  check("任务、请求、Token 分别统计",await view.locator(".usage-numbers b").allTextContents().then(x=>x.join("|")==="9|9|18|10,800"));
  await view.locator("summary").first().click();
  check("明细展开且标题转义",await view.locator("details[open] .usage-parts").isVisible()&&!await view.locator("img").count());
  await view.locator("[data-next]").click();
  check("统计翻页",await view.locator("summary").count()===1);
  await page.setViewportSize({width:375,height:730});
  check("统计窄屏无溢出",await view.evaluate(el=>[el,el.querySelector(".usage-scroll")].every(x=>x.scrollWidth<=x.clientWidth)));
  await view.locator("select").selectOption("b");
  check("按项目过滤空记录",await view.locator(".usage-empty").isVisible());
  await view.locator("[data-days='0']").click();
  check("全部时间缺失值不显示为零",await view.locator(".usage-numbers b").last().textContent()==="—");
  await view.locator("[data-close]").click();
  await page.setViewportSize({width:1400,height:900});
  await page.unroute("**/api/tasks");
}
