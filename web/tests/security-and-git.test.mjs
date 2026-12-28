import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn, execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isSafeCommand, hardenSafeCommand, lexShellWords } from "../extensions/command-safety.mjs";
import { parseUnifiedDiff, buildHunkPatch } from "../git-diff.mjs";

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
function git(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: gitEnv });
}
function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q");
  git(dir, "config", "user.name", "Test User");
  git(dir, "config", "user.email", "test@example.com");
}

test("只读白名单拦截拼接、重定向、命令替换与可写参数", () => {
  const safe = [
    "cat package.json", "grep 'a;b' a.txt", "git status --short", "git diff --stat",
    "find . -name '*.js' -type f", "sort --reverse names.txt", "rg foo src",
  ];
  const unsafe = [
    "find . -delete", "find . -exec rm {} +", "awk 'BEGIN{system(\"id\")}'", "sed -n 'w /tmp/x' a",
    "curl -o /tmp/x https://example.com", "env rm -rf /tmp/x", "env A=1 sh -c id",
    "echo ok; touch /tmp/x", "cat a | sh", "echo $(id)", "echo `id`", "cat a > b",
    "sort -o out a", "sort --compress-program=sh a", "git branch new-branch", "git remote add x url",
    "git diff --ext-diff", "git diff --output=/tmp/x", "bat --pager 'sh -c id' a", "ls > /tmp/x",
    "git -C /tmp status", "echo 'unclosed",
  ];
  for (const c of safe) assert.equal(isSafeCommand(c), true, "应放行: " + c);
  for (const c of unsafe) assert.equal(isSafeCommand(c), false, "应拦截: " + c);
  assert.deepEqual(lexShellWords("echo 'a;b'"), ["echo", "a;b"]);
});

