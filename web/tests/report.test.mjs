import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {taskReport} from "../task-report.mjs";
import {answerStream} from "../library/answer-stream.mjs";

test("资料回答只采纳最终文本和用量，分块传输不计重复",()=>{
  const stream=answerStream(500);
  const message={role:"assistant",content:[{type:"thinking",thinking:"private"},{type:"text",text:"回答"}],
    usage:{input:25,output:3,cacheRead:8,cacheWrite:2,reasoning:1}};
  const data=["message_update","message_end","agent_end"].map(type=>JSON.stringify({type,message})).join("\n");
  for(let i=0;i<data.length;i+=7)stream.write(data.slice(i,i+7));
  assert.deepEqual(stream.end(),{answer:"回答",usage:{input:25,output:3,cacheRead:8,cacheWrite:2,totalTokens:38}});
});

test("项目目录、重复会话、异常行、缓存更新及问答历史",async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"report-"));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const args={root,projects:[{id:"p",path:root,name:"test"}],encode:()=>"session",worktrees:[],workers:[],
    qa:{projectHistory:async(id,opts)=>{
      assert.equal(opts.readOnly,true);
      return {entries:[{id:"old",createdAt:"2026-01-01",question:"hi",answer:"private",status:"done"},
        {id:"new",createdAt:"2026-01-02",status:"done",usage:{input:10,output:3,totalTokens:13}}]};
    }}};
  const dir=path.join(root,"session");
  await fs.mkdir(dir);
  const header=JSON.stringify({type:"session",cwd:root});
  const lines=[header,"bad",JSON.stringify({id:"u",type:"message",timestamp:1700000000000,message:{role:"user",content:"test"}}),
    JSON.stringify({id:"a",type:"message",message:{role:"assistant",content:"private",usage:{input:6,output:4}}})].join("\n");
  const file=path.join(dir,"a.jsonl");
  await fs.writeFile(file,lines);
  await fs.writeFile(path.join(dir,"other.jsonl"),JSON.stringify({type:"session",cwd:"/other"}));
  await fs.symlink(file,path.join(dir,"link.jsonl"));
  await fs.copyFile(file,path.join(dir,"copy.jsonl"));
  const result=await taskReport(args);
  assert.equal(result.invalid,2);
  assert.equal(result.skipped,2);
  assert.deepEqual(result.tasks.map(t=>[t.total,t.missing]),[[13,0],[0,1],[10,0]]);
  assert.ok(!JSON.stringify(result).includes("private"));
  await fs.appendFile(file,"\n"+JSON.stringify({id:"u2",type:"message",timestamp:1800000000000,message:{role:"user",content:"next"}}));
  args.workers=[{meta:{sessionFile:file},isStreaming:true}];
  assert.equal((await taskReport(args)).tasks[0].status,"running");
});
