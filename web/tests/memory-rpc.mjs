import {spawn} from "node:child_process";
import readline from "node:readline";
import http from "node:http";
import fs from "node:fs/promises";
import assert from "node:assert/strict";
const dir=await fs.mkdtemp("/tmp/pi-plus-mem-");
const prompts=[];
const server=http.createServer(async(req,res)=>{
 let body="";
 for await(const chunk of req)body+=chunk;
 prompts.push(JSON.parse(body).messages);
 res.writeHead(200,{"Content-Type":"text/event-stream"});
 for(const part of [{choices:[{index:0,delta:{role:"assistant",content:"完成"},finish_reason:null}]},{choices:[{index:0,delta:{},finish_reason:"stop"}],usage:{prompt_tokens:25,completion_tokens:3,total_tokens:28}}]){
 res.write("data: "+JSON.stringify({id:"test",object:"chat.completion.chunk",created:1000,model:"local",...part})+"\n\n");
 }
 res.end("data: [DONE]\n\n");
});
await new Promise(r=>server.listen(0,"127.0.0.1",r));
let p;
try{
 await fs.writeFile(dir+"/models.json",JSON.stringify({providers:{testpi:{baseUrl:"http://127.0.0.1:"+server.address().port+"/v1",api:"openai-completions",apiKey:"dummy",models:[{id:"local",name:"local"}]}}}));
 p=spawn("pi",["--mode","rpc","--provider","testpi","--model","local","--no-approve","-e",process.cwd()+"/extensions/pi-web-kit.ts"],{cwd:dir,env:{PATH:process.env.PATH,HOME:dir,PI_CODING_AGENT_DIR:dir},timeout:12000});
 const send=o=>p.stdin.write(JSON.stringify(o)+"\n");
 let settled=0,history=null;
 p.stderr.on("data",c=>console.log(String(c).slice(0,160)));
 for await(const line of readline.createInterface({input:p.stdout})){
  const m=JSON.parse(line);
  if(m.statusKey==="pi-web-memory")send({id:"one",type:"prompt",message:m.statusText+JSON.stringify({message:"第一个问题",reference:"MEMORY_SUNFLOWER"})});
  if(m.type==="response"&&!m.success)console.log(m.error);
  if(m.type==="agent_settled"){
   if(++settled===1)send({id:"two",type:"prompt",message:"第二个问题"});
   else send({id:"get",type:"get_messages"});
  }
  if(m.id==="get"){history=m.data.messages;break}
 }
 const check=m=>JSON.stringify(m)?.includes("MEMORY_SUNFLOWER");
 console.log("context",prompts.map(check),"history",check(history));
 assert.deepEqual(prompts.map(check),[true,false]);
 assert.equal(check(history),false);
 assert.ok(JSON.stringify(history).includes("第一个问题"));
}finally{p?.kill();server.close();await fs.rm(dir,{force:true,recursive:true})}
