/**
 * Pi Plus 工作台 · 真实浏览器 UI 回归（隔离测试服务 + 可控假 pi RPC + 无头 Chrome）
 * 运行：cd web && node tests/ui-smoke.mjs（或 npm run test:ui）
 * 依赖：本机可用的 Playwright 与 Chrome/Chromium。
 *   - Playwright 路径：环境变量 PI_WEB_PLAYWRIGHT（默认 /opt/homebrew/lib/node_modules/playwright，其次本地 playwright 包）
 *   - Chrome 路径：环境变量 PI_WEB_CHROME（默认 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome）
 * 不连接真实模型、不读写正式 web/data，全部使用临时目录与随机端口。
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
function loadPlaywright() {
  const candidates = [process.env.PI_WEB_PLAYWRIGHT, "/opt/homebrew/lib/node_modules/playwright", "playwright"];
  for (const c of candidates) {
    if (!c) continue;
    try { return require(c); } catch { /* try next */ }
  }
  throw new Error("未找到 Playwright，请设置 PI_WEB_PLAYWRIGHT 或 npm i -D playwright");
}
const { chromium } = loadPlaywright();
const CHROME = process.env.PI_WEB_CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "pi-web-ui-smoke-"));
const pass = [], fail = [];
let serverProc = null, browser = null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function check(name, cond, extra = "") {
  if (cond) { pass.push(name); console.log("PASS", name); }
  else { fail.push(name); console.error("FAIL", name, extra); }
}
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
    s.on("error", reject);
  });
}

