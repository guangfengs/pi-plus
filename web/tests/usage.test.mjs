import test from "node:test";
import assert from "node:assert/strict";
import { parseTasks } from "../usage.mjs";

const user = (id, parentId, text, timestamp = "2026-12-28T01:00:00.000Z") => ({
  type: "message", id, parentId, timestamp,
  message: { role: "user", content: [{ type: "text", text }] },
});
const assistant = (id, parentId, opts = {}) => ({
  type: "message", id, parentId, timestamp: opts.timestamp || "2026-12-28T01:00:01.000Z",
  message: {
    role: "assistant",
    provider: opts.provider ?? "anthropic",
    model: opts.model ?? "claude",
    stopReason: opts.stopReason ?? "stop",
    responseId: opts.responseId,
    usage: opts.usage,
    content: opts.content ?? [{ type: "text", text: "ok" }],
  },
});
const toolResult = (id, parentId) => ({
  type: "message", id, parentId,
  message: { role: "toolResult", toolCallId: "c1", content: [{ type: "text", text: "done" }] },
});

test("工具循环多轮 assistant 归入一个任务，忽略 toolResult，计算多模型用量", () => {
  const entries = [
    { type: "session", id: "s1", timestamp: "2026-12-28T01:00:00.000Z" },
    user("u1", null, "  修复登录\nbug  ", "2026-12-28T01:00:00.000Z"),
    assistant("a1", "u1", {
      provider: "anthropic", model: "claude-sonnet", stopReason: "toolUse", responseId: "r1",
      usage: { input: 100, output: 20, cacheRead: 30, cacheWrite: 5, totalTokens: 999, reasoning: 10 },
      content: [{ type: "toolCall", id: "c1", name: "bash" }],
    }),
    toolResult("t1", "a1"),
    assistant("a2", "t1", {
      provider: "anthropic", model: "claude-sonnet", stopReason: "stop", responseId: "r2",
      usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, reasoning: 3 },
    }),
    assistant("a3", "a2", {
      provider: "openai", model: "gpt-x", stopReason: "stop", responseId: "r3",
      usage: { input: 7, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 11 },
    }),
  ];
  const tasks = parseTasks(entries);
  assert.equal(tasks.length, 1);
  const t = tasks[0];
  assert.equal(t.id, "u1");
  assert.equal(t.at, Date.parse("2026-12-28T01:00:00.000Z"));
  assert.equal(t.title, "修复登录 bug");
  assert.equal(t.status, "done");
  assert.equal(t.calls, 3);
  assert.equal(t.missing, 0);
  assert.equal(t.input, 117);
  assert.equal(t.output, 29);
  assert.equal(t.cacheRead, 32);
  assert.equal(t.cacheWrite, 6);
  assert.equal(t.total, 999 + 18 + 11);
  assert.equal(t.models.length, 2);
  assert.deepEqual(t.models[0], {
    provider: "anthropic", model: "claude-sonnet", calls: 2, missing: 0,
    input: 110, output: 25, cacheRead: 32, cacheWrite: 6, total: 1017,
  });
  assert.deepEqual(t.models[1], {
    provider: "openai", model: "gpt-x", calls: 1, missing: 0,
    input: 7, output: 4, cacheRead: 0, cacheWrite: 0, total: 11,
  });
  assert.equal(Object.keys(t.models[0]).length, 9);
});

test("缺少 usage 计 missing，reasoning 不重复计入，title 截断 60 字符", () => {
  const long = "一".repeat(80);
  const entries = [
    user("u1", null, long),
    assistant("a1", "u1", { responseId: "r1" }),
    assistant("a2", "a1", {
      responseId: "r2", stopReason: "error",
      usage: { input: 5, output: 2, cacheRead: 1, cacheWrite: 0, reasoning: 100 },
    }),
  ];
  const tasks = parseTasks(entries);
  assert.equal(tasks[0].title.length, 60);
  assert.equal(tasks[0].title, "一".repeat(60));
  assert.equal(tasks[0].status, "error");
  assert.equal(tasks[0].calls, 2);
  assert.equal(tasks[0].missing, 1);
  assert.equal(tasks[0].total, 8);
  assert.equal(tasks[0].output, 2);
  assert.equal(tasks[0].models[0].missing, 1);
  assert.equal(tasks[0].models[0].calls, 2);
});