test("hardenSafeCommand 在 -- 前插入防御参数且阻止仓库 external diff 执行", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cmd-harden-"));
  initRepo(dir);
  fs.writeFileSync(path.join(dir, "a.txt"), "one\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "init");
  fs.writeFileSync(path.join(dir, "a.txt"), "two\n");
  const marker = path.join(dir, "external-ran");
  const script = path.join(dir, "ext.sh");
  fs.writeFileSync(script, `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 });
  git(dir, "config", "diff.external", script);

  spawnSync("git", ["-C", dir, "diff", "--", "a.txt"], { encoding: "utf8", env: gitEnv });
  assert.equal(fs.existsSync(marker), true, "前置验证：仓库确实配置了会执行的外部 diff");

  fs.rmSync(marker, { force: true });
  const hardened = hardenSafeCommand("git diff -- a.txt");
  assert.equal(hardened, "git diff --no-ext-diff --no-textconv -- a.txt");
  const r = spawnSync("sh", ["-c", hardened], { cwd: dir, encoding: "utf8", env: gitEnv });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.existsSync(marker), false, "加固后不得执行 diff.external");
});

test("单 hunk patch 支持非 ASCII 文件名、多 hunk 隔离与已暂存 rename", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-hunk-test-"));
  initRepo(dir);
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
  fs.writeFileSync(path.join(dir, "中文 文件.txt"), lines);
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "init");

  const edited = lines.replace("line 2\n", "line 2 changed\n").replace("line 28\n", "line 28 changed\n");
  fs.writeFileSync(path.join(dir, "中文 文件.txt"), edited);
  const diff = git(dir, "-c", "core.quotepath=false", "diff", "--no-color", "--no-ext-diff", "-U3");
  const files = parseUnifiedDiff(diff);
  assert.equal(files.length, 1);
  assert.equal(files[0].path, "中文 文件.txt");
  assert.equal(files[0].hunks.length, 2);

  const patch0 = buildHunkPatch(files[0], files[0].hunks[0]);
  let r = spawnSync("git", ["-C", dir, "apply", "--cached", "--whitespace=nowarn", "-"], { input: patch0, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(git(dir, "diff", "--cached"), /line 2 changed/);
  assert.doesNotMatch(git(dir, "diff", "--cached"), /line 28 changed/);
  assert.match(git(dir, "diff"), /line 28 changed/);

  // 已暂存 rename 的反向取消暂存：不能携带 rename from/to 头，否则 git apply 报旧路径不在 index
  git(dir, "reset", "-q", "HEAD", ".");
  fs.writeFileSync(path.join(dir, "中文 文件.txt"), lines);
  git(dir, "mv", "中文 文件.txt", "新名字.txt");
  fs.writeFileSync(path.join(dir, "新名字.txt"), edited);
  git(dir, "add", "新名字.txt");
  const stagedDiff = git(dir, "-c", "core.quotepath=false", "diff", "--cached", "--no-color", "--no-ext-diff", "-U3");
  const sf = parseUnifiedDiff(stagedDiff)[0];
  assert.equal(sf.isRenamed, true);
  const unstagePatch = buildHunkPatch(sf, sf.hunks[0]);
  r = spawnSync("git", ["-C", dir, "apply", "--cached", "--reverse", "--whitespace=nowarn", "-"], { input: unstagePatch, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
});

// ---------- 服务端 HTTP 集成测试（隔离 HOME/数据目录 + 假 pi RPC） ----------
async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

let tmp, repo, outside, port, serverProc;
let baseUrl;

async function api(method, route, body) {
  const headers = { "x-pi-web-request": "1" };
  const opts = { method, headers };
  if (method === "POST") {
    headers["content-type"] = "application/json";
    opts.body = JSON.stringify(body || {});
  }
  const res = await fetch(baseUrl + route, opts);
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-inttest-"));
  const home = path.join(tmp, "home");
  repo = path.join(home, "registered-project");
  outside = path.join(tmp, "outside-secret-dir");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  initRepo(repo);
  fs.writeFileSync(path.join(repo, "a.txt"), "hello\nworld\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");

  // 假 pi：仅实现 RPC 状态/prompt/bash，永不真正执行 shell
  const fakePi = path.join(tmp, "fake-pi.mjs");
  fs.writeFileSync(fakePi, [
    "#!/usr/bin/env node",
    "import readline from 'node:readline';",
    "const rl = readline.createInterface({ input: process.stdin });",
    "const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');",
    "rl.on('line', (line) => {",
    "  const m = JSON.parse(line);",
    "  if (m.type === 'get_state') return send({ type: 'response', id: m.id, success: true, data: { isStreaming: false, sessionFile: null, messageCount: 0 } });",
    "  if (m.type === 'prompt') { send({ type: 'agent_start' }); return send({ type: 'response', id: m.id, success: true, data: { disposition: 'started' } }); }",
    "  if (m.type === 'bash') return send({ type: 'response', id: m.id, success: true, data: { output: 'FAKE_RAN:' + m.command, exitCode: 0 } });",
    "  if (m.type === 'get_commands') return send({ type: 'response', id: m.id, success: true, data: { commands: [] } });",
    "  return send({ type: 'response', id: m.id, success: true, data: {} });",
    "});",
  ].join("\n"), { mode: 0o755 });

  port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  serverProc = spawn(process.execPath, [path.join(WEB_ROOT, "server.mjs")], {
    cwd: WEB_ROOT,
    env: {
      ...process.env,
      HOME: home,
      PORT: String(port),
      HOST: "127.0.0.1",
      PI_CWD: repo,
      PI_BIN: fakePi,
      PI_WEB_MAX_WORKERS: "1",
      PI_WEB_DATA_DIR: path.join(tmp, "data"),
      PI_CODING_AGENT_DIR: path.join(home, ".pi", "agent"),
      PI_LIBRARY_DATA_DIR: path.join(tmp, "library-data"),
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

test("只读审批模式统一约束 Git/Worktree/扩展写操作，并支持项目级覆盖", async () => {
  let r = await api("GET", "/api/overview");
  assert.equal(r.status, 200);
  const projectId = r.data.project.id;

  // 询问模式下用户显式点击暂存允许
  r = await api("POST", "/api/git/file", { projectId, path: "a.txt", action: "stage" });
  assert.equal(r.status, 200);

  // 全局只读：所有面板写操作被拒
  r = await api("POST", "/api/settings", { approvalMode: "readonly" });
  assert.equal(r.status, 200);
  for (const [route, body] of [
    ["/api/git/file", { projectId, path: "a.txt", action: "unstage" }],
    ["/api/git/hunk", { projectId, path: "a.txt", action: "discard", hunkIndex: 0 }],
    ["/api/git/commit", { projectId, message: "x", all: true }],
    ["/api/git/push", { projectId }],
    ["/api/git/init", { projectId }],
    ["/api/meta/install", { projectId, source: "npm:some-pkg" }],
    ["/api/meta/remove", { projectId, source: "npm:some-pkg" }],
    ["/api/threads", { projectId, mode: "worktree" }],
  ]) {
    const res = await api("POST", route, body);
    assert.equal(res.status, 403, `${route} 在只读模式下应返回 403，实际 ${res.status} ${JSON.stringify(res.data)}`);
  }

  // 项目级 ask 覆盖全局 readonly 后恢复允许
  r = await api("POST", "/api/settings", { projectId, approvalMode: "ask" });
  assert.equal(r.status, 200);
  r = await api("POST", "/api/git/file", { projectId, path: "a.txt", action: "unstage" });
  assert.equal(r.status, 200);
  await api("POST", "/api/settings", { projectId, clearProject: true });

  // 非法 projectId 不再静默回退到第一个项目（切回 ask 以便走到项目解析）
  await api("POST", "/api/settings", { approvalMode: "ask" });
  r = await api("POST", "/api/git/file", { projectId: "p-does-not-exist", path: "a.txt", action: "stage" });
  assert.equal(r.status, 404);
});

test("文件接口拒绝符号链接越界；历史会话打开拒绝未注册 cwd 与软链接会话", async () => {
  const projectId = (await api("GET", "/api/overview")).data.project.id;
  fs.writeFileSync(path.join(outside, "secret.txt"), "TOP_SECRET");
  fs.symlinkSync(path.join(outside, "secret.txt"), path.join(repo, "leak-link.txt"));
  let r = await api("GET", `/api/file?projectId=${encodeURIComponent(projectId)}&path=leak-link.txt`);
  assert.equal(r.status, 400, "指向目录外的软链接必须被拒");
  r = await api("GET", `/api/file?projectId=${encodeURIComponent(projectId)}&path=a.txt`);
  assert.equal(r.status, 200);

  const sessionDir = path.join(path.join(tmp, "home", ".pi", "agent"), "sessions", "--" + repo.replace(/^\//, "").replace(/[\\/:]/g, "-") + "--");
  fs.mkdirSync(sessionDir, { recursive: true });
  const sessFile = path.join(sessionDir, "bad-cwd.jsonl");
  fs.writeFileSync(sessFile, JSON.stringify({ type: "session", id: "s1", cwd: outside, timestamp: new Date().toISOString() }) + "\n");
  r = await api("POST", "/api/threads/open", { projectId, sessionPath: sessFile });
  assert.equal(r.status, 400, "未注册目录的会话 cwd 应被拒");
  assert.match(r.data.error, /不在已注册项目/);

  const linkSess = path.join(sessionDir, "link-outside.jsonl");
  const externalSess = path.join(outside, "external.jsonl");
  fs.writeFileSync(externalSess, JSON.stringify({ type: "session", id: "s2", cwd: outside }) + "\n");
  fs.symlinkSync(externalSess, linkSess);
  r = await api("POST", "/api/threads/open", { projectId, sessionPath: linkSess });
  assert.equal(r.status, 400, "指向 sessions 目录外的软链接会话应被拒");
});

test("集成终端在只读模式下拦截非只读命令；MAX_WORKERS 硬上限在全部 streaming 时拒绝新建", async () => {
  const projectId = (await api("GET", "/api/overview")).data.project.id;
  await api("POST", "/api/settings", { approvalMode: "readonly" });

  let r = await api("POST", "/api/threads", { projectId, mode: "local" });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const tid = r.data.thread.id;

  r = await api("POST", "/api/thread/bash", { thread: tid, command: "rm -rf /tmp/should-never-run" });
  assert.equal(r.status, 403);
  r = await api("POST", "/api/thread/bash", { thread: tid, command: "echo safe" });
  assert.equal(r.status, 200);
  assert.match(r.data.output, /FAKE_RAN:echo safe/);

  // 让唯一 worker 进入 streaming，无法被 LRU 淘汰
  r = await api("POST", "/api/thread/prompt", { thread: tid, message: "hi" });
  assert.equal(r.status, 200);
  r = await api("POST", "/api/threads", { projectId, mode: "local" });
  assert.equal(r.status, 429, "所有 worker 都忙且达到上限时应返回 429，而非无限拉起子进程");

  await api("POST", "/api/thread/abort", { thread: tid });
  await api("POST", `/api/threads/close`, { threadId: tid });
});