try {
  const proj = path.join(tmp, "proj");
  await fsp.mkdir(path.join(proj, "docs"), { recursive: true });
  await fsp.writeFile(path.join(proj, "README.md"), "# UI 测试\nserver 正文关键词。\n");
  await fsp.writeFile(path.join(proj, "docs", "server-notes.md"), "文件名含 server。\n");
  await fsp.writeFile(path.join(proj, "hello.txt"), "line1\nline2\nline3\n");

  const fakePi = path.join(tmp, "fake-pi-ui.mjs");
  await fsp.writeFile(fakePi, [
    "#!/usr/bin/env node",
    'import fs from "node:fs"; import path from "node:path"; import readline from "node:readline";',
    'const ctrl = process.env.UI_CTRL;',
    'if(process.argv.includes("-p")){process.stdin.resume();process.stdin.on("end",()=>{console.log("资料回复");process.exit(0)});await new Promise(()=>{});}',
    'const rl = readline.createInterface({ input: process.stdin });',
    'process.on("SIGTERM", () => process.exit(0));',
    'const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
    'rl.on("line", (line) => {',
    '  let c; try { c = JSON.parse(line); } catch { return; }',
    '  const reply = (data) => send({ type: "response", id: c.id, success: true, data });',
    '  if (c.type === "get_state") return reply({ sessionFile: null, sessionId: "s-ui", isStreaming: false, model: { provider: "fake", id: "m1", name: "FakeModel" }, thinkingLevel: "off", messageCount: 0 });',
    '  if (c.type === "get_messages") return reply({ messages: [] });',
    '  if (c.type === "get_session_stats") return reply({ cost: 0 });',
    '  if (c.type === "get_available_thinking_levels") return reply({ levels: ["off"] });',
    '  if (c.type === "get_available_models") return reply({ models: [{ provider: "fake", id: "m1", name: "FakeModel" }] });',
    '  if (c.type === "get_commands") {send({type:"extension_ui_request",method:"setStatus",statusKey:"pi-web-memory",statusText:"pi-plus-context-00000000-0000-0000-0000-000000000000:"});send({type:"extension_ui_request",method:"setStatus",statusKey:"pi-web-tools",statusText:JSON.stringify(["mcp__demo__hello","update_plan"])});return reply({ commands: [{name:"skill:sample",source:"skill",description:"示例"}] });}',
    '  if (c.type === "get_tree") return reply({ tree: [], leafId: null });',
    '  if (c.type === "prompt") {',
    '    const msg = String(c.message || "");',
    '    if(msg==="TOOL_CHECK"){',
    '      send({type:"agent_start"});send({type:"message_end",message:{role:"user",content:"修复功能",timestamp:123}});send({type:"tool_execution_start",toolName:"bash",args:{command:"python3 sample.py"},toolCallId:"a"});',
    '      setTimeout(()=>{send({type:"tool_execution_end",toolName:"bash",toolCallId:"a"});send({type:"tool_execution_start",toolName:"read",toolCallId:"b",args:{}})},900);',
    '      setTimeout(()=>{send({type:"tool_execution_end",toolName:"read",toolCallId:"b"});send({type:"agent_settled"})},1700);return reply({disposition:"started"});',
    '    }',
    '    if (msg.startsWith("APPROVE:")) {',
    '      const tag = msg.slice(8);',
    '      send({ type: "agent_start" });',
    '      send({ type: "extension_ui_request", id: "dlg-" + tag + "-" + process.pid, method: "select", title: "审批-" + tag, options: ["允许一次", "拒绝"], timeout: 60000 });',
    '      return reply({ disposition: "started" });',
    '    }',
    '    fs.appendFileSync(path.join(ctrl, "prompts.log"), c.message + "\\n"); return reply({ disposition: "started" });',
    '  }',
    '  if (c.type === "extension_ui_response") {',
    '    fs.appendFileSync(path.join(ctrl, "ui-responses.log"), JSON.stringify(c) + "\\n");',
    '    send({ type: "agent_settled" }); return;',
    '  }',
    '  if (c.type === "bash") { send({ type: "bash_execution_update", id: c.id, delta: "out:" + c.command + "\\n" }); return reply({ output: "out:" + c.command + "\\n", exitCode: 0, cancelled: false, truncated: false }); }',
    '  return reply({});',
    '});',
  ].join("\n"), { mode: 0o755 });

  const picker=path.join(tmp,"pick.sh");
  await fsp.writeFile(picker,"#!/bin/sh\necho \"$UI_CTRL/proj\"\n",{mode:0o755});
  const dataDir = path.join(tmp, "data"); await fsp.mkdir(dataDir);
  await fsp.writeFile(path.join(dataDir, "projects.json"), JSON.stringify({ projects: [{ id: "p-ui", name: "uiProj", path: proj, createdAt: new Date().toISOString() }] }));
  await fsp.writeFile(path.join(dataDir, "settings.json"), JSON.stringify({ approvalMode: "ask", restateConfirm: false }));

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  serverProc = spawn(process.execPath, [path.join(WEB_ROOT, "server.mjs")], {
    cwd: WEB_ROOT,
    env: {
      ...process.env, PORT: String(port), HOST: "127.0.0.1",
      PI_BIN: fakePi, PI_CWD: proj, PI_WEB_DATA_DIR: dataDir,
      PI_LIBRARY_DATA_DIR: path.join(tmp, "lib"), PI_CODING_AGENT_DIR: path.join(tmp, "agent"),
      UI_CTRL: tmp, PI_LIBRARY_OSASCRIPT: picker,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const H = { "x-pi-web-request": "1", "Content-Type": "application/json" };
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(base + "/api/settings", { headers: H })).ok) break; } catch {}
    await sleep(100);
  }

  browser = await chromium.launch({ headless: true, executablePath: fs.existsSync(CHROME) ? CHROME : undefined });
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(String(e.message || e)));
  await page.goto(base + "/");
  await page.waitForFunction(() => window.__PIWEB__?.state.bootstrapped && window.__PIWEB__.state.activeThreadId, { timeout: 15000 });
  const tid1 = await page.evaluate(() => window.__PIWEB__.state.activeThreadId);

  await (await import("./statistics.mjs")).statisticsTests(page,check);
  await (await import("./workspace.mjs")).workspaceTests(page,check,proj);
  await (await import("./blocks-ui.mjs")).blocksTests(page,check);
  await (await import("./documents-ui.mjs")).documentTests(page,check);
  await (await import("./memory-ui.mjs")).memoryTests(page,check);
  await (await import("./experience.mjs")).experience(page,check);
  // ---------- 设置面板 ----------
  await page.click("#btn-more");
  await page.click('#more-menu button[data-action="open-settings"]');
  await page.waitForSelector(".settings-grid .settings-sect", { timeout: 8000 });
  const sectTitles = await page.locator(".settings-sect-title").allTextContents();
  check("设置面板包含当前项目/全局默认/界面偏好/实验日志/服务与数据五个区块",
    sectTitles.some((t) => t.includes("当前项目")) && sectTitles.some((t) => t.includes("全局默认")) &&
    sectTitles.some((t) => t.includes("界面偏好")) && sectTitles.some((t) => t.includes("实验日志")) &&
    sectTitles.some((t) => t.includes("服务与数据")), JSON.stringify(sectTitles));

  // 项目级审批改为只读，再恢复跟随全局默认
  await page.click('[data-page="safety"]');
  const projSelect = page.locator(".settings-sect").filter({ hasText: "当前项目" }).locator("select").first();
  await projSelect.selectOption("readonly");
  await sleep(300);
  let projState = await (await fetch(base + "/api/settings?projectId=p-ui", { headers: H })).json();
  check("设置面板将当前项目审批设为只读（项目级覆盖生效）", projState.approvalMode === "readonly" && projState.override.approvalMode === true, JSON.stringify(projState));
  await projSelect.selectOption("");
  await sleep(300);
  projState = await (await fetch(base + "/api/settings?projectId=p-ui", { headers: H })).json();
  check("设置面板恢复「跟随全局默认」只清除审批覆盖且复述不受影响", projState.scope === "global" && projState.restateConfirm === false, JSON.stringify(projState));

  // 深色主题切换
  await page.click('[data-page="look"]');
  await page.click('[data-theme="dark"]');
  await sleep(200);
  check("设置面板切换深色主题立即生效", await page.evaluate(() => document.body.classList.contains("dark")));

  // 自动换行勾选
  const wrapCheck = page.locator(".settings-sect").filter({ hasText: "界面偏好" }).locator('input[type="checkbox"]').first();
  await wrapCheck.check();
  await sleep(200);
  check("代码自动换行开关写入 localStorage 并生效",
    await page.evaluate(() => window.__PIWEB__.state.codeWrap === true && localStorage.getItem("piweb.codeWrap") === "1"));

  // 实验日志查看
  await page.click('[data-page="system"]');
  await page.locator(".settings-sect").filter({ hasText: "实验日志" }).locator("button").click();
  await page.waitForSelector(".settings-log-pre", { timeout: 5000 });
  const logText = await page.textContent(".settings-log-pre");
  check("设置面板可查看实验日志（含 settings_change 记录）", logText.includes("settings_change"), logText.slice(0, 150));
  await page.keyboard.press("Escape");
  await sleep(200);

  // ---------- Markdown 表格 / 代码复制 / 换行 / 终端消息独立渲染（用前端状态注入模拟模型内容，不调模型） ----------
  await page.evaluate(() => {
    const s = window.__PIWEB__.state;
    s.messages = [{
      role: "assistant",
      content: [{ type: "text", text: "| 名称 | 状态 |\n| --- | --- |\n| 功能A | 完成 |\n| 功能B | 待做 |\n\n```js\nconst answer = 42;\nconsole.log(answer);\n```" }],
      timestamp: Date.now(), stopReason: "stop",
    }, {
      role: "bashExecution", command: "echo hello-term", output: "hello-term\n", exitCode: 0, excludeFromContext: true, timestamp: Date.now() + 1,
    }];
    window.__PIWEB__.renderMessages();
  });
  await sleep(200);
  const tableHtml = await page.locator("#messages table.md-table").evaluate((t) => ({ rows: t.querySelectorAll("tbody tr").length, heads: t.querySelectorAll("th").length }));
  check("Markdown 表格渲染为真正的 table（2 个表头 + 2 行数据）", tableHtml.heads === 2 && tableHtml.rows === 2, JSON.stringify(tableHtml));
  check("代码块有复制按钮且处于自动换行模式",
    (await page.locator("#messages .code-copy").count()) === 1 && (await page.locator("#messages .code-block.wrap").count()) === 1);
  check("bashExecution 终端消息独立渲染（非 AI 气泡，含 $ 命令）",
    (await page.locator("#messages .msg.bash-term").count()) === 1 &&
    (await page.locator("#messages .msg.bash-term .assistant-avatar").count()) === 0 &&
    (await page.locator("#messages .bash-term-cmd").textContent()).includes("echo hello-term"));

  await page.locator("#messages .code-copy").click();
  await sleep(250);
  check("代码块复制按钮点击后给出已复制反馈", (await page.locator("#messages .code-copy").textContent()) === "已复制");

  // ---------- 文件预览行号与复制/换行 ----------
  await page.click("#btn-panel");
  await page.locator('.entry-row').filter({ hasText: /hello\.txt/ }).first().click();
  await page.waitForSelector(".file-content .file-line", { timeout: 5000 });
  const lineInfo = await page.locator(".file-content .file-line").evaluateAll((els) => els.map((e) => e.getAttribute("data-ln")));
  check("文件预览带连续行号（1、2、3）", JSON.stringify(lineInfo) === JSON.stringify(["1", "2", "3"]), JSON.stringify(lineInfo));
  check("文件预览提供复制按钮", (await page.locator(".file-preview-tools button").filter({ hasText: "复制" }).count()) === 1);

  // ---------- @ 文件补全（文件名模式 + 空查询列出文件） ----------
  await page.fill("#input", "@");
  await sleep(500);
  const emptyAt = await page.locator("#autocomplete .ac-item").allTextContents();
  check("空 @ 直接列出文件而不是提示无匹配", emptyAt.length > 0, JSON.stringify(emptyAt.slice(0, 3)));
  await page.fill("#input", "@server");
  await sleep(500);
  const serverAt = await page.locator("#autocomplete .ac-item").allTextContents();
  check("@server 只按文件名匹配（docs/server-notes.md 命中，README.md 不出现）",
    serverAt.some((t) => t.includes("docs/server-notes.md")) && !serverAt.some((t) => t.includes("README.md")), JSON.stringify(serverAt));
  await page.fill("#input", "");
  await page.keyboard.press("Escape");

  // ---------- 终端输出按线程缓存 ----------
  await page.click("#btn-terminal");
  await page.fill("#terminal-input", "echo CACHE_ME");
  await page.click("#btn-term-run");
  await sleep(600);
  await page.fill("#input","A 会话的草稿");
  await page.click("#btn-new-thread");
  await page.waitForFunction((prev) => window.__PIWEB__.state.activeThreadId !== prev && window.__PIWEB__.state.meta, tid1, { timeout: 10000 });
  check("新会话不带入旧草稿",await page.inputValue("#input")==="");
  await page.click(`#thread-list .session-item[title^="${tid1} ·"]`);
  await page.waitForFunction((tid) => window.__PIWEB__.state.activeThreadId === tid && window.__PIWEB__.state.meta?.id === tid, tid1, { timeout: 5000 });
  check("切回恢复原会话草稿",await page.inputValue("#input")==="A 会话的草稿");
  await page.fill("#input","");
  const termText = await page.textContent("#terminal-output");
  check("切换线程再切回后终端历史输出仍保留", termText.includes("CACHE_ME"), termText.slice(0, 200));
  await page.click("#btn-term-close");

  // ---------- 窄屏右侧面板与遮罩 ----------
  await page.setViewportSize({ width: 390, height: 844 });
  await sleep(300);
  await page.click("#btn-panel");
  await sleep(300);
  const scrimVisible = await page.locator("#panel-scrim").evaluate((e) => !e.classList.contains("hidden"));
  const panelBox = await page.locator("#right-panel").boundingBox();
  check("窄屏右侧面板为限宽抽屉且显示点外关闭遮罩",
    scrimVisible && panelBox && panelBox.width <= 390, JSON.stringify({ scrimVisible, width: panelBox && panelBox.width }));
  await page.locator("#panel-scrim").click({ position: { x: 5, y: 300 } });
  await sleep(250);
  check("点击遮罩可关闭窄屏右侧面板", await page.evaluate(() => window.__PIWEB__.state.rightPanelOpen === false));

  // ---------- 跨线程待审批总览 ----------
  await page.setViewportSize({ width: 1400, height: 900 });
  await sleep(300);
  const tidA = await page.evaluate(() => window.__PIWEB__.state.activeThreadId);
  await page.fill("#input", "APPROVE:AAA");
  await page.click("#btn-send");
  await page.waitForSelector("#modal-root .modal-options", { timeout: 5000 });
  await page.keyboard.press("Escape");
  check("Esc 仅收起审批，既不批准也不拒绝", await page.evaluate(()=>window.__PIWEB__.state.dialogs.length===1 && !window.__PIWEB__.state.modalOpen));
  await sleep(200);
  await page.click("#btn-new-thread");
  await page.waitForFunction((prev) => window.__PIWEB__.state.activeThreadId !== prev && window.__PIWEB__.state.meta, tidA, { timeout: 10000 });
  const tidB = await page.evaluate(() => window.__PIWEB__.state.activeThreadId);
  await page.fill("#input", "APPROVE:BBB");
  await page.click("#btn-send");
  await page.waitForFunction(() => window.__PIWEB__.state.dialogs.length >= 2, { timeout: 5000 });
  // 点「稍后处理」只收起弹窗不作答，队列与总览保留
  await page.locator("#modal-root button:has-text('稍后处理')").click();
  await sleep(200);
  const apCount = await page.locator("#approval-list .approval-item").count();
  const apBadge = await page.textContent("#approval-count");
  const snoozedDialogs = await page.evaluate(() => window.__PIWEB__.state.dialogs.length);
  check("两个线程同时请求审批时，「稍后处理」收起弹窗但保留 2 条待审批与计数",
    apCount === 2 && apBadge === "2" && snoozedDialogs === 2, `count=${apCount} badge=${apBadge} dialogs=${snoozedDialogs}`);

  // 从总览点「去该线程处理」跳到对应线程并弹出对应审批
  const remaining = await page.evaluate(() => window.__PIWEB__.state.dialogs.map((d) => ({ threadId: d.threadId, title: d.title })));
  if (remaining.length) {
    const targetTitle = remaining[0].title;
    await page.locator("#approval-list .approval-item").first().locator("button").click();
    await page.waitForSelector("#modal-root .modal .modal-title", { timeout: 5000 });
    const modalTitle = await page.textContent("#modal-root .modal-title");
    const activeNow = await page.evaluate(() => window.__PIWEB__.state.activeThreadId);
    check("从待审批总览点击进入对应线程并打开对应审批弹窗",
      modalTitle === targetTitle && activeNow === remaining[0].threadId,
      JSON.stringify({ modalTitle, targetTitle, activeNow, expectedThread: remaining[0].threadId }));
    await page.locator("#modal-root .modal-options button:has-text('拒绝')").click();
    await sleep(300);
  }
  // 清理剩余审批（逐个从总览点开并拒绝，保持测试环境干净）
  for (let i = 0; i < 3; i++) {
    const n = await page.evaluate(() => window.__PIWEB__.state.dialogs.length);
    if (!n) break;
    const modalVisible = await page.locator("#modal-root .modal").count();
    if (!modalVisible) await page.locator("#approval-list .approval-item").first().locator("button").click();
    await sleep(200);
    await page.locator("#modal-root .modal-options button:has-text('拒绝')").click();
    await sleep(250);
  }
  const finalDialogs = await page.evaluate(() => window.__PIWEB__.state.dialogs.length);
  check("处理完后待审批队列与侧栏总览清空", finalDialogs === 0 && (await page.locator("#approval-section").evaluate((e) => e.classList.contains("hidden"))));
  void tidB;

  check("全部 UI 功能测试无浏览器未捕获 JS 异常", pageErrors.length === 0, JSON.stringify(pageErrors));
} catch (e) {
  console.error("UI SMOKE EXCEPTION:", e);
  fail.push("exception: " + (e.stack || e.message));
} finally {
  if (browser) await browser.close().catch(() => {});
  if (serverProc) {
    await new Promise((resolve) => {
      serverProc.once("exit", resolve);
      try { serverProc.kill("SIGTERM"); } catch {}
      setTimeout(() => { try { serverProc.kill("SIGKILL"); } catch {} resolve(); }, 4000).unref();
    });
  }
  await sleep(150);
  await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
}
console.log(`\nSUMMARY pass=${pass.length} fail=${fail.length}`);
if (fail.length) process.exit(1);
