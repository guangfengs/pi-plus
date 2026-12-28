import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {createQAEngine} from "../library/qa.mjs";
import {createDeliveries} from "../deliveries.mjs";
import {answerStream} from "../library/answer-stream.mjs";

async function setup(t){
 const root=await fs.mkdtemp(path.join(os.tmpdir(),"pi-doc-run-"));
 t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const piBin=path.join(root,"test-pi");
 await fs.writeFile(piBin,`#!/usr/bin/env node
 let input="";
 process.stdin.setEncoding("utf8");
 process.stdin.on("data",x=>input+=x);
 process.stdin.on("end",()=>{
   if(!process.argv.includes("--no-builtin-tools")||!process.argv.includes("--no-mcp")||!process.argv.includes("check_draft"))process.exit(1);
   if(input.includes("WAIT_STOP"))return setTimeout(()=>{},30000);
   const content=[{type:"text",text:input.includes("旧稿")?"# 第二稿":"# 旧稿"}];
   console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content,stopReason:input.includes("LIMIT")?"length":"stop",usage:{input:4,output:2}}}));
 });
`,{mode:0o700});
 const deliveries=createDeliveries(path.join(root,"jobs"));
 let model="local";
 const qa=createQAEngine({store:{dataDir:root},piBin,deliveries,getThreadContext:async threadId=>({threadId,projectId:"project",model:{provider:"test",id:model}})});
 async function run(message,document={},extra={}){
   const pending=await qa.prepare("t",message,{document});
   return (await qa.ask({thread:"t",requestId:pending.requestId,confirmed:true,...extra})).entry;
 }
 async function wait(entry){
   for(let i=0;i<150;i++){
     if(!qa.runningByScope.size)return deliveries.get("project",entry.deliveryId);
     await new Promise(r=>setTimeout(r,30));
   }
   throw Error("任务未及时结束");
 }
 return {qa,deliveries,run,wait,setModel:v=>model=v};
}

test("文稿：模型切换与确认门禁、首稿验收、修改后撤回、拒绝过期操作",async t=>{
 const {qa,deliveries:d,run,wait,setModel}=await setup(t);
 const p=await qa.prepare("t","写简报",{document:{}});
 const body={requestId:p.requestId,thread:"t",confirmed:true};
 await assert.rejects(qa.ask({...body,confirmed:false}),/确认/);
 setModel("changed");
 await assert.rejects(qa.ask(body),/模型/);
 setModel("local");
 const first=await wait((await qa.ask(body)).entry);
 assert.equal(first.status,"review");
 await d.accept("project",first.id,1);
 const second=await wait(await run("换个开头",{id:first.id,version:1}));
 assert.equal(second.text,"# 第二稿");
 assert.equal(second.version,2);
 await assert.rejects(d.accept("project",first.id,1),/版本/);
 await assert.rejects(d.retry("project",first.id,1),/版本/);
 assert.equal((await d.undo("project",first.id,2)).text,first.text);
 assert.equal((await d.restore("project",first.id,2,1)).text,second.text);
});
test("停止和截断都不能发布为可验收成果",async t=>{
 const {qa,run,wait}=await setup(t);
 const entry=await run("WAIT_STOP");
 await qa.stop("t",entry.id);
 assert.equal((await wait(entry)).status,"stopped");
 const failed=await wait(await run("LIMIT"));
 assert.equal(failed.status,"failed");
 assert.equal(failed.version,0);
});
test("工具调用后的模型用量累加，正文采用最终回答",()=>{
 const stream=answerStream(200);
 for(const stopReason of ["toolUse","stop"])stream.write(JSON.stringify({type:"message_end",message:{role:"assistant",content:stopReason,stopReason,usage:{input:6,output:2}}})+"\n");
 const result=stream.end();
 assert.equal(result.calls,2);assert.equal(result.answer,"stop");assert.equal(result.usage.totalTokens,16);
});
