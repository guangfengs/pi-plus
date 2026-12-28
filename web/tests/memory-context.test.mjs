import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {memoryContext,approvalText} from "../memory-context.mjs";
import {createMemoryStore,suggestMemory} from "../memory-store.mjs";
import {createDeliveries} from "../deliveries.mjs";
import {createQAEngine} from "../library/qa.mjs";

test("复述确认只绑定记忆编号与版本，拒绝将密钥作为建议",()=>{
 const ref={id:"id",revision:1,text:"private"};
 const msg=approvalText("test",[ref]);
 assert.ok(!msg.includes("private"));
 assert.notEqual(msg,approvalText("test",[{...ref,revision:2}]));
 assert.equal(approvalText("test",[]),"test");
 assert.equal(suggestMemory("以后请使用密码：12345678"),"");
 assert.equal(memoryContext([]),"");
});

test("文稿只收取选中记忆，版本失效或删除在提交时阻断，不写进任务与历史",async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),"pi-memory-test-"));
 t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const memories=createMemoryStore(path.join(root,"memory"));
 const deliveries=createDeliveries(path.join(root,"deliveries"));
 const piBin=path.join(root,"fake-pi");
 const dump=path.join(root,"request");
 await fs.writeFile(piBin,`#!/usr/bin/env node
 const fs=require("node:fs");
 fs.writeFileSync(${JSON.stringify(dump)},fs.readFileSync(0));
 console.log("ok");
`,{mode:0o700});
 const qa=createQAEngine({memories,deliveries,store:{dataDir:root},piBin,getThreadContext:async threadId=>({threadId,projectId:"test",model:{provider:"fake",id:"one"}})});
 const row=await memories.save("test",{kind:"experience",text:"SAMPLE_REF",enabled:true});
 await memories.save("test",{kind:"project",text:"DO_NOT_SEND",enabled:true});
 const refs=[{id:row.id,revision:row.revision}];
 const prepare=async memories=>(await qa.prepare("t","写简报",{document:{},memories})).requestId;
 const submit=requestId=>qa.ask({thread:"t",requestId,confirmed:true});
 const wait=async()=>{
   for(let i=0;i<120;i++){
     if(!qa.runningByScope.size)return fs.readFile(dump,"utf8");
     await new Promise(r=>setTimeout(r,30));
   }
   throw Error("等待文稿超时");
 };
 await submit(await prepare(refs));
 const prompt=await wait();
 assert.match(prompt,/SAMPLE_REF/);
 assert.doesNotMatch(prompt,/DO_NOT_SEND/);
 assert.doesNotMatch(JSON.stringify(await qa.projectHistory("test")),/SAMPLE_REF/);
 assert.doesNotMatch(JSON.stringify(await deliveries.list("test")),/SAMPLE_REF/);
 await submit(await prepare([]));
 assert.doesNotMatch(await wait(),/SAMPLE_REF/);
 const stale=await prepare(refs);
 await memories.remove("test",refs[0]);
 await assert.rejects(submit(stale),/删除/);
 assert.equal((await deliveries.list("test")).length,2);
});