test("状态 done/error/aborted/unfinished 与无 assistant 任务", () => {
  const entries = [
    user("u1", null, "done task"),
    assistant("a1", "u1", { stopReason: "stop", usage: { totalTokens: 1 } }),
    user("u2", null, "aborted task"),
    assistant("a2", "u2", { stopReason: "aborted", usage: { totalTokens: 2 } }),
    user("u3", null, "toolUse 未结束"),
    assistant("a3", "u3", { stopReason: "toolUse", usage: { totalTokens: 3 }, content: [{ type: "toolCall", id: "c1", name: "read" }] }),
    toolResult("t3", "a3"),
    user("u4", null, "还没回答"),
  ];
  const tasks = parseTasks(entries);
  assert.deepEqual(tasks.map((t) => t.status), ["done", "aborted", "unfinished", "unfinished"]);
});

test("同一会话相同 responseId 去重，无 responseId 或空 responseId 不去重", () => {
  const entries = [
    user("u1", null, "dedupe"),
    assistant("a1", "u1", { responseId: "same", usage: { input: 10, output: 5 } }),
    assistant("a2", "a1", { responseId: "same", usage: { input: 10, output: 5 } }),
    assistant("a3", "a2", { usage: { input: 1, output: 1 } }),
    assistant("a4", "a3", { usage: { input: 1, output: 1 } }),
    assistant("a5", "a4", { responseId: "", usage: { input: 2, output: 0 } }),
    assistant("a6", "a5", { responseId: "", usage: { input: 2, output: 0 } }),
    assistant("b1", "u1", { responseId: null, usage: { input: 3, output: 0 } }),
    assistant("b2", "b1", { responseId: null, usage: { input: 3, output: 0 } }),
  ];
  const t = parseTasks(entries)[0];
  assert.equal(t.calls, 7);
  assert.equal(t.input, 10 + 1 + 1 + 2 + 2 + 3 + 3);
  assert.equal(t.models[0].calls, 7);
  assert.equal(t.models.length, 1);
});

test("parentId 分支：后追加的旧分支 assistant 不串到新任务", () => {
  const entries = [
    user("u1", null, "第一件事"),
    assistant("a1", "u1", { responseId: "r1", stopReason: "stop", usage: { totalTokens: 10 } }),
    user("u2", "a1", "第二件事"),
    assistant("a2", "u2", { responseId: "r2", stopReason: "stop", usage: { totalTokens: 20 } }),
    // 旧分支（u1）迟到的续写/重试
    assistant("a3", "u1", { responseId: "r3", stopReason: "stop", usage: { totalTokens: 30 } }),
  ];
  const tasks = parseTasks(entries);
  assert.equal(tasks.length, 2);
  assert.equal(tasks[0].id, "u1");
  assert.equal(tasks[0].calls, 2);
  assert.equal(tasks[0].total, 40);
  assert.equal(tasks[1].id, "u2");
  assert.equal(tasks[1].calls, 1);
  assert.equal(tasks[1].total, 20);
});

test("分支任务独立统计且不互相影响状态；字符串 content 与数字时间戳可用", () => {
  const entries = [
    { type: "message", id: "u1", parentId: null, timestamp: 1766883600000, message: { role: "user", content: "文本标题" } },
    assistant("a1", "u1", { responseId: "r1", stopReason: "toolUse", usage: { totalTokens: 5 } }),
    toolResult("t1", "a1"),
    user("u2", "t1", "另一个分支"),
    assistant("a2", "u2", { responseId: "r2", stopReason: "done", usage: { totalTokens: 7 } }),
    assistant("a3", "t1", { responseId: "r3", stopReason: "stop", usage: { totalTokens: 9 } }),
  ];
  const tasks = parseTasks(entries);
  assert.equal(tasks[0].at, 1766883600000);
  assert.equal(tasks[0].title, "文本标题");
  assert.equal(tasks[0].calls, 2);
  assert.equal(tasks[0].missing, 0);
  assert.equal(tasks[0].total, 14);
  assert.equal(tasks[0].status, "done");
  assert.equal(tasks[1].total, 7);
  assert.equal(tasks[1].status, "done");
});

test("非数组与无效条目安全返回", () => {
  assert.deepEqual(parseTasks(null), []);
  assert.deepEqual(parseTasks([null, { type: "session" }, { type: "message" }]), []);
});

test("同一个模型的用量按任务独立计算",()=>{
  const tasks=parseTasks([user("x",null,"x"),assistant("a","x",{usage:{totalTokens:4}}),
    user("y","a","y"),assistant("b","y",{usage:{totalTokens:9}})]);
  assert.deepEqual(tasks.map(t=>t.models.map(m=>m.total)),[[4],[9]]);
});
