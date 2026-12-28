import test from "node:test";
import assert from "node:assert/strict";
import {toolKind,updateActivity} from "../activity.mjs";
test("工具标签只透露动作，不附带参数和路径",()=>{
  assert.equal(toolKind("bash",{command:"cd '/Users/private/folder' && /usr/bin/python3.12 ./private.py"}),"python");
  assert.equal(toolKind("bash",{command:"echo python"}),"terminal");
  assert.equal(toolKind("bash",{command:"uv run python task.py"}),"python");
  assert.equal(toolKind("edit",{path:"secret"}),"edit");
  assert.equal(toolKind("custom_third_party"),"tool");
});
test("并发工具按最近一次活动显示，工具结束和会话停止后不会残留",()=>{
  const w={};
  assert.equal(updateActivity(w,{type:"tool_execution_start",toolCallId:"1",toolName:"python"}),"python");
  assert.equal(updateActivity(w,{type:"tool_execution_start",toolCallId:"2",toolName:"read"}),"read");
  assert.equal(updateActivity(w,{type:"tool_execution_end",toolCallId:"2"}),"python");
  assert.equal(updateActivity(w,{type:"agent_settled"}),null);
  assert.equal(updateActivity(w,{type:"tool_execution_end",toolCallId:"1"}),null);
});
