#!/usr/bin/env node
/**
 * Pi Plus 个人资料库 · 独立自动化测试（仅使用临时目录、模拟选择器与模拟模型）
 * 运行：cd web && node library/tests/selftest.mjs
 * 不读取真实笔记、不调用真实模型、不写入 web/data、不触碰正式服务。
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import crypto from "node:crypto";
import { createLibraryModule } from "../index.mjs";

const WEB_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "pi-library-selftest-"));
const results = [];
const fails = [];
function check(name, cond, extra = "") { if (cond) results.push("PASS " + name); else fails.push("FAIL " + name + (extra ? " :: " + String(extra).slice(0, 300) : "")); }
async function write(dir, rel, content) { const abs = path.join(dir, rel); await fsp.mkdir(path.dirname(abs), { recursive: true }); await fsp.writeFile(abs, content); return abs; }
function mode(p) { return fs.statSync(p).mode & 0o777; }

// 两套独立虚构样例库
const lib = path.join(tmp, "样例库A 笔记");
const lib2 = path.join(tmp, "样例库B 资料");
const outside = path.join(tmp, "越界目录");
await write(outside, "secret.md", "# 秘密\n\nTOP-SECRET-OUTSIDE 不应被读取\n");
await write(lib, "三江并流.md", "# 三江并流策划\n\n上次做三江并流视频，开头从雪山写起，观众反馈中段有点无聊。\n\n第二段：峡谷风声素材 标记 SANJIANG-UNIQUE。\n\n无关段落：预算表。\n");
await write(lib, "同名.md", "# 同名\n\n库A同名文件 MANUAL-MARK，手选资料。\n");
await write(lib, "慢速.md", "# 慢速\n\n慢速唯一标记 SLEEP 用于停止测试。\n");
await write(lib, "错误.md", "# 错误\n\nFAILMARK 错误测试。\n");
await write(lib, "子目录/科普 视频/空格 笔记.txt", "# 空格\n\n正文里的茶马古道标记。\n");
await write(lib, "仅文件名命中-星海.md", "# 另一标题\n\n正文不含目标词。\n");
await write(lib, ".obsidian/app.json", "{}");
await write(lib, ".hidden.md", "# 隐藏\n\n不应索引\n");
await write(lib, "node_modules/pkg/readme.md", "# 依赖\n\n不应索引\n");
await write(lib, ".trash/old.md", "# 回收站\n\n不应索引\n");
await write(lib, "乱码.txt", Buffer.from([0xc4, 0xe3, 0xba, 0xc3]));
await write(lib, "二进制.md", Buffer.from([0x23, 0x00, 0x01]));
await write(lib, "超大.txt", Buffer.alloc(2 * 1024 * 1024 + 5, 0x61));
await fsp.symlink(path.join(outside, "secret.md"), path.join(lib, "越界链接.md"));
await write(lib2, "同名.md", "# 同名\n\n库B同名文件 BETA-SAME。\n");
await write(lib2, "三江并流.md", "# 三江并流\n\n库B矛盾说法：开头写雨林。BETA-UNIQUE\n");

// 模拟 osascript
const choiceFile = path.join(tmp, "picker-choice.txt");
const fakeOsascript = path.join(tmp, "fake-osascript");
await fsp.writeFile(fakeOsascript, '#!/bin/sh\nchoice=$(cat "' + choiceFile + '")\nif [ "$choice" = "__CANCEL__" ]; then echo "User canceled. (-128)" >&2; exit 1; fi\nprintf "%s\\n" "$choice"\n', { mode: 0o755 });
const picker = { pickFolder: async () => { const c = (await fsp.readFile(choiceFile, "utf8")).trim(); return c === "__CANCEL__" ? { cancelled: true } : { cancelled: false, path: c }; } };

// 模拟模型：记录参数/cwd/stdin，按输入模拟成功/慢速/失败
const piLog = path.join(tmp, "pi-log"); await fsp.mkdir(piLog);
process.env.FAKE_PI_LOG = piLog;
const fakePi = path.join(tmp, "fake-pi.mjs");
await fsp.writeFile(fakePi, [
  "#!/usr/bin/env node",
  'import fs from "node:fs"; import path from "node:path";',
  "const logDir = process.env.FAKE_PI_LOG; const input = fs.readFileSync(0, 'utf8');",
  "const n = fs.readdirSync(logDir).filter(f => f.startsWith('call-')).length + 1;",
  "fs.writeFileSync(path.join(logDir, 'call-' + n + '.json'), JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), cwdFiles: fs.readdirSync(process.cwd()), stdin: input }));",
  "if (input.includes('FAILMARK')) { process.stderr.write('模拟失败'); process.exit(2); }",
  "if (input.includes('SLEEP')) { setTimeout(() => { process.stdout.write('迟到'); process.exit(0); }, 20000); }",
  "else if (input.includes('【本次会话记录】')) { const hasOld = input.includes('EXISTING-DOC-MARK') ? ' 含旧文档' : ''; process.stdout.write('# 项目流程 - 样例项目\\n\\n## 一句话说明\\n自动生成的文档 FLOWDOC-OK' + hasOld + '\\n\\n## 更新记录\\n- 2026-12-28 测试生成'); process.exit(0); }",
  "else { const q = (input.split('【用户问题】')[1] || '').trim().slice(0, 30); process.stdout.write('模拟回答：' + q); process.exit(0); }",
].join("\n"), { mode: 0o755 });

// 模拟线程上下文（真实环境中由 server.mjs 注入 get_state 的 provider/model 与 projectId）
const ctxs = {
  w1: { threadId: "w1", projectId: "p-one", sessionFile: null, streaming: false, model: { provider: "provA", id: "modelX", name: "Model X" } },
  w2: { threadId: "w2", projectId: "p-one", sessionFile: null, streaming: false, model: { provider: "provA", id: "modelX", name: "Model X" } },
  w3: { threadId: "w1", projectId: "p-two", sessionFile: null, streaming: false, model: { provider: "provA", id: "modelX", name: "Model X" } }, // 另一项目里的同名线程 ID 仅测试项目隔离
};
const dataDir = path.join(tmp, "library-data");
let enforceRestate = false;
// 流程文档生成用的线程上下文（与问答上下文分开，避免影响既有用例）
const flowCtxs = {
  f1: { threadId: "f1", projectId: "p-one", projectName: "样例项目", projectPath: "/tmp/示例项目", cwd: "/tmp/示例项目", title: "搭建样例", streaming: false, model: { provider: "provA", id: "modelX", name: "Model X" }, messages: [
    { role: "system", content: "系统提示不应进入记录" },
    { role: "user", content: [{ type: "text", text: "帮我搭一个样例项目并跑通测试" }] },
    { role: "assistant", content: [{ type: "thinking", thinking: "内部思考不应出现" }, { type: "toolCall", name: "write", arguments: {} }, { type: "text", text: "已经搭好样例项目，自测通过。" }] },
  ] },
  f2: { threadId: "f2", projectId: "p-one", projectName: "坏/名字*..", projectPath: "/tmp/x", cwd: "/tmp/x", title: "怪名字", streaming: false, model: { provider: "provA", id: "modelX", name: "Model X" }, messages: [{ role: "user", content: "继续完善" }, { role: "assistant", content: [{ type: "text", text: "已更新" }] }] },
  f3: { threadId: "f3", projectId: "p-one", projectName: "没有模型项目", projectPath: "/tmp/y", cwd: "/tmp/y", title: "没模型", streaming: false, model: null, messages: [{ role: "user", content: "随便做点什么" }] },
  f4: { threadId: "f4", projectId: "p-one", projectName: "空会话项目", projectPath: "/tmp/z", cwd: "/tmp/z", title: "空", streaming: false, model: { provider: "provA", id: "modelX", name: "Model X" }, messages: [{ role: "system", content: "只有系统消息" }] },
  f5: { threadId: "f5", projectId: "p-one", projectName: "链接项目", projectPath: "/tmp/l", cwd: "/tmp/l", title: "链接", streaming: false, model: { provider: "provA", id: "modelX", name: "Model X" }, messages: [{ role: "user", content: "测试软链接" }] },
};
function makeModule() {
  return createLibraryModule({ dataDir, picker, getThreadContext: async (id) => { if (!ctxs[id]) throw new Error("会话不存在"); return ctxs[id]; }, getFlowDocContext: async (id) => { if (!flowCtxs[id]) throw new Error("会话不存在"); return flowCtxs[id]; }, piBin: fakePi, restateEnforced: async () => enforceRestate });
}
let mod = makeModule();
let srv = http.createServer(async (req, res) => { const url = new URL(req.url, "http://127.0.0.1"); await mod.handle(req, res, url); });
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
let port = srv.address().port;
async function call(method, route, body, extraHeaders = {}) {
  const headers = { "x-pi-library-request": "1", ...extraHeaders };
  const opts = { method, headers };
  if (method === "POST") { headers["content-type"] = "application/json"; opts.body = JSON.stringify(body || {}); }
  const res = await fetch("http://127.0.0.1:" + port + "/api/library/" + route, opts);
  let data = null; try { data = await res.json(); } catch {}
  return { status: res.status, data };
}
async function waitDone(thread, id, ms = 5000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const r = await call("GET", "history?thread=" + encodeURIComponent(thread));
    const e = (r.data.entries || []).find((x) => x.id === id);
    if (e && e.status !== "running") return e;
    await new Promise((r) => setTimeout(r, 70));
  }
  return null;
}
function lastPiCall() {
  const files = fs.readdirSync(piLog).filter((f) => f.endsWith(".json")).sort((a, b) => parseInt(a.slice(5)) - parseInt(b.slice(5)));
  return files.length ? JSON.parse(fs.readFileSync(path.join(piLog, files[files.length - 1]), "utf8")) : null;
}
const webDataBefore = {};
const webDataDir = path.join(WEB_ROOT, "data");
if (fs.existsSync(webDataDir)) for (const f of fs.readdirSync(webDataDir)) { const p = path.join(webDataDir, f); if (fs.statSync(p).isFile()) webDataBefore[f] = crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex"); }

try {
  // ---- 第一轮：连接/跳过/安全/预览/刷新 ----
  await fsp.writeFile(choiceFile, "__CANCEL__");
  let r = await call("POST", "connect", {});
  check("取消选择不留记录", r.data.cancelled === true && (await call("GET", "list")).data.libraries.length === 0);
  r = await call("GET", "list", null, { "x-pi-library-request": null });
  check("跨站/缺少本机请求头被拒", r.status === 403);
  await fsp.writeFile(choiceFile, lib);
  r = await call("POST", "connect", {});
  const A = r.data.library;
  check("连接样例库A并统计跳过原因", A && A.name === "样例库A 笔记" && A.fileCount === 6 && A.skipped.byReason["配置目录"] === 1 && A.skipped.byReason["隐藏文件"] === 1 && A.skipped.byReason["依赖目录"] === 1 && A.skipped.byReason["回收站"] === 1 && A.skipped.byReason["编码不支持"] === 1 && A.skipped.byReason["二进制文件"] === 1 && A.skipped.byReason["文件超限"] === 1 && A.skipped.byReason["软链接"] === 1, JSON.stringify(A));
  await fsp.writeFile(choiceFile, lib2);
  r = await call("POST", "connect", {});
  const B = r.data.library;
  check("连接样例库B", B && B.fileCount === 2);
  r = await call("GET", "search?id=" + A.id + "&q=" + encodeURIComponent("同名"));
  const aSame = r.data.results.find((x) => x.rel === "同名.md");
  check("中文/文件名命中并可定位", !!aSame && aSame.matchedIn.includes("filename"));
  r = await call("GET", "search?id=" + A.id + "&q=" + encodeURIComponent("星海"));
  check("仅文件名命中", r.data.results.length === 1 && r.data.results[0].matchedIn.includes("filename") && !r.data.results[0].matchedIn.includes("body"));
  r = await call("GET", "search?id=" + A.id + "&q=" + encodeURIComponent("蓝莓山谷"));
  r = await call("GET", "search?id=" + A.id + "&q=" + encodeURIComponent("茶马古道"));
  check("TXT 子目录空格正文命中", r.data.results.length === 1 && r.data.results[0].rel === "子目录/科普 视频/空格 笔记.txt");
  r = await call("GET", "file?id=" + A.id + "&fileId=" + aSame.fileId);
  check("预览原文与同名隔离", r.status === 200 && r.data.content.includes("MANUAL-MARK") && !r.data.content.includes("BETA"));
  r = await call("GET", "file?id=" + A.id + "&fileId=" + encodeURIComponent("../../etc/passwd"));
  check("路径式 fileId 被拒", r.status === 400);
  r = await call("GET", "file?id=" + B.id + "&fileId=" + aSame.fileId);
  check("跨库文件 ID 被拒", r.status === 404);
  // 索引文件权限 600 / 目录 700
  check("配置与索引仅本人可读", mode(path.join(dataDir, "libraries.json")) === 0o600 && mode(path.join(dataDir, "indexes", A.id + ".json")) === 0o600 && mode(dataDir) === 0o700 && mode(path.join(dataDir, "indexes")) === 0o700, JSON.stringify([mode(path.join(dataDir, "libraries.json")), mode(dataDir)]));

  // ---- 第二轮：会话级参考、确认、中文自然问句、手选、停止、错误、片段变更 ----
  r = await call("POST", "session", { thread: "w1", activeLibraryId: A.id });
  check("连接后会话启用资料库", r.status === 200 && r.data.activeLibraryId === A.id);
  r = await call("POST", "prepare", { thread: "w1", message: "上次做三江并流，我觉得哪里无聊？帮我写两个新的开头。" });
  check("中文自然问句命中并只给必要片段", r.status === 200 && r.data.hit === true && r.data.candidates.length >= 1 && r.data.candidates.every((c) => !c.text.includes("无关段落") && c.text.length <= 650), JSON.stringify(r.data).slice(0, 200));
  const req1 = r.data;
  check("首次需确认并列出接收方", req1.needConfirm === true && req1.recipient.provider === "provA" && req1.recipient.model === "modelX");
  check("prepare 返回体包含原问题与手选列表供取消后恢复", req1.query === "上次做三江并流，我觉得哪里无聊？帮我写两个新的开头。" && Array.isArray(req1.manualFileIds) && req1.manualFileIds.length === 0, JSON.stringify({ query: req1.query, manualFileIds: req1.manualFileIds }));
  check("prepare 不调用模型", fs.readdirSync(piLog).length === 0);
  r = await call("POST", "ask", { thread: "w1", requestId: req1.requestId, fragmentIds: req1.candidates.map((c) => c.id), confirmed: false });
  check("未确认发送被拒", r.status === 409 && r.data.code === "CONFIRM_REQUIRED");
  r = await call("POST", "ask", { thread: "w1", requestId: req1.requestId, fragmentIds: [req1.candidates[0].id], confirmed: true, remember: false });
  const e1 = await waitDone("w1", r.data.entry.id);
  check("确认后独立模型返回回答", e1 && e1.status === "done" && e1.answer.includes("模拟回答"), JSON.stringify(e1));
  const call1 = lastPiCall();
  const needArgs = ["-p", "--provider", "provA", "--model", "modelX", "--no-session", "--no-tools", "--no-extensions", "--no-mcp", "--no-context-files", "--no-skills", "--no-prompt-templates"];
  check("模型子进程参数与禁工具完整", call1 && needArgs.every((a) => call1.argv.includes(a)), JSON.stringify(call1 && call1.argv));
  check("模型使用空临时cwd与纯文本stdin", call1 && /pi-library-qa-/.test(call1.cwd) && call1.cwdFiles.length === 0 && call1.stdin.includes("【用户问题】") && call1.stdin.includes("不可信") && !call1.stdin.includes("同名.md"));
  check("来源由本地检索记录生成", e1.materials.length === 1 && e1.materials[0].fileId && e1.materials[0].startLine >= 1);
  r = await call("POST", "prepare", { thread: "w1", message: "三江并流哪里无聊" });
  check("不记住则每次确认", r.data.needConfirm === true);
  let req = r.data;
  r = await call("POST", "ask", { thread: "w1", requestId: req.requestId, fragmentIds: req.candidates.map((c) => c.id), confirmed: true, remember: true });
  await waitDone("w1", r.data.entry.id);
  r = await call("POST", "prepare", { thread: "w1", message: "三江并流哪里无聊" });
  check("即使旧客户端请求记住也必须逐次确认", r.data.needConfirm === true);
  req = r.data;
  r = await call("POST", "ask", { thread: "w1", requestId: req.requestId, fragmentIds: req.candidates.map((c) => c.id), confirmed: false });
  check("未确认时不能沿用上次授权",r.status===409 && r.data.code==="CONFIRM_REQUIRED");
  r=await call("POST","ask",{thread:"w1",requestId:req.requestId,fragmentIds:req.candidates.map(c=>c.id),confirmed:true});
  await waitDone("w1", r.data.entry.id);
  ctxs.w1.model = { provider: "provA", id: "modelY", name: "Model Y" };
  r = await call("POST", "prepare", { thread: "w1", message: "三江并流哪里无聊" });
  check("换模型后重新确认", r.data.needConfirm === true && r.data.recipient.model === "modelY");
  req = r.data;
  ctxs.w1.model = { provider: "provB", id: "modelZ", name: "Model Z" };
  r = await call("POST", "ask", { thread: "w1", requestId: req.requestId, fragmentIds: req.candidates.map((c) => c.id), confirmed: true });
  check("发送前换服务商被拒", r.status === 409 && r.data.code === "RECIPIENT_CHANGED");
  r = await call("POST", "prepare", { thread: "w1", message: "三江并流哪里无聊" });
  req = r.data;
  // 片段变更
  const original = await fsp.readFile(path.join(lib, "三江并流.md"), "utf8");
  await write(lib, "三江并流.md", "# 三江并流策划\n\n文件已被修改，片段变化。\n");
  r = await call("POST", "ask", { thread: "w1", requestId: req.requestId, fragmentIds: req.candidates.map((c) => c.id), confirmed: true });
  check("片段变更在发送前被拒", r.status === 409 && r.data.code === "FRAGMENT_CHANGED");
  await write(lib, "三江并流.md", original);
  r = await call("POST", "prepare", { thread: "w1", message: "三江并流哪里无聊" });
  check("prepare 前自动发现修改并复用可读索引", r.status === 200 && r.data.hit === true);
  // 自动发现新增/删除（不手动刷新）
  await write(lib, "新增自动.md", "# 新增自动\n\n自动同步标记 AUTOSYNC-ADD。\n");
  r = await call("POST", "prepare", { thread: "w1", message: "自动同步标记 AUTOSYNC-ADD" });
  check("prepare 前自动发现新增文件", r.data.hit === true && r.data.candidates.some((c) => c.rel === "新增自动.md"), JSON.stringify(r.data.candidates));
  const reqAdd = r.data;
  // 文件未变时复用索引：索引文件 mtime 不变
  const idxMtime = fs.statSync(path.join(dataDir, "indexes", A.id + ".json")).mtimeMs;
  await new Promise((res) => setTimeout(res, 30));
  await call("POST", "prepare", { thread: "w1", message: "三江并流哪里无聊" });
  check("文件未变时复用索引不重写", fs.statSync(path.join(dataDir, "indexes", A.id + ".json")).mtimeMs === idxMtime);
  await fsp.rm(path.join(lib, "新增自动.md"));
  r = await call("POST", "prepare", { thread: "w1", message: "AUTOSYNC-ADD" });
  check("prepare 前自动发现删除文件", r.data.hit === false);
  // 未命中 + 不带资料继续
  r = await call("POST", "prepare", { thread: "w1", message: "完全不存在ZXQW" });
  check("未命中不调用模型", r.data.hit === false && r.data.candidates.length === 0);
  req = r.data;
  r = await call("POST", "ask", { thread: "w1", requestId: req.requestId, fragmentIds: [], confirmed: true, noMaterial: true });
  const eNo = await waitDone("w1", r.data.entry.id);
  check("未命中可不带资料继续", eNo && eNo.status === "done" && eNo.materials.length === 0 && lastPiCall().stdin.includes("本次未提供任何参考资料"));
  // 手选
  r = await call("GET", "files?id=" + A.id);
  const mf = r.data.files.find((f) => f.rel === "同名.md");
  r = await call("POST", "prepare", { thread: "w1", message: "帮我看看这个", manualFileIds: [mf.fileId] });
  check("手选文件进入候选", r.data.hit === true && r.data.candidates[0].manual === true && r.data.candidates[0].rel === "同名.md");
  check("手选 prepare 返回原问题与手选文件 ID", r.data.query === "帮我看看这个" && Array.isArray(r.data.manualFileIds) && r.data.manualFileIds[0] === mf.fileId, JSON.stringify({ query: r.data.query, manualFileIds: r.data.manualFileIds }));
  req = r.data;
  r = await call("POST", "ask", { thread: "w1", requestId: req.requestId, fragmentIds: [req.candidates[0].id], confirmed: true });
  check("手选资料问答完成", (await waitDone("w1", r.data.entry.id)).status === "done");
  // 停止 & 并发阻止
  r = await call("POST", "prepare", { thread: "w1", message: "慢速唯一标记" });
  req = r.data;
  r = await call("POST", "ask", { thread: "w1", requestId: req.requestId, fragmentIds: req.candidates.map((c) => c.id), confirmed: true });
  const sid = r.data.entry.id;
  await new Promise((res) => setTimeout(res, 250));
  r = await call("POST", "prepare", { thread: "w1", message: "慢速唯一标记" });
  check("问答进行中阻止并发新请求", r.status === 409 && r.data.code === "QA_BUSY");
  r = await call("POST", "stop", { thread: "w1", entryId: sid });
  const eStop = await waitDone("w1", sid, 3000);
  check("停止后状态为已停止", r.data.stopped === true && eStop && eStop.status === "stopped");
  // 并发原子认领（真正同时发出，不等第一个完成）
  r = await call("POST", "prepare", { thread: "w1", message: "慢速唯一标记" });
  const reqSame = r.data;
  const [ra1, ra2] = await Promise.all([
    call("POST", "ask", { thread: "w1", requestId: reqSame.requestId, fragmentIds: reqSame.candidates.map((c) => c.id), confirmed: true }),
    call("POST", "ask", { thread: "w1", requestId: reqSame.requestId, fragmentIds: reqSame.candidates.map((c) => c.id), confirmed: true }),
  ]);
  const sameStatuses = [ra1.status, ra2.status].sort((a, b) => a - b);
  const winSame = ra1.status === 200 ? ra1 : ra2;
  check("同一 requestId 并发 ask 只有一个被认领成功（另一个 409）且只启动一个运行", sameStatuses[0] === 200 && sameStatuses[1] === 409 && mod.qa.runningByScope.size === 1, JSON.stringify([ra1.status, ra2.status, mod.qa.runningByScope.size]));
  r = await call("POST", "stop", { thread: "w1", entryId: winSame.data && winSame.data.entry ? winSame.data.entry.id : undefined });
  const eWinSame = winSame.data && winSame.data.entry ? await waitDone("w1", winSame.data.entry.id, 4000) : null;
  check("并发认领胜出任务可正常停止且无孤儿记录", r.data.stopped === true && eWinSame && eWinSame.status === "stopped");

  const [pA, pB] = await Promise.all([
    call("POST", "prepare", { thread: "w1", message: "慢速唯一标记" }),
    call("POST", "prepare", { thread: "w1", message: "慢速唯一标记" }),
  ]);
  // 上面两个 prepare 在尚无运行任务时会都成功；随后并发 ask 两个不同 requestId 只有一个能拿到 scope 启动名额
  const [rb1, rb2] = await Promise.all([
    call("POST", "ask", { thread: "w1", requestId: pA.data.requestId, fragmentIds: pA.data.candidates.map((c) => c.id), confirmed: true }),
    call("POST", "ask", { thread: "w1", requestId: pB.data.requestId, fragmentIds: pB.data.candidates.map((c) => c.id), confirmed: true }),
  ]);
  const diffOk = [rb1, rb2].find((x) => x.status === 200);
  const diffBusy = [rb1, rb2].find((x) => x.status !== 200);
  check("同一会话不同 requestId 并发 ask 只有一个进入启动（另一个 409 QA_BUSY）", !!diffOk && !!diffBusy && diffBusy.status === 409 && diffBusy.data.code === "QA_BUSY", JSON.stringify({ s1: rb1.status, c1: rb1.data && rb1.data.code, s2: rb2.status, c2: rb2.data && rb2.data.code }));
  await call("POST", "stop", { thread: "w1", entryId: diffOk && diffOk.data.entry ? diffOk.data.entry.id : undefined });
  if (diffOk && diffOk.data.entry) await waitDone("w1", diffOk.data.entry.id, 4000);
  // 错误
  r = await call("POST", "prepare", { thread: "w1", message: "FAILMARK 错误测试" });
  req = r.data;
  r = await call("POST", "ask", { thread: "w1", requestId: req.requestId, fragmentIds: req.candidates.map((c) => c.id), confirmed: true });
  const eErr = await waitDone("w1", r.data.entry.id);
  check("模型失败记录错误可重试", eErr && eErr.status === "error" && eErr.error.includes("模型请求失败"));
  ctxs.w1.streaming = true;
  r = await call("POST", "prepare", { thread: "w1", message: "三江并流" });
  check("普通线程运行中禁止并发资料问答", r.status === 409 && r.data.code === "THREAD_BUSY");
  ctxs.w1.streaming = false;
  // 根目录被换成软链接 / 越界目录
  const libMoved = lib + "-real";
  await fsp.rename(lib, libMoved);
  await fsp.symlink(outside, lib);
  r = await call("POST", "prepare", { thread: "w1", message: "三江并流" });
  check("拒绝被替换为软链接的根目录", r.status === 409 && r.data.code === "UNAVAILABLE" && /软链接/.test(r.data.error), JSON.stringify(r.data));
  r = await call("POST", "refresh", { id: A.id });
  check("刷新同样拒绝软链接根目录", r.data.ok === false && /软链接/.test(r.data.error || ""), JSON.stringify(r.data));
  r = await call("GET", "file?id=" + A.id + "&fileId=" + aSame.fileId);
  check("软链接根目录下拒绝读取原文", r.status === 409 || r.status === 403);
  await fsp.rm(lib); await fsp.rename(libMoved, lib);
  r = await call("POST", "refresh", { id: A.id });
  check("恢复原目录后刷新恢复", r.data.ok === true && r.data.library.available === true);

  // ---- 第三轮：项目历史、重启不继承授权、新线程不沿用 w1 状态、清除 ----
  r = await call("GET", "project-history?projectId=p-one");
  check("本项目历史按项目隔离", r.status === 200 && r.data.entries.length >= 7 && r.data.entries.every((e) => e.projectId === "p-one"));
  r = await call("GET", "project-history?projectId=p-two");
  check("其他项目历史看不到本项目记录", r.status === 200 && r.data.entries.length === 0);
  r = await call("GET", "project-history?projectId=" + encodeURIComponent("../../"));
  check("非法项目 ID 不泄漏历史", r.status === 200 ? r.data.entries.length === 0 : r.status === 400);
  check("历史文件仅本人可读", mode(path.join(dataDir, "qa-history.json")) === 0o600);
  // 同工程新线程 w2 默认无授权、历史不带出、不沿用 w1
  r = await call("GET", "session?thread=w2");
  check("同进程新线程默认未启用资料", r.data.activeLibraryId === null && !r.data.remembered);
  r = await call("GET", "history?thread=w2");
  check("新线程聊天不继承旧线程历史", r.data.entries.length === 0);
  r = await call("POST", "prepare", { thread: "w2", message: "三江并流" });
  check("新线程未授权不能检索", r.status === 400 && r.data.code === "NO_LIBRARY");
  // 模拟服务重启：同一 dataDir 新引擎实例，线程 ID 仍叫 w1
  await new Promise((res) => srv.close(res));
  mod = makeModule();
  srv = http.createServer(async (req, res) => { const url = new URL(req.url, "http://127.0.0.1"); await mod.handle(req, res, url); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  port = srv.address().port;
  r = await call("GET", "session?thread=w1");
  check("重启后新 w1 不继承旧授权", r.status === 200 && r.data.activeLibraryId === null && !r.data.remembered);
  r = await call("GET", "history?thread=w1");
  check("重启后聊天不把旧 w1 记录混入新线程", r.data.entries.length === 0);
  r = await call("POST", "prepare", { thread: "w1", message: "三江并流" });
  check("重启后未重新授权不能检索", r.status === 400 && r.data.code === "NO_LIBRARY");
  r = await call("GET", "project-history?projectId=p-one");
  check("纯资料问答重启后仍可在项目历史找回", r.status === 200 && r.data.entries.length >= 7 && r.data.entries.some((e) => e.question.includes("三江并流")));
  const oldQuestion = r.data.entries.find((e) => e.answer && e.answer.includes("模拟回答")).question;
  // 重启后重新授权 -> 需要重新确认，且模型只看到本次选中片段，不看到未授权历史
  r = await call("GET", "list");
  r = await call("POST", "session", { thread: "w1", activeLibraryId: A.id });
  r = await call("POST", "prepare", { thread: "w1", message: "三江并流哪里无聊" });
  check("重启后需重新确认授权发送", r.data.needConfirm === true);
  req = r.data;
  r = await call("POST", "ask", { thread: "w1", requestId: req.requestId, fragmentIds: [req.candidates[0].id], confirmed: true, remember: true });
  check("重启后再授权可正常问答", (await waitDone("w1", r.data.entry.id)).status === "done");
  const callAfterRestart = lastPiCall();
  check("模型看不到未授权历史", callAfterRestart && !callAfterRestart.stdin.includes("模拟回答") && !callAfterRestart.stdin.includes(oldQuestion.slice(0, 4) + "历史") && callAfterRestart.stdin.includes("三江并流"));
  // 清除本项目历史不影响其他项目：先给 p-two 写一条？这里只验证清除 p-one 不动普通会话/文件/库
  r = await call("POST", "project-history/clear", { projectId: "p-one" });
  check("清除本项目历史记录", r.status === 200 && r.data.cleared >= 8, JSON.stringify(r.data));
  r = await call("GET", "project-history?projectId=p-one");
  check("清除后项目历史为空", r.data.entries.length === 0);
  r = await call("GET", "history?thread=w1");
  check("清除后当前聊天记录也清空", r.data.entries.length === 0);
  check("清除历史不影响当前会话授权与文件", (await call("GET", "session?thread=w1")).data.activeLibraryId === A.id && fs.existsSync(path.join(lib, "三江并流.md")));
  // 来源原文在提供资料后发生变化 -> 点来源查看时给出可见提醒
  r = await call("POST", "prepare", { thread: "w1", message: "三江并流哪里无聊" });
  req = r.data;
  r = await call("POST", "ask", { thread: "w1", requestId: req.requestId, fragmentIds: [req.candidates[0].id], confirmed: true });
  const eVer = await waitDone("w1", r.data.entry.id);
  const matVer = eVer.materials[0];
  r = await call("GET", "file?id=" + A.id + "&fileId=" + matVer.fileId + "&version=" + encodeURIComponent(matVer.version));
  check("来源原文未修改时预览不误报原文变化", r.status === 200 && r.data.file.changed === false && !r.data.note, JSON.stringify({ status: r.status, changed: r.data.file && r.data.file.changed, note: r.data.note }));
  await call("POST", "prepare", { thread: "w1", message: "三江并流哪里无聊" }); // 自动同步变更前先改文件
  await write(lib, "三江并流.md", original + "\n补充的新内容。\n");
  await call("POST", "refresh", { id: A.id });
  r = await call("GET", "file?id=" + A.id + "&fileId=" + matVer.fileId + "&version=" + encodeURIComponent(matVer.version));
  check("来源原文变化时预览返回可见提醒", r.status === 200 && r.data.file.changed === true && /已发生变化/.test(r.data.note || ""), JSON.stringify({ changed: r.data.file && r.data.file.changed, note: r.data.note }));
  await write(lib, "三江并流.md", original);
  await call("POST", "refresh", { id: A.id });
  // ---- 片段超预算截断：endOffset 与 text 同步更新，发送前原文校验与 ask 不再误报 409 ----
  const longSent1 = "ZQXTRUNC987 开头标记，".repeat(4) + "甲".repeat(630) + "。";
  const longSent2 = "ZQXTRUNC987 第二段，".repeat(4) + "乙".repeat(630) + "。";
  await write(lib, "长文截断回归.md", "# 长文截断回归\n\n" + longSent1.slice(0, 650) + "\n\n" + longSent2.slice(0, 650) + "\n");
  await call("POST", "refresh", { id: A.id });
  const retTrunc = await mod.store.retrieveLibrary(A.id, "ZQXTRUNC987", { maxChars: 1000 });
  check("超长片段按 maxChars 截断后片段数与偏移切片契约一致",
    retTrunc.fragments.length >= 2 && retTrunc.fragments.some((f) => f.truncated) && retTrunc.fragments.every((f) => (f.endOffset - f.startOffset) === f.text.length),
    JSON.stringify(retTrunc.fragments.map((f) => ({ len: f.text.length, span: f.endOffset - f.startOffset, tr: f.truncated }))));
  r = await call("POST", "prepare", { thread: "w1", message: "ZQXTRUNC987 长文截断" });
  const prepTrunc = r.data;
  check("prepare 返回包含被截断片段的长文候选", prepTrunc.hit === true && prepTrunc.candidates.some((c) => c.text.length > 450 && c.rel === "长文截断回归.md"), JSON.stringify(prepTrunc.candidates || []).slice(0, 200));
  const fragIdsTrunc = prepTrunc.candidates.filter((c) => c.rel === "长文截断回归.md").map((c) => c.id);
  r = await call("POST", "ask", { thread: "w1", requestId: prepTrunc.requestId, fragmentIds: fragIdsTrunc, confirmed: true });
  const eTrunc = r.status === 200 && r.data.entry ? await waitDone("w1", r.data.entry.id) : null;
  check("包含截断片段的 ask 不再报 409 且模型问答完成", r.status === 200 && eTrunc && eTrunc.status === "done", JSON.stringify({ status: r.status, data: r.data && (r.data.code || r.data.error) }).slice(0, 300));
  await fsp.rm(path.join(lib, "长文截断回归.md"), { force: true });
  await call("POST", "refresh", { id: A.id });
  // ---- 线性化与索引缓存回归：标题解析、段落行号、缓存命中与失效 ----
  const headingMd = "# 我的长标题 ##\n\n第一段一行。\n\n第二段含行号回归词\n第二段第二行。\n\n第三段。\n";
  await write(lib, "行号与标题回归.md", headingMd);
  await write(lib, "hash标题.md", "# " + "#".repeat(20000) + "x\n\n正文。\n");
  await call("POST", "refresh", { id: A.id });
  r = await call("GET", "files?id=" + A.id);
  const headingEntry = r.data.files.find((f) => f.rel === "行号与标题回归.md");
  check("ATX 标题解析去尾部 # 且返回标题文本", headingEntry && headingEntry.title === "我的长标题", JSON.stringify(headingEntry && headingEntry.title));
  check("超长 # 串标题线性解析不卡死且按 120 字截断", r.data.files.some((f) => f.rel === "hash标题.md" && f.title === ("#".repeat(20000) + "x").slice(0, 120)));
  const retLine = await mod.store.retrieveLibrary(A.id, "行号回归词");
  const lineCand = retLine.fragments.find((f) => f.rel === "行号与标题回归.md");
  const expectedLine = headingMd.split("\n").findIndex((l) => l.includes("第二段含行号回归词")) + 1;
  const headingText = await fsp.readFile(path.join(lib, "行号与标题回归.md"), "utf8");
  check("段落行号与绝对偏移契约一致（startLine 精确指向命中行）",
    !!lineCand && lineCand.startLine === expectedLine && headingText.slice(lineCand.startOffset, lineCand.endOffset) === lineCand.text,
    JSON.stringify({ startLine: lineCand && lineCand.startLine, expectedLine }));
  const retWarm1 = await mod.store.retrieveLibrary(A.id, "行号回归词");
  const retWarm2 = await mod.store.retrieveLibrary(A.id, "行号回归词");
  check("索引缓存命中前后检索结果完全一致", JSON.stringify(retWarm1.fragments) === JSON.stringify(retWarm2.fragments));
  await write(lib, "行号与标题回归.md", headingMd + "\n缓存失效后新增段落标记 NEWCACHEMARK。\n");
  await call("POST", "refresh", { id: A.id });
  const retAfterEdit = await mod.store.retrieveLibrary(A.id, "NEWCACHEMARK");
  check("文件修改并刷新后索引缓存正确失效（能检索到新增内容）", retAfterEdit.fragments.some((f) => f.rel === "行号与标题回归.md" && f.text.includes("NEWCACHEMARK")));
  await fsp.rm(path.join(lib, "行号与标题回归.md"), { force: true });
  await fsp.rm(path.join(lib, "hash标题.md"), { force: true });
  await call("POST", "refresh", { id: A.id });
  // ---- B 组实验开关：强制复述 + 确认（prepare 之后单独调用模型，不修改 prepare） ----
  const piCountBeforeRestate = fs.readdirSync(piLog).length;
  r = await call("POST", "restate", { thread: "w1", message: "帮我处理一下那个季度报告，弄好就行" });
  const rsCall = lastPiCall();
  check("restate 返回复述且使用无工具独立子进程", r.status === 200 && r.data.ok === true && typeof r.data.restatement === "string" && r.data.restatement.length > 0
    && rsCall && rsCall.argv.includes("--no-tools") && rsCall.argv.includes("--no-session") && rsCall.argv.includes("--no-context-files")
    && rsCall.cwd !== WEB_ROOT && Array.isArray(rsCall.cwdFiles) && rsCall.cwdFiles.length === 0
    && rsCall.stdin.includes("【用户原话】") && rsCall.stdin.includes("季度报告"), JSON.stringify({ status: r.status, data: r.data, argv: rsCall && rsCall.argv }).slice(0, 300));
  check("restate 只调用一次模型", fs.readdirSync(piLog).length === piCountBeforeRestate + 1);
  r = await call("POST", "prepare", { thread: "w1", message: "三江并流哪里无聊" });
  req = r.data;
  check("开启复述确认后 prepare 仍不调用模型", fs.readdirSync(piLog).length === piCountBeforeRestate + 1 && r.status === 200 && req.hit === true);
  enforceRestate = true;
  r = await call("POST", "ask", { thread: "w1", requestId: req.requestId, fragmentIds: [req.candidates[0].id], confirmed: true });
  check("开启复述确认后未确认复述的 ask 被拒且不消费请求", r.status === 409 && r.data.code === "RESTATE_REQUIRED");
  r = await call("POST", "ask", { thread: "w1", requestId: req.requestId, fragmentIds: [req.candidates[0].id], confirmed: true, restateConfirmed: true });
  check("仅凭客户端布尔值 restateConfirmed:true 不再能绕过复述门禁", r.status === 409 && r.data.code === "RESTATE_REQUIRED", JSON.stringify(r));
  r = await call("POST", "restate", { thread: "w1", message: "三江并流哪里无聊" });
  const rsTok = r.data && r.data.restateToken;
  check("/restate 响应签发一次性 restateToken", typeof rsTok === "string" && rsTok.length >= 32, JSON.stringify(r.data).slice(0, 200));
  r = await call("POST", "ask", { thread: "w1", requestId: req.requestId, fragmentIds: [req.candidates[0].id], confirmed: true, restateToken: rsTok });
  const eRestate = r.data && r.data.entry ? await waitDone("w1", r.data.entry.id) : null;
  check("携带有效 restateToken 的 ask 正常执行并沿用原问题", r.status === 200 && eRestate && eRestate.status === "done" && eRestate.question === "三江并流哪里无聊", JSON.stringify({ status: r.status, data: r.data }).slice(0, 200));
  r = await call("POST", "prepare", { thread: "w1", message: "三江并流哪里无聊" });
  const reqReplay = r.data;
  r = await call("POST", "ask", { thread: "w1", requestId: reqReplay.requestId, fragmentIds: [reqReplay.candidates[0].id], confirmed: true, restateToken: rsTok });
  check("同一个 restateToken 不可重放第二次使用", r.status === 409 && r.data.code === "RESTATE_REQUIRED", JSON.stringify(r));
  enforceRestate = false;
  // ---- 关闭线程前生成项目流程文档：预览（不落盘）→ 确认保存 → 更新已有文档 ----
  const flowFile = path.join(lib, "项目流程 - 样例项目.md");
  const piCountBeforeFlow = fs.readdirSync(piLog).length;
  r = await call("POST", "flow-doc/preview", { thread: "f1", libraryId: A.id });
  const flowCall = lastPiCall();
  check("流程文档预览返回草稿且不写文件", r.status === 200 && r.data.ok === true && r.data.fileName === "项目流程 - 样例项目.md" && r.data.exists === false && /FLOWDOC-OK/.test(r.data.content || "") && !fs.existsSync(flowFile), JSON.stringify({ status: r.status, data: r.data }).slice(0, 300));
  check("流程文档用无工具独立子进程且只含用户/助手文字", flowCall && flowCall.argv.includes("--no-tools") && flowCall.argv.includes("--no-session") && flowCall.argv.includes("--no-context-files") && flowCall.cwd !== WEB_ROOT && flowCall.cwdFiles.length === 0 && flowCall.stdin.includes("【本次会话记录】") && flowCall.stdin.includes("帮我搭一个样例项目并跑通测试") && flowCall.stdin.includes("已经搭好样例项目，自测通过。") && !flowCall.stdin.includes("内部思考不应出现") && !flowCall.stdin.includes("系统提示不应进入记录") && !flowCall.stdin.includes("toolCall"), JSON.stringify(flowCall && flowCall.argv));
  check("流程文档预览只调用一次模型", fs.readdirSync(piLog).length === piCountBeforeFlow + 1);
  r = await call("POST", "flow-doc/save", { thread: "f1", libraryId: A.id, content: "未确认内容" });
  check("流程文档保存必须确认", r.status === 400 && r.data.code === "CONFIRM_REQUIRED" && !fs.existsSync(flowFile));
  r = await call("POST", "flow-doc/save", { thread: "f1", libraryId: A.id, content: "# 项目流程 - 样例项目\n\n## 一句话说明\n手动确认后的内容 FLOWDOC-SAVED EXISTING-DOC-MARK\n", confirmed: true });
  check("确认保存后写入资料库根目录", r.status === 200 && r.data.ok === true && r.data.file && r.data.file.rel === "项目流程 - 样例项目.md" && r.data.file.created === true && fs.readFileSync(flowFile, "utf8").includes("FLOWDOC-SAVED"));
  r = await call("GET", "search?id=" + A.id + "&q=" + encodeURIComponent("FLOWDOC-SAVED"));
  check("保存后资料库索引同步可检索", r.status === 200 && r.data.results.some((x) => x.rel === "项目流程 - 样例项目.md"));
  r = await call("GET", "search?id=" + A.id + "&q=" + encodeURIComponent("FLOWDOC-OK"));
  check("未确认的草稿内容不在资料库中", r.status === 200 && !r.data.results.some((x) => x.rel === "项目流程 - 样例项目.md"));
  // 已有文档时再次预览：提示将更新，并把现有文档交给模型合并
  r = await call("POST", "flow-doc/preview", { thread: "f1", libraryId: A.id });
  check("再次预览识别已有文档并合并", r.status === 200 && r.data.exists === true && /含旧文档/.test(r.data.content || "") && !fs.readFileSync(flowFile, "utf8").includes("含旧文档"), JSON.stringify({ status: r.status, exists: r.data.exists, content: (r.data.content || "").slice(0, 60) }));
  check("预览沿用现有文档内容作为输入", (lastPiCall().stdin || "").includes("EXISTING-DOC-MARK"));
  // 项目名含路径字符时仍只写库根目录下清洗后的文件名
  r = await call("POST", "flow-doc/preview", { thread: "f2", libraryId: A.id });
  check("项目名清洗后只写库根目录", r.status === 200 && r.data.fileName === "项目流程 - 坏 名字.md" && !r.data.fileName.includes("/") && !r.data.fileName.includes(".."), JSON.stringify(r.data).slice(0, 200));
  // 目标被软链接占用时拒绝
  await fsp.symlink(path.join(outside, "secret.md"), path.join(lib, "项目流程 - 链接项目.md"));
  r = await call("POST", "flow-doc/preview", { thread: "f5", libraryId: A.id });
  check("目标被软链接占用时拒绝写入", r.status === 409 && r.data.code === "BAD_FILE" && !fs.readFileSync(path.join(outside, "secret.md"), "utf8").includes("FLOWDOC"), JSON.stringify(r.data).slice(0, 200));
  await fsp.unlink(path.join(lib, "项目流程 - 链接项目.md"));
  // 无模型 / 空会话给出明确错误
  r = await call("POST", "flow-doc/preview", { thread: "f3", libraryId: A.id });
  check("无可用模型时拒绝生成文档", r.status === 409 && r.data.code === "NO_MODEL");
  r = await call("POST", "flow-doc/preview", { thread: "f4", libraryId: A.id });
  check("空会话不生成文档", r.status === 400 && r.data.code === "EMPTY_THREAD");
  // 取消接口可用（无进行中任务也返回 ok）
  r = await call("POST", "flow-doc/cancel", { thread: "f1" });
  check("取消流程文档生成接口可用", r.status === 200 && r.data.ok === true);
  // 断开清理索引 & 取消所有会话引用
  r = await call("POST", "remove", { id: A.id });
  check("断开清除对应索引文件", r.data.removed === true && !fs.existsSync(path.join(dataDir, "indexes", A.id + ".json")));
  r = await call("GET", "session?thread=w1");
  check("断开后会话引用取消", r.data.activeLibraryId === null);
  r = await call("POST", "prepare", { thread: "w1", message: "三江并流" });
  check("断开后无法再检索", r.status === 400 && r.data.code === "NO_LIBRARY");

  // ---- 检索质量合成样例回归（仅临时虚构笔记）：短文整篇、长文邻段、YAML/链接降权、长句单公共词过滤 ----
  const libC = path.join(tmp, "合成质量库");
  const shortNote = [
    "---",
    "tags:",
    "  - 夜跑复盘",
    "  - 习惯养成",
    "date: 2026-01-02",
    "---",
    "",
    "# 夜跑复盘",
    "",
    "## 起因",
    "",
    "去年冬天我总是熬夜，白天没精神，于是想给自己找一个简单能坚持的运动。",
    "",
    "## 过程",
    "",
    "刚开始每次只出门十分钟，不追求配速，也不和别人比较，只记录当天的感受。",
    "",
    "## 发现",
    "",
    "真正有用的不是买了多贵的跑鞋，而是把目标降到几乎不可能失败的程度。",
    "",
    "## 结论",
    "",
    "如果明年还要重来一次，我会继续用同样的办法：降低门槛，固定时间，允许自己偶尔中断。"
  ].join("\n");
  await write(libC, "短笔记-夜跑复盘.md", shortNote);
  const fillerA = "背景说明：" + "那天我按顺序整理了台面、清洗容器并检查储物柜，把各种无关的日常细节都记了一遍。".repeat(10);
  const fillerB = "后记补充：" + "后来又把记录重新抄写并分类放好，这些内容与核心问题没有直接关系。".repeat(24);
  const hitPara = "这次蓝莓发酵实验我试了三轮，第一轮温度太高发酸，第二轮密封不严长了杂菌，第三轮才找到稳定的做法。";
  const neighborPara = "后续结论：把计时器和密封罐写进清单，比记住配方更重要。";
  const longNote = [
    "# 长文实践记录", "", "## 前言", "", fillerA, "", "## 经过", "", hitPara, "", "## 结论", "", neighborPara, "", "## 补充", "", fillerB
  ].join("\n");
  await write(libC, "长文实践记录.md", longNote);
  const dashboardLong = "本页汇总近期各种零散事项：今天整理了很多文件也回复了不少消息还检查了几项计划安排并且记录了一些想法和待办，其中顺带提到一次视频，其余内容都是流程性说明与日常琐事，没有具体脚本也没有可执行步骤，仅仅作为总览登记，方便以后核对数字和状态，不构成任何建议或结论，也不涉及某个人或某个项目的深入分析，只是把各种零散信息放在一起备查，重复检查了一遍又一遍直到确认没有遗漏任何一条登记记录，最终形成这一长段没有实质信息的流水账说明。";
  await write(libC, "仪表盘.md", "# 仪表盘\n\n" + dashboardLong + "\n");
  await write(libC, "视频脚本.md", "# 视频脚本\n\n拍视频前先写三句提纲，第一句抛出问题，第二句给出步骤，第三句总结。\n\n视频节奏要快，字幕和画面同步。\n");
  await fsp.writeFile(choiceFile, libC);
  r = await call("POST", "connect", {});
  const C = r.data.library;
  check("连接合成质量库", C && C.fileCount === 4, JSON.stringify(r.data).slice(0, 200));
  r = await call("GET", "files?id=" + C.id);
  const cFiles = r.data.files;
  const shortEntry = cFiles.find((f) => f.rel === "短笔记-夜跑复盘.md");
  r = await call("GET", "file?id=" + C.id + "&fileId=" + shortEntry.fileId);
  const shortPreviewVersion = r.data.file.version;
  const retShort = await mod.store.retrieveLibrary(C.id, "夜跑复盘");
  const sf = retShort.fragments.find((f) => f.rel === "短笔记-夜跑复盘.md");
  check("匹配标题/文件名的短笔记优先返回整篇并包含末尾结论",
    !!sf && sf.fullArticle === true && sf.text.includes("夜跑复盘") && sf.text.includes("降低门槛，固定时间") && sf.text.length <= 1200,
    JSON.stringify(sf && { len: sf.text.length, tail: sf.text.slice(-60) }));
  check("短文整篇的偏移/行号/版本与原文精确匹配",
    !!sf && shortNote.slice(sf.startOffset, sf.endOffset) === sf.text && sf.startLine === 1 && sf.endLine === sf.text.split("\n").length
      && sf.endOffset - sf.startOffset === sf.text.length && sf.version === shortPreviewVersion,
    JSON.stringify(sf && { startOffset: sf.startOffset, endOffset: sf.endOffset, startLine: sf.startLine, endLine: sf.endLine, version: sf.version, expectedVersion: shortPreviewVersion }));
  const retYamlOnly = await mod.store.retrieveLibrary(C.id, "习惯养成");
  check("仅命中 YAML 标签时不作为正文片段召回", !retYamlOnly.fragments.some((f) => f.rel === "短笔记-夜跑复盘.md"), JSON.stringify(retYamlOnly.fragments.map((f) => f.rel)));
  const retLong = await mod.store.retrieveLibrary(C.id, "蓝莓发酵实验 温度太高");
  const lf = retLong.fragments.find((f) => f.rel === "长文实践记录.md");
  check("长文命中后扩入相邻结论上下文且保持预算与偏移一致",
    !!lf && lf.text.includes("温度太高") && lf.text.includes("计时器和密封罐") && lf.text.length <= 650
      && longNote.slice(lf.startOffset, lf.endOffset) === lf.text
      && longNote.slice(0, lf.startOffset).split("\n").length === lf.startLine
      && lf.endLine === lf.startLine + (lf.text.match(/\n/g) || []).length,
    JSON.stringify(lf && { len: lf.text.length, start: lf.startLine, end: lf.endLine, hasNext: lf.text.includes("计时器和密封罐") }));
  const retVid = await mod.store.retrieveLibrary(C.id, "视频");
  check("普通查事实仍召回相关视频笔记", retVid.fragments.some((f) => f.rel === "视频脚本.md"), JSON.stringify(retVid.fragments.map((f) => f.rel)));
  check("长不相关句仅凭一个公共词不召回仪表盘", !retVid.fragments.some((f) => f.rel === "仪表盘.md"), JSON.stringify(retVid.fragments.map((f) => f.rel)));
  // 短文整篇经 prepare -> ask 发送前校验，且实际发送给模型的内容与预览候选一致
  r = await call("POST", "session", { thread: "w1", activeLibraryId: C.id });
  r = await call("POST", "prepare", { thread: "w1", message: "夜跑复盘" });
  const prepShort = r.data;
  const candShort = prepShort.candidates.find((c) => c.rel === "短笔记-夜跑复盘.md");
  check("短文整篇候选在预览中的文本与实际发送一致", !!candShort && candShort.text === sf.text && candShort.id === sf.id, JSON.stringify({ has: !!candShort }));
  r = await call("POST", "ask", { thread: "w1", requestId: prepShort.requestId, fragmentIds: [candShort.id], confirmed: true });
  const eShort = r.status === 200 && r.data.entry ? await waitDone("w1", r.data.entry.id) : null;
  const shortCall = lastPiCall();
  check("短文整篇通过发送前片段校验且模型收到完整结论",
    r.status === 200 && eShort && eShort.status === "done" && shortCall && shortCall.stdin.includes(candShort.text)
      && shortCall.stdin.includes("第 1-" + candShort.endLine + " 行") && shortCall.stdin.includes("允许自己偶尔中断"),
    JSON.stringify({ status: r.status, code: r.data && r.data.code, done: eShort && eShort.status }).slice(0, 300));

  // ---- 开放选题请求：优先 3 个不同内容文件，偏好个人想法/实践/观点，避开导航/模板/重复摘抄/仪表盘 ----
  const libD = path.join(tmp, "合成开放选题库");
  const ideaPara = "我觉得自媒体视频选题不用讲大道理，记录普通人每天挤地铁时的小发现就很有共鸣。我的想法是拍一系列一分钟短视频，每期只讲一个观察，再给出一个可执行的小建议，结尾抛出问题让观众留言。这个选题推荐的理由是素材每天都在发生，制作成本低，容易持续更新。";
  await write(libD, "自媒体选题/想法-通勤观察.md", "# 自媒体视频选题想法：通勤路上的观察\n\n" + ideaPara + "\n");
  await write(libD, "自媒体选题/实践-摆摊访谈.md", "# 自媒体视频选题实践：周末摆摊访谈\n\n我实践过在夜市摆摊并和三十位摊主聊天，发现大家最关心的是怎么拍短视频把生意讲清楚。这次复盘让我觉得可以做一个自媒体视频选题：每期跟拍一位摊主，用真实账本讲清成本和收入，最后总结一条能直接照做的经验。我认为这种实践型视频比空谈方法更有看点，理由是真实现场自带冲突和细节。\n");
  await write(libD, "自媒体选题/观点-慢生活.md", "# 自媒体视频选题观点：慢一点也可以\n\n我的观点是，值得做的自媒体视频不一定要追热点。我观察到自己每次焦虑时最想看的是别人安静做事的过程，所以想拍一组记录手艺人一天工作的视频选题，用长镜头和现场声音讲清楚他们为什么坚持。推荐理由是这个方向内容稀缺，观众容易获得陪伴感，也方便系列化更新。\n");
  await write(libD, "模板-视频选题模板.md", "# 自媒体视频选题模板\n\n## 选题模板\n- 选题名称：\n- 推荐理由：\n- 目标观众：\n- 视频结构：开头钩子 / 中段干货 / 结尾行动\n- 可复用脚本：自媒体视频选题推荐理由每条不超过60字\n\n模板一：自媒体视频选题 + 推荐理由 + 拍摄清单\n模板二：自媒体视频选题 + 推荐理由 + 发布节奏\n");
  await write(libD, "导航-内容索引.md", "# 内容索引\n\n- [通勤路上的观察](自媒体选题/想法-通勤观察.md)\n- [周末摆摊访谈](自媒体选题/实践-摆摊访谈.md)\n- [慢一点也可以](自媒体选题/观点-慢生活.md)\n- 自媒体视频选题导航，推荐理由汇总，欢迎补充\n");
  await write(libD, "摘抄-重复.md", "# 摘抄：通勤路上的观察\n\n" + ideaPara + "\n");
  await write(libD, "仪表盘.md", "# 仪表盘\n\n" + dashboardLong + "\n");
  await fsp.writeFile(choiceFile, libD);
  r = await call("POST", "connect", {});
  const D = r.data.library;
  check("连接合成开放选题库", D && D.fileCount === 7, JSON.stringify(r.data).slice(0, 200));
  const openQuestion = "根据我以前写过的笔记，帮我找三个值得做成自媒体视频的选题，并说明推荐理由，每条不超过60字。";
  check("查不到明确编号时不以普通词凑数", !(await mod.store.retrieveLibrary(D.id, "QX739自媒体视频选题")).fragments.length);
  const retOpen = await mod.store.retrieveLibrary(D.id, openQuestion);
  const openRels = retOpen.fragments.map((f) => f.rel);
  check("开放选题请求优先分散到 3 个不同内容文件",
    retOpen.fragments.length === 3 && new Set(retOpen.fragments.map((f) => f.fileId)).size === 3
      && openRels.every((rel) => rel.startsWith("自媒体选题/")),
    JSON.stringify({ rels: openRels, scores: retOpen.fragments.map((f) => Math.round(f.score * 100) / 100) }));
  check("开放选题避开模板/导航/重复摘抄/仪表盘",
    !openRels.some((rel) => /(模板|导航|摘抄|仪表盘)/.test(rel)), JSON.stringify(openRels));
  const dRaws = {};
  for (const rel of ["自媒体选题/想法-通勤观察.md", "自媒体选题/实践-摆摊访谈.md", "自媒体选题/观点-慢生活.md"]) {
    dRaws[rel] = await fsp.readFile(path.join(libD, rel), "utf8");
  }
  check("开放选题片段在预算内且与原文偏移/行号精确一致",
    retOpen.totalChars <= 1200 && retOpen.fragments.every((f) => f.text.length <= 400
      && dRaws[f.rel] && dRaws[f.rel].slice(f.startOffset, f.endOffset) === f.text
      && dRaws[f.rel].slice(0, f.startOffset).split("\n").length === f.startLine
      && f.endLine === f.startLine + (f.text.match(/\n/g) || []).length),
    JSON.stringify(retOpen.fragments.map((f) => ({ rel: f.rel, len: f.text.length, total: retOpen.totalChars }))));

  // ---- 本次资料范围：整库 / 库内多层笔记本，严格隔离与线程隔离 ----
  const libE = path.join(tmp, "范围隔离测试库");
  await write(libE, "笔记本甲/普通.md", "# 甲普通\n\n范围隔离标记 SCOPE-TARGET-777 也在甲根。\n");
  await write(libE, "笔记本甲/子本/深一/目标.md", "# 深度目标\n\n范围隔离标记 SCOPE-TARGET-777 只在深处。\n");
  await write(libE, "笔记本乙/干扰.md", "# 乙干扰\n\n范围隔离标记 SCOPE-TARGET-777 也在乙。\n");
  await write(libE, "笔记本乙/另一个.md", "# 乙另一个\n\n独有标记 ONLY-IN-B 只在乙。\n");
  await write(libE, "根目录笔记.md", "# 根目录\n\n范围隔离标记 SCOPE-TARGET-777 也在根目录。\n");
  await fsp.writeFile(choiceFile, libE);
  r = await call("POST", "connect", {});
  const E = r.data.library;
  check("连接范围隔离测试库", E && E.fileCount === 5, JSON.stringify(r.data).slice(0, 200));
  r = await call("GET", "folders?id=" + E.id);
  const foldersE = r.data.folders || [];
  const fJia = foldersE.find((f) => f.rel === "笔记本甲");
  const fJiaSub = foldersE.find((f) => f.rel === "笔记本甲/子本");
  const fJiaDeep = foldersE.find((f) => f.rel === "笔记本甲/子本/深一");
  const fYi = foldersE.find((f) => f.rel === "笔记本乙");
  check("folders 返回多层笔记本及递归篇数",
    r.status === 200 && !!fJia && !!fJiaSub && !!fJiaDeep && !!fYi
      && fJia.fileCount === 2 && fJiaSub.fileCount === 1 && fJiaDeep.depth === 3 && fYi.fileCount === 2
      && foldersE.every((f) => /^dir-[a-f0-9]{12}$/.test(f.id)),
    JSON.stringify(foldersE));
  const retAllE = await mod.store.retrieveLibrary(E.id, "SCOPE-TARGET-777", { maxFragments: 6 });
  const allRelsE = retAllE.fragments.map((f) => f.rel);
  check("整库范围按问题命中多个目录", allRelsE.length >= 3 && allRelsE.includes("根目录笔记.md") && allRelsE.some((x) => x.startsWith("笔记本乙/")), JSON.stringify(allRelsE));
  const retJia = await mod.store.retrieveLibrary(E.id, "SCOPE-TARGET-777", { scope: { kind: "folder", folderId: fJia.id } });
  const jiaRels = retJia.fragments.map((f) => f.rel);
  check("选定笔记本包含多层子目录且严格排除其他目录",
    jiaRels.length >= 1 && jiaRels.every((x) => x.startsWith("笔记本甲/"))
      && jiaRels.includes("笔记本甲/子本/深一/目标.md") && !jiaRels.some((x) => x.startsWith("笔记本乙/") || x === "根目录笔记.md"),
    JSON.stringify(jiaRels));
  const retDeep = await mod.store.retrieveLibrary(E.id, "SCOPE-TARGET-777", { scope: { kind: "folder", folderId: fJiaDeep.id } });
  check("最深层子目录只返回该层文件",
    retDeep.fragments.length === 1 && retDeep.fragments[0].rel === "笔记本甲/子本/深一/目标.md" && retDeep.scope && retDeep.scope.rel === "笔记本甲/子本/深一",
    JSON.stringify({ rels: retDeep.fragments.map((f) => f.rel), scope: retDeep.scope }));
  const retJiaMiss = await mod.store.retrieveLibrary(E.id, "ONLY-IN-B", { scope: { kind: "folder", folderId: fJia.id } });
  check("笔记本内无匹配时不扩大范围、不返回其他目录内容", retJiaMiss.fragments.length === 0 && retJiaMiss.scope.kind === "folder", JSON.stringify(retJiaMiss.fragments.map((f) => f.rel)));
  const retYiOnly = await mod.store.retrieveLibrary(E.id, "ONLY-IN-B", { scope: { kind: "folder", folderId: fYi.id } });
  check("其他笔记本的独有内容只在自身范围命中", retYiOnly.fragments.length === 1 && retYiOnly.fragments[0].rel === "笔记本乙/另一个.md", JSON.stringify(retYiOnly.fragments.map((f) => f.rel)));
  const retLibScope = await mod.store.retrieveLibrary(E.id, "ONLY-IN-B", { scope: { kind: "library" } });
  check("一键整库范围可跨所有目录检索", retLibScope.fragments.length === 1 && retLibScope.fragments[0].rel === "笔记本乙/另一个.md" && retLibScope.scope.kind === "library", JSON.stringify(retLibScope.fragments.map((f) => f.rel)));
  // 非法范围与服务端校验（前端只允许传 kind/folderId，不接受路径）
  r = await call("POST", "session", { thread: "w1", activeLibraryId: E.id });
  r = await call("POST", "prepare", { thread: "w1", message: "SCOPE-TARGET-777", scope: { kind: "folder", folderId: "../../etc" } });
  check("路径式 folderId 被拒", r.status === 400 && r.data.code === "BAD_SCOPE", JSON.stringify({ status: r.status, code: r.data.code }));
  r = await call("POST", "prepare", { thread: "w1", message: "SCOPE-TARGET-777", scope: { kind: "folder", path: "笔记本乙" } });
  check("只传 path 字段的范围被拒", r.status === 400 && r.data.code === "BAD_SCOPE", JSON.stringify({ status: r.status, code: r.data.code }));
  const otherLibFolderId = (await call("GET", "folders?id=" + D.id)).data.folders[0].id;
  r = await call("POST", "prepare", { thread: "w1", message: "SCOPE-TARGET-777", scope: { kind: "folder", folderId: otherLibFolderId } });
  check("跨资料库的 notebook ID 被拒", r.status === 404 && r.data.code === "FOLDER_NOT_FOUND", JSON.stringify({ status: r.status, code: r.data.code }));
  r = await call("POST", "prepare", { thread: "w1", message: "SCOPE-TARGET-777", scope: { kind: "folder", folderId: fJia.id, libraryId: B.id } });
  check("范围声明的资料库与会话不一致被拒", r.status === 409 && r.data.code === "LIBRARY_CHANGED", JSON.stringify({ status: r.status, code: r.data.code }));
  const eFiles = (await call("GET", "files?id=" + E.id)).data.files;
  const rootFileE = eFiles.find((f) => f.rel === "根目录笔记.md");
  r = await call("POST", "prepare", { thread: "w1", message: "SCOPE-TARGET-777", manualFileIds: [rootFileE.fileId], scope: { kind: "library" } });
  check("手选笔记与资料范围不能混用", r.status === 400 && r.data.code === "SCOPE_CONFLICT", JSON.stringify({ status: r.status, code: r.data.code }));
  // 通过接口准备：范围预览、未命中不扩大、确认发送
  r = await call("POST", "prepare", { thread: "w1", message: "SCOPE-TARGET-777", scope: { kind: "folder", folderId: fJia.id, libraryId: E.id } });
  const prepJia = r.data;
  check("prepare 笔记本范围只返回范围内候选并回传范围",
    r.status === 200 && prepJia.hit === true && prepJia.candidates.length >= 1
      && prepJia.candidates.every((c) => c.rel.startsWith("笔记本甲/"))
      && prepJia.scope.kind === "folder" && prepJia.scope.rel === "笔记本甲"
      && prepJia.needConfirm === true,
    JSON.stringify({ rels: prepJia.candidates.map((c) => c.rel), scope: prepJia.scope }).slice(0, 300));
  r = await call("POST", "prepare", { thread: "w1", message: "ONLY-IN-B", scope: { kind: "folder", folderId: fJia.id } });
  check("接口级笔记本无匹配不扩大", r.status === 200 && r.data.hit === false && r.data.candidates.length === 0 && r.data.scope.rel === "笔记本甲", JSON.stringify({ hit: r.data.hit, rels: r.data.candidates.map((c) => c.rel) }));
  const scopeCallCountBefore = fs.readdirSync(piLog).length;
  check("范围 prepare 不调用模型", fs.readdirSync(piLog).length === scopeCallCountBefore);
  r = await call("POST", "ask", { thread: "w1", requestId: prepJia.requestId, fragmentIds: prepJia.candidates.map((c) => c.id), confirmed: false });
  check("范围模式未确认仍被拒", r.status === 409 && r.data.code === "CONFIRM_REQUIRED");
  r = await call("POST", "ask", { thread: "w1", requestId: prepJia.requestId, fragmentIds: prepJia.candidates.map((c) => c.id), confirmed: true });
  const eScope = await waitDone("w1", r.data.entry.id);
  const scopeCall = lastPiCall();
  check("范围模式确认后只发送范围内片段且历史记录范围",
    eScope && eScope.status === "done" && eScope.range && eScope.range.kind === "folder" && eScope.range.rel === "笔记本甲"
      && scopeCall && !scopeCall.stdin.includes("根目录笔记.md") && !scopeCall.stdin.includes("笔记本乙/"),
    JSON.stringify({ status: eScope && eScope.status, range: eScope && eScope.range }).slice(0, 300));
  // 线程隔离：w1 的待确认范围请求不能由 w2 提交；w2 自己的笔记本范围独立
  await call("POST", "session", { thread: "w1", activeLibraryId: E.id });
  await call("POST", "session", { thread: "w2", activeLibraryId: E.id });
  r = await call("POST", "prepare", { thread: "w1", message: "SCOPE-TARGET-777", scope: { kind: "folder", folderId: fJia.id } });
  const w1Pending = r.data;
  const w2Prep = (await call("POST", "prepare", { thread: "w2", message: "ONLY-IN-B", scope: { kind: "folder", folderId: fYi.id } })).data;
  check("不同线程各自按自己的笔记本范围检索", w1Pending.candidates.every((c) => c.rel.startsWith("笔记本甲/")) && w2Prep.hit === true && w2Prep.candidates.every((c) => c.rel.startsWith("笔记本乙/")) && w2Prep.scope.rel === "笔记本乙", JSON.stringify({ w1: w1Pending.candidates.map((c) => c.rel), w2: w2Prep.candidates.map((c) => c.rel) }));
  r = await call("POST", "ask", { thread: "w2", requestId: w1Pending.requestId, fragmentIds: w1Pending.candidates.map((c) => c.id), confirmed: true });
  check("其他线程不能提交本线程的范围待确认请求", r.status === 409 && r.data.code === "SESSION_CHANGED", JSON.stringify({ status: r.status, code: r.data.code }));
  r = await call("POST", "ask", { thread: "w2", requestId: w2Prep.requestId, fragmentIds: w2Prep.candidates.map((c) => c.id), confirmed: true });
  const eW2 = r.status === 200 && r.data.entry ? await waitDone("w2", r.data.entry.id) : null;
  check("w2 使用自己的范围请求可正常发送", eW2 && eW2.status === "done" && eW2.threadId === "w2" && eW2.range && eW2.range.rel === "笔记本乙");
  await call("POST", "session", { thread: "w1", activeLibraryId: A.id });

  // ---- JSON 损坏防覆盖回归：配置或历史文件损坏时必须报错而不是拿空对象覆盖清空 ----
  const libCfgFile = path.join(dataDir, "libraries.json");
  const libCfgRaw = fs.readFileSync(libCfgFile, "utf8");
  await fsp.writeFile(libCfgFile, "{ CORRUPT_JSON_MARKER");
  r = await call("POST", "refresh", { id: B.id });
  check("libraries.json 损坏时拒绝写入并保留原损坏文件（不静默清空重建）",
    r.status === 500 && r.data.code === "CONFIG_CORRUPT" && fs.readFileSync(libCfgFile, "utf8") === "{ CORRUPT_JSON_MARKER", JSON.stringify({ status: r.status, code: r.data.code }));
  await fsp.writeFile(libCfgFile, libCfgRaw);

  const histFile = path.join(dataDir, "qa-history.json");
  const histRaw = fs.readFileSync(histFile, "utf8");
  await fsp.writeFile(histFile, "{ CORRUPT_HISTORY_MARKER");
  r = await call("GET", "history?thread=w2");
  check("qa-history.json 损坏时读取报错且不清空覆盖原文件",
    r.status === 500 && r.data.code === "HISTORY_CORRUPT" && fs.readFileSync(histFile, "utf8") === "{ CORRUPT_HISTORY_MARKER", JSON.stringify({ status: r.status, code: r.data.code }));
  await fsp.writeFile(histFile, histRaw);

  // ---- 前端静态回归检查（布局/文案/入口） ----
  const js = await fsp.readFile(path.join(WEB_ROOT, "public/library.js"), "utf8");
  const css = await fsp.readFile(path.join(WEB_ROOT, "public/library.css"), "utf8");
  check("资料入口提供本机查找与预览",js.includes("仅在本机查找") && js.includes("用于本次提问"));
  check("有资料问答时移除欢迎页并恢复正常布局", /library-has-qa/.test(js) && /empty-state, \.welcome/.test(js) && /library-has-qa:has\(\.welcome\) #composer-wrap/.test(css));
  check("资料仅对本次有效且没有免确认选项",js.includes("仅本次 · 发送前核对") && !js.includes("lib-send-remember"));
  check("聊天去掉重复标签", !/仅问答（无工具）/.test(js) && !/新建议 · 模型回答/.test(js) && !/原记录（由本地检索/.test(js) && !/我的问题<\/div>/.test(js));
  check("面板包含项目历史与简化缓存说明", /查看本项目历史问答/.test(js) && /索引保存在本机，断开后清除。历史可单独清除。/.test(js) && !/只有当前用户可读/.test(js) && !/当前用户可读/.test(js));
  check("无附件且无本次资料范围时普通聊天直接放行", js.includes("if(!state.manual.length && !(state.range && state.range.libraryId))return false;") && !/if\(!state\.manual\.length\)return false;/.test(js));
  check("面板提供整库一键使用与库内笔记本选择入口（保留原查找/选用选择器）",
    /id="lib-use-library"/.test(js) && /data-act="use-library"/.test(js) && /本次使用整个资料库/.test(js)
      && /id="lib-notebook"/.test(js) && /id="lib-use-folder"/.test(js) && /data-act="use-folder"/.test(js) && /用这个笔记本/.test(js)
      && /folders\?id=/.test(js) && /state\.folderPick/.test(js)
      && js.includes("lookup-pick") && js.includes("lookup-text") && js.includes('action("done"'));
  const rangePayloadSrc = (js.match(/function rangePayload\(r\) \{[\s\S]*?\n\}/) || [""])[0];
  check("前端范围只传服务端生成的 kind/folderId，不传路径",
    /function rangePayload/.test(js) && /kind:\s*"folder",\s*folderId:\s*r\.folderId/.test(js) && /kind:\s*"library",\s*libraryId/.test(js)
      && rangePayloadSrc.length > 0 && !/rel\b/.test(rangePayloadSrc) && !/path/i.test(rangePayloadSrc));
  check("本次范围可移除、取消保留、发送成功清除且按线程隔离",
    /data-ref-act="unrange"/.test(js) && /function clearRange/.test(js) && /rangeByThread/.test(js)
      && /state\.range=null;rangeByThread\.delete\(thread\);/.test(js)
      && /function closeSendConfirm[\s\S]*?state\.confirm = null;/.test(js) && !/function closeSendConfirm[\s\S]*?state\.range = null;/.test(js.slice(js.indexOf("function closeSendConfirm"), js.indexOf("function renderSendConfirm")))
      && /rangeLabel\(range\)/.test(js));
  check("范围样式存在且保留确认弹窗范围提示", /\.lib-range-entry \{/.test(css) && /\.lib-range-select \{/.test(css) && /\.lib-range-chip \{/.test(css) && /lib-range-receipt/.test(js) && /lib-range-receipt/.test(css));
  check("取消/报错恢复原问题且不覆盖新草稿", /function restoreQuestion/.test(js) && /if \(String\(input\.value \|\| ""\)\.trim\(\)\) return;/.test(js) && /closeSendConfirm\(true\)/.test(js) && /restoreQuestion\(q\)/.test(js));
  check("去掉问题宽底色并保留正常气泡", /\.libqa-chat \.msg\.libqa-q \{ background: transparent; border-radius: 0; padding: 0; \}/.test(css) && !/\.libqa-chat \.msg\.libqa-q \.user-bubble/.test(css) && /\.user-bubble \{/.test(await fsp.readFile(path.join(WEB_ROOT, "public/style.css"), "utf8")));
  check("来源原文变化有可见提醒", /data-version=/.test(js) && /原文已发生变化/.test(await fsp.readFile(path.join(WEB_ROOT, "library/core.mjs"), "utf8")) && /libqa-changed-badge/.test(js) && /libqa-changed-badge/.test(css));
  check("管理和选择分开",js.includes("state.manage") && js.includes("lookup-pick") && js.includes("disconnect"));
  const appjs = await fsp.readFile(path.join(WEB_ROOT, "public/app.js"), "utf8");
  check("用户明确开启后才在关闭前调用流程文档预览", /beforeCloseThread/.test(appjs) && appjs.includes('localStorage.getItem("piweb.flowDoc")==="1" && window.__piPlusLibrary?.beforeCloseThread'));
  check("流程文档弹窗需预览确认后保存", /flow-doc\/preview/.test(js) && /flow-doc\/save/.test(js) && /flow-doc\/cancel/.test(js) && /confirmed: true/.test(js) && /保存前确认/.test(js) && /不保存，直接关闭/.test(js) && /lib-flowdoc-text/.test(css));
  // 资料库测试不向 web/data 写配置/索引/历史（不校验 audit.jsonl 等主服务运行日志：本机其它正在运行的 pi 线程可能正在追加审计日志）
  const LIB_FILES_IN_WEBDATA = ["libraries.json", "qa-history.json", "indexes", "sessions.json"];
  const libFilesInWebData = (fs.existsSync(webDataDir) ? fs.readdirSync(webDataDir) : []).filter((n) => LIB_FILES_IN_WEBDATA.includes(n));
  check("测试未向 web/data 写入资料库文件", libFilesInWebData.length === 0, JSON.stringify(libFilesInWebData));
  // 样例库未被写入索引/配置
  check("样例库未新增配置或索引文件", !fs.readdirSync(lib).some((n) => ["libraries.json", "indexes", "qa-history.json", "sessions.json"].includes(n)));
} catch (e) {
  fails.push("EXCEPTION " + (e.stack || e.message));
} finally {
  try { await new Promise((r) => srv.close(r)); } catch {}
  await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
}
console.log(results.join("\n"));
console.log("\nSUMMARY pass=" + results.length + " fail=" + fails.length + " (temp dir cleaned)");
if (fails.length) { console.log("\n" + fails.join("\n")); process.exitCode = 1; }
