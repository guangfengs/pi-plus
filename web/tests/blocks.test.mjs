import test from "node:test";
import assert from "node:assert/strict";
import {nextStep} from "../public/next-step.js";
import {mcpArgs} from "../blocks.mjs";

test("下一步随任务和终止状态变化，不照抄模型的命令",()=>{
  assert.match(nextStep("写一篇口播","",true),/开头/);
  assert.match(nextStep("修复功能","",true),/测试/);
  assert.match(nextStep("修复功能","",false,"error"),/失败/);
  assert.doesNotMatch(nextStep("你好","执行 /abc",false),/abc/);
});
test("MCP 使用独立参数，不覆盖、不接受命令、密钥或非本机明文地址",()=>{
  const request={action:"add",name:"docs",url:"https://example.invalid/mcp"};
  assert.deepEqual(mcpArgs(request,[]),["mcp","add","docs","--url",request.url]);
  assert.throws(()=>mcpArgs(request,["docs"]));
  for(const url of ["http://example.org","file:///tmp/test","https://key@example.org/","https://example.org/?token=test"])assert.throws(()=>mcpArgs({...request,url},[]));
  assert.throws(()=>mcpArgs({...request,name:"--command"},[]));
  assert.deepEqual(mcpArgs({action:"remove",name:"docs"},["docs"]),["mcp","remove","docs"]);
});
