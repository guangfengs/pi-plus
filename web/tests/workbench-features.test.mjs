import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let tmp, repo, port, serverProc, baseUrl;

async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
}

async function api(method, route, body, headers = {}) {
  const h = { "x-pi-web-request": "1", ...headers };
  const opts = { method, headers: h };
  if (method === "POST") { h["content-type"] = "application/json"; opts.body = JSON.stringify(body || {}); }
  const res = await fetch(baseUrl + route, opts);
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-feat-test-"));
  repo = path.join(tmp, "proj");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(path.join(repo, "docs"), { recursive: true });
  fs.writeFileSync(path.join(repo, "README.md"), "# 项目说明\nserver 这个词只出现在正文里。\n");
  fs.writeFileSync(path.join(repo, "docs", "server-notes.md"), "文件名含 server 的文档。\n");
  fs.writeFileSync(path.join(repo, "docs", "guide.md"), "普通文档，正文不含关键词。\n");
  fs.writeFileSync(path.join(repo, "z-last.txt"), "z\n");
  // 工作台运行数据目录（故意放在项目内，含隐私日志标记，搜索应跳过）
  fs.mkdirSync(path.join(repo, "web", "data"), { recursive: true });
  fs.writeFileSync(path.join(repo, "web", "data", "private-log.json"), "SECRETDATA 不应被搜索到\n");

  const fakePi = path.join(tmp, "fake-pi.mjs");
  fs.writeFileSync(fakePi, [
    "#!/usr/bin/env node",
    "import readline from 'node:readline';",
    "const rl = readline.createInterface({ input: process.stdin });",
    "const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');",
    "rl.on('line', (line) => {",
    "  const m = JSON.parse(line);",
    "  if (m.type === 'get_state') return send({ type: 'response', id: m.id, success: true, data: { isStreaming: false, sessionFile: null, messageCount: 0 } });",
    "  return send({ type: 'response', id: m.id, success: true, data: {} });",
    "});",
  ].join("\n"), { mode: 0o755 });

  port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  serverProc = spawn(process.execPath, [path.join(WEB_ROOT, "server.mjs")], {
    cwd: WEB_ROOT,
    env: {
      ...process.env,
      HOME: tmp,
      PORT: String(port), HOST: "127.0.0.1",
      PI_CWD: repo, PI_BIN: fakePi,
      PI_WEB_DATA_DIR: path.join(repo, "web", "data"),
      PI_CODING_AGENT_DIR: path.join(tmp, "agent"),
      PI_LIBRARY_DATA_DIR: path.join(tmp, "lib-data"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  serverProc.stdout.on("data", (d) => { output += d.toString(); });
  serverProc.stderr.on("data", (d) => { output += d.toString(); });
  const start = Date.now();
  while (Date.now() - start < 15000 && !output.includes("[pi-web v2]")) {
    if (serverProc.exitCode !== null) throw new Error("测试服务提前退出：\n" + output);
    await new Promise((r) => setTimeout(r, 60));
  }
  assert.ok(output.includes("[pi-web v2]"), "服务启动超时：\n" + output);
});

after(async () => {
  if (serverProc && serverProc.exitCode === null) {
    serverProc.kill("SIGTERM");
    await Promise.race([new Promise((r) => serverProc.once("exit", r)), new Promise((r) => setTimeout(r, 4000))]);
    if (serverProc.exitCode === null) serverProc.kill("SIGKILL");
  }
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

test("文件名补全模式：只匹配路径不读正文，空查询列出顶层优先文件", async () => {
  const r = await api("GET", "/api/files/search?names=1&q=server");
  assert.equal(r.status, 200);
  const paths = r.data.results.map((x) => x.path);
  assert.ok(paths.includes("docs/server-notes.md"), "文件名命中应包含 docs/server-notes.md");
  assert.ok(!paths.includes("README.md"), "仅正文包含关键词的 README.md 不应出现在文件名模式结果里");
  assert.ok(r.data.results.every((x) => x.line === null));

  const empty = await api("GET", "/api/files/search?names=1&q=");
  assert.equal(empty.status, 200);
  const ePaths = empty.data.results.map((x) => x.path);
  assert.ok(ePaths.length >= 3, "空查询应列出可选文件，而不是空列表");
  assert.ok(ePaths[0].split("/").length <= ePaths[ePaths.length - 1].split("/").length, "浅层文件应排在前面");

  // 默认全文搜索模式行为不变
  const full = await api("GET", "/api/files/search?q=" + encodeURIComponent("server 这个词"));
  assert.ok(full.data.results.some((x) => x.path === "README.md" && x.line === 2), "默认模式仍支持正文内容搜索");
});

test("文件搜索跳过工作台自身运行数据目录（隐私日志不参与补全与全文搜索）", async () => {
  const byName = await api("GET", "/api/files/search?names=1&q=private-log");
  assert.equal(byName.status, 200);
  assert.ok(!byName.data.results.some((x) => x.path.includes("private-log")), "文件名补全不应列出 web/data 下的隐私日志");
  const byContent = await api("GET", "/api/files/search?q=SECRETDATA");
  assert.ok(!byContent.data.results.some((x) => x.path.includes("private-log")), "全文搜索也不应命中 web/data 隐私日志");
});

test("项目设置支持按字段清除覆盖，互不影响另一字段", async () => {
  const ov = await api("GET", "/api/overview");
  const pid = ov.data.project.id;

  let r = await api("POST", "/api/settings", { projectId: pid, approvalMode: "readonly", restateConfirm: true });
  assert.equal(r.status, 200);
  assert.equal(r.data.override.approvalMode, true);
  assert.equal(r.data.override.restateConfirm, true);

  r = await api("POST", "/api/settings", { projectId: pid, restateConfirm: null });
  assert.equal(r.status, 200);
  assert.equal(r.data.approvalMode, "readonly", "清除复述覆盖不应影响审批覆盖");
  assert.equal(r.data.restateConfirm, false, "复述确认应回落到全局默认 false");
  assert.equal(r.data.override.approvalMode, true);
  assert.equal(r.data.override.restateConfirm, false);

  r = await api("POST", "/api/settings", { projectId: pid, approvalMode: null });
  assert.equal(r.data.scope, "global", "两个字段都清除后项目应回到跟随全局默认");
  assert.equal(r.data.approvalMode, "ask");
});

test("服务信息与实验日志接口可用，且要求自定义请求头", async () => {
  const noHeader = await fetch(baseUrl + "/api/sysinfo");
  assert.equal(noHeader.status, 403, "缺少自定义头的请求应被拒绝");

  const si = await api("GET", "/api/sysinfo");
  assert.equal(si.status, 200);
  assert.equal(si.data.port, port);
  assert.ok(si.data.dataDir.includes(path.join(repo, "web", "data")));
  assert.ok(si.data.settingsFile.endsWith("settings.json"));

  const beforeLog = await api("GET", "/api/experiment/log?limit=10");
  assert.equal(beforeLog.status, 200);
  const beforeCount = beforeLog.data.entries.length;

  const ov = await api("GET", "/api/overview");
  await api("POST", "/api/settings", { projectId: ov.data.project.id, restateConfirm: true });
  const afterLog = await api("GET", "/api/experiment/log?limit=10");
  assert.ok(afterLog.data.entries.length > beforeCount, "设置变更应追加实验日志");
  assert.ok(afterLog.data.entries.some((e) => e.type === "settings_change" && e.scope === "project"));
});
