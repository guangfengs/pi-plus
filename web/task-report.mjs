import fs from "node:fs/promises";
import path from "node:path";
import {createInterface} from "node:readline";
import {parseTasks} from "./usage.mjs";

const cache=new Map();
async function readTasks(file,cwd) {
  const stat=await fs.lstat(file);
  if(!stat.isFile())return null;
  const key=[stat.ino,stat.mtimeMs,stat.size,cwd].join(":");
  const prev=cache.get(file);
  if(prev?.key===key)return prev;
  const entries=[];
  let invalid=0,header;
  const handle=await fs.open(file,"r");
  try {
    const lines=createInterface({input:handle.createReadStream({autoClose:false}),crlfDelay:Infinity});
    for await(const line of lines){
      if(!line.trim())continue;
      let e;
      try{e=JSON.parse(line)}catch{invalid++;continue}
      if(!header){
        if(e?.type!=="session" || typeof e.cwd!=="string" || path.resolve(e.cwd)!==cwd)return null;
        header=e;
      }
      if(!e?.type){invalid++;continue}
      const m=e.message;
      if(m){
        // Don't retain model output, tool logs or image data in the report cache.
        if(m.role!=="user"){
          if(m.role==="assistant"&&!m.stopReason&&Array.isArray(m.content)&&m.content.some(b=>b?.type==="toolCall"||b?.type==="tool_call"))m.stopReason="toolUse";
          delete m.content;
        }
        else if(Array.isArray(m.content))m.content=m.content.filter(x=>typeof x==="string"||x?.type==="text"||x?.type==="input_text");
      }
      entries.push(e);
    }
  }finally{await handle.close()}
  if(!header)return null;
  const data={key,invalid,tasks:parseTasks(entries)};
  if(cache.size>=300)cache.delete(cache.keys().next().value);
  cache.set(file,data);
  return data;
}

export async function taskReport({projects,worktrees,workers,root,encode,qa}){
  const tasks=[],seen=new Set(),dirs=new Set();
  let skipped=0,invalid=0;
  for(const project of projects){
    const bases=[project.path,...worktrees.filter(w=>w.projectId===project.id).map(w=>w.path)];
    for(const base of bases){
      const cwd=path.resolve(base);
      if(dirs.has(cwd))continue;
      dirs.add(cwd);
      const dir=path.join(root,encode(cwd));
      let names;
      try{
        if(!(await fs.lstat(dir)).isDirectory()){skipped++;continue}
        names=await fs.readdir(dir);
      }catch(e){if(e.code!=="ENOENT")skipped++;continue}
      for(const name of names){
        if(!name.endsWith(".jsonl"))continue;
        const file=path.join(dir,name);
        try{
          const data=await readTasks(file,cwd);
          if(!data){skipped++;continue}
          invalid+=data.invalid;
          const live=workers.find(w=>w.meta?.sessionFile===file&&w.isStreaming);
          for(const task of data.tasks){
            const id=JSON.stringify([project.id,task.id,task.at]);
            if(seen.has(id))continue;
            seen.add(id);
            const running=live&&task.status==="unfinished"&&task===data.tasks.at(-1);
            tasks.push({...task,projectId:project.id,kind:"chat",status:running?"running":task.status});
          }
        }catch{skipped++}
      }
    }
    let history;
    try { history=await qa.projectHistory(project.id,{readOnly:true}); }
    catch { skipped++;continue; }
    for(const e of history.entries){
      const u=e.usage;
      const record={input:u?.input||0,output:u?.output||0,cacheRead:u?.cacheRead||0,cacheWrite:u?.cacheWrite||0,total:u?.totalTokens||0,calls:e.calls||1,missing:u?0:e.calls||1};
      tasks.push({...record,kind:e.deliveryId?"document":"library",projectId:project.id,id:e.id,at:Date.parse(e.createdAt),title:String(e.question||"资料问答").slice(0,60),status:e.status==="stopped"?"aborted":e.status,models:[{...record,provider:e.model?.provider,model:e.model?.id}]});
    }
  }
  return {tasks:tasks.sort((a,b)=>b.at-a.at),projects:projects.map(({id,name})=>({id,name})),skipped,invalid};
}
