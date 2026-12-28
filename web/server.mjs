#!/usr/bin/env node
/**
 * pi-web v2 — 零依赖的 pi Web 工作台后端。
 * 通过多个 `pi --mode rpc` 子进程（线程池）驱动 pi，对前端暴露 REST + SSE 接口。
 *
 * 安全说明：默认只监听 127.0.0.1，无鉴权，不要直接暴露到公网。
 */
import {createFolderPicker} from "./library/picker.mjs";
import {updateActivity,toolKind} from "./activity.mjs";
import {wordExport} from "./word-export.mjs";
import {createMemoryStore,suggestMemory} from "./memory-store.mjs";
import {memoryContext,approvalText} from "./memory-context.mjs";
import {createDeliveries} from "./deliveries.mjs";
import {taskReport} from "./task-report.mjs";
import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import {mcpNames,mcpArgs} from "./blocks.mjs";
let updatingMcp=false;
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createLibraryModule } from "./library/index.mjs";
import { runRestate } from "./restate.mjs";
import { parseUnifiedDiff, buildHunkPatch, quoteGitPath } from "./git-diff.mjs";
import { isSafeCommand, hardenSafeCommand } from "./extensions/command-safety.mjs";
import { issueRestateToken, consumeRestateToken, revokeRestateTokensForThread } from "./restate-token.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "public");
const DATA_DIR = process.env.PI_WEB_DATA_DIR ? path.resolve(process.env.PI_WEB_DATA_DIR) : path.join(__dirname, "data");
const memories=createMemoryStore(path.join(DATA_DIR,"memories"));
const deliveries=createDeliveries(path.join(DATA_DIR,"deliveries"));
const EXPORTS_DIR = path.join(DATA_DIR, "exports");
const SETTINGS_FILE = path.join(DATA_DIR, "settings.json");
const PROJECTS_FILE = path.join(DATA_DIR, "projects.json");
const WORKTREES_FILE = path.join(DATA_DIR, "worktrees.json");
const AUDIT_FILE = path.join(DATA_DIR, "audit.jsonl");
const KIT_EXT = path.join(__dirname, "extensions", "pi-web-kit.ts");
const WORKTREES_ROOT = path.join(os.homedir(), ".pi", "agent", "web-worktrees");

const DEFAULT_PROJECT_PATH = path.resolve(process.env.PI_CWD || path.resolve(__dirname, ".."));
const PORT = Number(process.env.PORT || 30142);
const HOST = process.env.HOST || "127.0.0.1";
const PI_BIN = process.env.PI_BIN || "pi";
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR
  ? path.resolve(process.env.PI_CODING_AGENT_DIR)
  : path.join(os.homedir(), ".pi", "agent");
const SESSIONS_ROOT = path.join(AGENT_DIR, "sessions");

const parsedMaxWorkers = Number(process.env.PI_WEB_MAX_WORKERS || 8);
const MAX_WORKERS = Number.isFinite(parsedMaxWorkers) && parsedMaxWorkers > 0 ? Math.floor(parsedMaxWorkers) : 8;
const MAX_BODY = 12 * 1024 * 1024;
const MAX_FILE_READ = 512 * 1024;
const MAX_FILE_IMAGE = 2 * 1024 * 1024;
const IGNORED_DIRS = new Set([".git", "node_modules", ".next", "dist", "build", "__pycache__", ".venv", "venv", "target", ".turbo", "coverage"]);
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".ico"]);
// 工作台自身运行数据目录（设置/审计/导出/实验日志）不参与 @ 补全与全文搜索，避免误引用隐私日志
const DATA_DIR_REAL = (() => { try { return fs.realpathSync(DATA_DIR); } catch { return path.resolve(DATA_DIR); } })();
function isInsideWorkbenchDataDir(p) {
  return p === DATA_DIR_REAL || p.startsWith(DATA_DIR_REAL + path.sep);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    if (code) this.code = code;
  }
}

// ---------- 通用工具 ----------
function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, {
        cwd: opts.cwd || undefined,
        env: opts.env || process.env,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (e) {
      resolve({ ok: false, code: -1, stdout: "", stderr: e.message });
      return;
    }
    let stdout = "";
    let stderr = "";
    let finished = false;
    const MAX_OUTPUT = opts.maxOutput || 32 * 1024 * 1024;
    const timeout = opts.timeout || 30000;
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
    }, timeout);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => { if (stdout.length < MAX_OUTPUT) stdout = (stdout + d).slice(0, MAX_OUTPUT); });
    child.stderr.on("data", (d) => { if (stderr.length < MAX_OUTPUT) stderr = (stderr + d).slice(0, MAX_OUTPUT); });
    child.stdin.on("error", () => { /* 子进程提前退出关闭 stdin 时不让流错误抛出 */ });
    child.on("error", (e) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({ ok: false, code: -1, stdout, stderr: (stderr + "\n" + e.message).trim() });
    });
    child.on("close", (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      const allow = opts.allowExitCodes || [0];
      resolve({ ok: allow.includes(code), code, stdout, stderr });
    });
    if (opts.input != null) child.stdin.end(opts.input);
    else child.stdin.end();
  });
}

function git(cwd, args, opts = {}) {
  return run("git", ["-C", cwd, ...args], opts);
}

async function writeJsonAtomic(file, obj) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp-" + process.pid + "-" + Date.now() + "-" + Math.random().toString(36).slice(2);
  await fsp.writeFile(tmp, JSON.stringify(obj, null, 2), "utf8");
  await fsp.rename(tmp, file);
}

async function readJsonFile(file, fallback) {
  try {
    const raw = await fsp.readFile(file, "utf8");
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function assertInside(root, abs, msg = "路径超出允许范围") {
  const rel = path.relative(root, abs);
  if (rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel))) return;
  throw new HttpError(400, msg);
}

function effectiveApprovalMode(s, projectId) {
  return effectiveSettingsForProject(s, projectId).approvalMode;
}

async function loadEffectiveApprovalMode(projectId) {
  const s = await loadSettings();
  return effectiveApprovalMode(s, projectId);
}

function normalizeRel(p) {
  return String(p || "").replace(/\\/g, "/").replace(/^\/+/, "");
}

// ---------- 设置 / 项目 / Worktree 注册表 ----------
const DEFAULT_SETTINGS = { approvalMode: "ask", restateConfirm: false, projectSettings: {} };

async function loadSettings() {
  const s = await readJsonFile(SETTINGS_FILE, null);
  const mode = s && ["readonly", "ask", "auto"].includes(s.approvalMode) ? s.approvalMode : DEFAULT_SETTINGS.approvalMode;
  const ps = s && s.projectSettings && typeof s.projectSettings === "object" && !Array.isArray(s.projectSettings) ? s.projectSettings : {};
  return { ...DEFAULT_SETTINGS, ...(s || {}), approvalMode: mode, restateConfirm: !!(s && s.restateConfirm), projectSettings: ps };
}

/** 计算某项目实际生效的审批/复述设置：项目覆盖优先，未设置的字段跟随全局默认。 */
function effectiveSettingsForProject(s, projectId) {
  const proj = projectId && s.projectSettings ? s.projectSettings[projectId] : null;
  const projApproval = proj && ["readonly", "ask", "auto"].includes(proj.approvalMode) ? proj.approvalMode : null;
  const projRestate = proj && typeof proj.restateConfirm === "boolean" ? proj.restateConfirm : null;
  const hasOverride = !!(projApproval || projRestate !== null);
  return {
    approvalMode: projApproval || s.approvalMode,
    restateConfirm: projRestate !== null ? projRestate : s.restateConfirm,
    scope: hasOverride ? "project" : "global",
    override: { approvalMode: !!projApproval, restateConfirm: projRestate !== null },
  };
}

let settingsLock = Promise.resolve();

async function saveSettings(patch, projectId = null) {
  const run = settingsLock.then(async () => {
    const cur = await loadSettings();
    let next;
    let scope = "global";
    if (projectId) {
      const projects = await loadProjects();
      if (!projects.some((p) => p.id === projectId)) throw new HttpError(400, "项目不存在：" + projectId);
      const prevProj = cur.projectSettings[projectId] && typeof cur.projectSettings[projectId] === "object" ? cur.projectSettings[projectId] : {};
      const entry = { ...prevProj };
      if (patch.clearProject === true) {
        delete cur.projectSettings[projectId];
      } else {
        if ("approvalMode" in patch) {
          if (patch.approvalMode === null) delete entry.approvalMode;
          else {
            if (!["readonly", "ask", "auto"].includes(patch.approvalMode)) throw new HttpError(400, "非法的审批模式");
            entry.approvalMode = patch.approvalMode;
          }
        }
        if ("restateConfirm" in patch) {
          if (patch.restateConfirm === null) delete entry.restateConfirm;
          else entry.restateConfirm = !!patch.restateConfirm;
        }
        if (Object.keys(entry).length === 0) delete cur.projectSettings[projectId];
        else cur.projectSettings = { ...cur.projectSettings, [projectId]: entry };
      }
      next = cur;
      scope = "project";
    } else {
      next = { ...cur, ...patch, projectSettings: cur.projectSettings };
      if (!["readonly", "ask", "auto"].includes(next.approvalMode)) throw new HttpError(400, "非法的审批模式");
      next.restateConfirm = !!next.restateConfirm;
    }
    await writeJsonAtomic(SETTINGS_FILE, next);
    const eff = effectiveSettingsForProject(next, projectId);
    broadcast({ type: "settings", scope, projectId: projectId || null, approvalMode: eff.approvalMode, restateConfirm: eff.restateConfirm });
    return { raw: next, eff, scope };
  });
  settingsLock = run.then(() => {}, () => {});
  return run;
}

// ---------- 实验事件日志（落盘 JSONL，与 audit.jsonl 分离，供 A/B 实验回看裁定与指标核对） ----------
const EXPERIMENT_LOG_FILE = path.join(DATA_DIR, "experiment-log.jsonl");
let expLogChain = Promise.resolve();
function logExperiment(entry) {
  const line = JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n";
  expLogChain = expLogChain.then(async () => {
    await fsp.mkdir(path.dirname(EXPERIMENT_LOG_FILE), { recursive: true });
    await fsp.appendFile(EXPERIMENT_LOG_FILE, line, "utf8");
  }).catch(() => {});
  return expLogChain;
}

function projectIdFor(p) {
  return "p-" + crypto.createHash("sha1").update(path.resolve(p)).digest("hex").slice(0, 8);
}

async function loadProjects() {
  let data = await readJsonFile(PROJECTS_FILE, null);
  if (!data || !Array.isArray(data.projects)) {
    const def = { id: projectIdFor(DEFAULT_PROJECT_PATH), name: path.basename(DEFAULT_PROJECT_PATH) || DEFAULT_PROJECT_PATH, path: DEFAULT_PROJECT_PATH, createdAt: new Date().toISOString() };
    data = { projects: [def] };
    await writeJsonAtomic(PROJECTS_FILE, data);
  }
  return data.projects;
}

async function saveProjects(projects) {
  await writeJsonAtomic(PROJECTS_FILE, { projects });
}

async function loadWorktrees() {
  const d = await readJsonFile(WORKTREES_FILE, null);
  return d && Array.isArray(d.worktrees) ? d.worktrees : [];
}

async function saveWorktrees(worktrees) {
  await writeJsonAtomic(WORKTREES_FILE, { worktrees });
}

// ---------- SSE 广播 ----------
const sseClients = new Set();

function broadcast(obj) {
  if (sseClients.size === 0) return;
  const payload = "data: " + JSON.stringify(obj) + "\n\n";
  for (const res of sseClients) {
    try { res.write(payload); } catch { /* client gone */ }
  }
}

// ---------- 会话文件读取 ----------
function encodeSessionDir(cwd) {
  return "--" + cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-") + "--";
}

function extractText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b) => {
    if (!b) return "";
    if (b.type === "text") return b.text || "";
    if (b.type === "image") return "[图片]";
    return "";
  }).join("");
}

const sessionInfoCache = new Map();
const MAX_SESSION_SCAN_BYTES = 8 * 1024 * 1024;

async function readSessionInfo(fullPath) {
  const st = await fsp.stat(fullPath);
  const cached = sessionInfoCache.get(fullPath);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.info;
  let text = "";
  const fh = await fsp.open(fullPath, "r");
  try {
    const len = Math.min(st.size, MAX_SESSION_SCAN_BYTES);
    const buf = Buffer.alloc(len);
    const { bytesRead } = await fh.read(buf, 0, len, 0);
    text = buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    await fh.close();
  }
  const lines = text.split("\n");
  let header = null, preview = "", sessionName = "", count = 0, updated = null, scanned = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    if (++scanned > 4000) break;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (!header && e.type === "session") { header = e; continue; }
    if (e.type === "session_info" && e.name) sessionName = e.name;
    if (e.type === "message" && e.message) {
      const role = e.message.role;
      if (role === "user") {
        count++;
        if (!preview) preview = extractText(e.message.content).replace(/\s+/g, " ").trim().slice(0, 90);
      } else if (role === "assistant") count++;
      if (e.timestamp) updated = e.timestamp;
    }
  }
  const info = {
    path: fullPath,
    id: header?.id || path.basename(fullPath).replace(/\.jsonl$/, ""),
    cwd: header?.cwd || null,
    title: sessionName || preview || "新会话",
    preview: sessionName ? preview : "",
    messageCount: count,
    createdAt: header?.timestamp || null,
    updatedAt: updated || header?.timestamp || st.mtime.toISOString(),
    mtime: st.mtimeMs,
  };
  if (sessionInfoCache.size >= 2000) sessionInfoCache.clear();
  sessionInfoCache.set(fullPath, { mtimeMs: st.mtimeMs, size: st.size, info });
  return info;
}

async function readSessionHeader(sessionPath) {
  const fh = await fsp.open(sessionPath, "r");
  try {
    const buf = Buffer.alloc(16384);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    const text = buf.subarray(0, bytesRead).toString("utf8");
    const line = text.split("\n")[0];
    try { return JSON.parse(line); } catch { return null; }
  } finally {
    await fh.close();
  }
}

async function listSessionsInDir(cwd) {
  const dir = path.join(SESSIONS_ROOT, encodeSessionDir(cwd));
  let names = [];
  try { names = await fsp.readdir(dir); } catch { return []; }
  const out = [];
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    const full = path.join(dir, name);
    try {
      out.push(await readSessionInfo(full));
    } catch { /* 跳过无法读取的文件 */ }
  }
  out.sort((a, b) => b.mtime - a.mtime);
  return out;
}

function isValidSessionPath(p) {
  const abs = path.resolve(p);
  const root = path.resolve(SESSIONS_ROOT) + path.sep;
  return abs.startsWith(root) && abs.endsWith(".jsonl");
}

// ---------- 线程（worker）池 ----------
let nextWorkerSeq = 1;
const workers = new Map();

function currentActivity(w){
  return w.activity||w.terminalKind||(libraryModule.qa.isLibraryActiveForThread(w.id)?"qa":null);
}
function publicWorkerMeta(w) {
  return {
    id: w.id,
    projectId: w.projectId,
    cwd: w.cwd,
    mode: w.mode,
    branch: w.branch || null,
    worktreePath: w.worktreePath || null,
    status: w.status,
    streaming: w.isStreaming,
    activity: currentActivity(w),
    planMode: w.planMode,
    sessionFile: w.meta.sessionFile || null,
    sessionId: w.meta.sessionId || null,
    title: w.meta.title || w.meta.sessionName || "新会话",
    messageCount: w.meta.messageCount ?? 0,
    model: w.meta.model || null,
    thinkingLevel: w.meta.thinkingLevel || null,
    createdAt: w.createdAt,
    lastUsedAt: w.lastUsedAt,
  };
}

function failPending(w, err) {
  for (const [id, p] of w.pending) {
    if (p.timer) clearTimeout(p.timer);
    p.reject(err);
    w.pending.delete(id);
  }
}

function onWorkerStdout(w, chunk) {
  w.stdoutBuf += chunk;
  let idx;
  while ((idx = w.stdoutBuf.indexOf("\n")) >= 0) {
    let line = w.stdoutBuf.slice(0, idx);
    w.stdoutBuf = w.stdoutBuf.slice(idx + 1);
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (!line.trim()) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    handleWorkerRecord(w, rec);
  }
}

function trackPendingUi(w, rec) {
  if (!w.pendingUi) w.pendingUi = new Map();
  if (!w.uiTimers) w.uiTimers = new Map();
  const timeoutMs = Number(rec.timeout);
  const hasTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0;
  const payload = {
    type: "extension_ui_request",
    threadId: w.id,
    id: rec.id,
    method: rec.method,
    title: rec.title || "",
    message: rec.message || "",
    options: rec.options || [],
    placeholder: rec.placeholder || "",
    prefill: rec.prefill || "",
    timeout: rec.timeout,
    expiresAt: hasTimeout ? Date.now() + timeoutMs : null,
  };
  const prevTimer = w.uiTimers.get(rec.id);
  if (prevTimer) clearTimeout(prevTimer);
  w.pendingUi.set(rec.id, payload);
  if (hasTimeout) {
    w.uiTimers.set(rec.id, setTimeout(() => { expirePendingUi(w, rec.id, "timeout"); }, timeoutMs));
  } else {
    w.uiTimers.delete(rec.id);
  }
  w.pendingDialogs = w.pendingUi.size;
  return payload;
}

function expirePendingUi(w, id, reason) {
  if (!w.pendingUi || !w.pendingUi.has(id)) return false;
  w.pendingUi.delete(id);
  const t = w.uiTimers && w.uiTimers.get(id);
  if (t) clearTimeout(t);
  if (w.uiTimers) w.uiTimers.delete(id);
  w.pendingDialogs = w.pendingUi.size;
  broadcast({ type: "extension_ui_expired", threadId: w.id, id, reason: reason || "expired" });
  return true;
}

function clearWorkerUi(w, reason) {
  if (w.uiTimers) { for (const t of w.uiTimers.values()) clearTimeout(t); w.uiTimers.clear(); }
  const ids = w.pendingUi ? [...w.pendingUi.keys()] : [];
  if (w.pendingUi) w.pendingUi.clear();
  w.pendingDialogs = 0;
  for (const id of ids) broadcast({ type: "extension_ui_expired", threadId: w.id, id, reason: reason || "closed" });
}

function handleWorkerRecord(w, rec) {
  if (rec.type === "response") {
    const p = rec.id ? w.pending.get(rec.id) : null;
    if (p) {
      w.pending.delete(rec.id);
      if (p.timer) clearTimeout(p.timer);
      p.resolve(rec);
    } else if (!rec.success) {
      broadcast({ type: "pi_log", threadId: w.id, text: rec.error || "pi RPC 错误" });
    }
    return;
  }

  if (rec.type === "extension_ui_request") {
    const method = rec.method;
    if(method==="setStatus"&&rec.statusKey==="pi-web-memory"){
      if(/^pi-plus-context-[0-9a-f-]{36}:$/.test(rec.statusText))w.memoryMarker=rec.statusText;
      return;
    }
    if(method==="setStatus"&&rec.statusKey==="pi-web-tools"){
      try{
        const names=JSON.parse(rec.statusText);
        if(Array.isArray(names))w.toolNames=names.filter(n=>typeof n==="string");
      }catch{}
      return;
    }
    if (method === "setStatus" && rec.statusKey === "pi-web-plan") {
      w.planMode = rec.statusText === "on";
      broadcast({ type: "plan_state", threadId: w.id, planMode: w.planMode });
      return;
    }
    if (method === "notify") {
      broadcast({ type: "pi_notify", threadId: w.id, message: rec.message, notifyType: rec.notifyType });
      return;
    }
    if (method === "setWidget" || method === "setTitle" || method === "set_editor_text" || method === "setStatus") {
      return; // TUI 专属，忽略
    }
    if (["select", "confirm", "input", "editor"].includes(method)) {
      broadcast(trackPendingUi(w, rec));
      return;
    }
    return;
  }

  const activity=updateActivity(w,rec);
  if(activity!==undefined){w.activity=activity;rec.activity=currentActivity(w);}
  if(rec.type==="agent_settled")w.isStreaming=false;
  if (rec.type === "agent_start") {
    w.isStreaming = true;
    w.status = "ready";
  }
  w.lastUsedAt = Date.now();
  broadcast({ ...rec, threadId: w.id });

  if (rec.type === "agent_settled") {
    // 会话已进入空闲：任何残留未回答的弹窗（如 abort 中断导致的）都清理掉，保证 pendingDialogs 准确
    clearWorkerUi(w, "settled");
  }
  if (rec.type === "agent_settled" || rec.type === "session_info_changed") {
    refreshWorkerMeta(w).catch(() => {});
  }
}

function spawnWorkerProc(w, sessionPath) {
  // --no-approve：不信任项目本地 .pi/ 配置与扩展（--approve 在 pi 中表示 projectTrustOverride，并非自动批准工具）
  // 本工作台扩展通过显式 -e 路径加载，不受 --no-approve 影响。
  const args = ["--mode", "rpc", "--no-approve"];
  if (sessionPath) args.push("--session", sessionPath);
  args.push("-e", KIT_EXT);
  w.status = "starting";
  w.memoryMarker=null;
  w.stdoutBuf = "";
  w.stderrTail = "";
  let proc;
  try {
    proc = spawn(PI_BIN, args, {
      cwd: w.cwd,
      env: { ...process.env, PI_BIN, PI_WEB_SETTINGS: SETTINGS_FILE, PI_WEB_AUDIT_LOG: AUDIT_FILE, PI_WEB_PROJECT_ID: w.projectId || "" },
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (e) {
    w.status = "exited";
    throw new HttpError(500, "无法启动 pi: " + e.message);
  }
  w.proc = proc;
  w.status = "starting";
  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (d) => onWorkerStdout(w, d));
  proc.stderr.setEncoding("utf8");
  proc.stderr.on("data", (d) => { w.stderrTail = (w.stderrTail + d).slice(-6000); });
  proc.stdin.on("error", () => {});
  proc.on("error", (err) => {
    if (w.proc !== proc) return;
    w.proc = null;
    w.status = "exited";
    w.isStreaming = false;
    clearWorkerUi(w, "exited");
    failPending(w, new Error("无法启动 pi: " + err.message));
    broadcast({ type: "thread_exit", threadId: w.id, error: err.message });
  });
  proc.on("exit", (code, signal) => {
    if (w.proc !== proc) return;
    w.proc = null;
    w.status = "exited";
    w.isStreaming = false;
    clearWorkerUi(w, "exited");
    failPending(w, new Error(`pi 进程已退出 (code=${code ?? "-"}, signal=${signal ?? "-"})`));
    broadcast({ type: "thread_exit", threadId: w.id, code, signal, stderr: w.stderrTail.slice(-1500) });
    if (workers.get(w.id) === w) {
      workers.delete(w.id);
      broadcast({ type: "thread_removed", threadId: w.id, reason: "exited" });
    }
  });
}

function workerRpc(w, type, args = {}, timeoutMs = 30000, opts = {}) {
  return new Promise((resolve, reject) => {
    if (!w.proc || w.proc.exitCode !== null) {
      reject(new Error("pi 进程未运行"));
      return;
    }
    const id = opts.rpcId || ("r" + (w.nextId++));
    let timer = null;
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        w.pending.delete(id);
        reject(new Error(`RPC 请求超时: ${type}`));
      }, timeoutMs);
    }
    w.pending.set(id, { resolve, reject, timer });
    try {
      w.proc.stdin.write(JSON.stringify({ id, type, ...args }) + "\n");
    } catch (e) {
      if (timer) clearTimeout(timer);
      w.pending.delete(id);
      reject(e);
    }
  });
}

async function workerRpcData(w, type, args = {}, timeoutMs = 30000) {
  const rec = await workerRpc(w, type, args, timeoutMs);
  if (!rec.success) throw new Error(rec.error || `${type} 失败`);
  return rec.data;
}

function applyState(w, state) {
  if (!state) return;
  w.isStreaming = !!state.isStreaming;
  w.meta.sessionFile = state.sessionFile || null;
  w.meta.sessionId = state.sessionId || null;
  w.meta.sessionName = state.sessionName || null;
  w.meta.model = state.model
    ? { provider: state.model.provider, id: state.model.id, name: state.model.name }
    : null;
  w.meta.thinkingLevel = state.thinkingLevel || null;
  w.meta.messageCount = state.messageCount ?? 0;
}

async function refreshWorkerMeta(w) {
  if (!w.proc || w.proc.exitCode !== null) return;
  let state = null;
  try { state = await workerRpcData(w, "get_state", {}, 8000); } catch { return; }
  applyState(w, state);
  if (state.sessionFile) {
    try {
      const info = await readSessionInfo(state.sessionFile);
      w.meta.title = info.title;
    } catch { /* ignore */ }
  }
  broadcast({ type: "thread_meta", threadId: w.id, meta: publicWorkerMeta(w) });
}

async function ensureWorkerReady(w) {
  if (w.status === "ready" && w.meta.loaded) return w.meta;
  if (w.readyPromise) return w.readyPromise;
  w.readyPromise = (async () => {
    let lastErr = null;
    for (let i = 0; i < 240; i++) {
      if (w.proc && w.proc.exitCode === null) {
        try {
          const rec = await workerRpc(w, "get_state", {}, 2000);
          if (rec.success && rec.data) {
            w.status = "ready";
            applyState(w, rec.data);
            if (rec.data.sessionFile) {
              try {
                const info = await readSessionInfo(rec.data.sessionFile);
                w.meta.title = info.title;
              } catch { /* ignore */ }
            }
            w.meta.loaded = true;
            return w.meta;
          }
          lastErr = new Error(rec.error || "get_state 失败");
        } catch (e) { lastErr = e; }
      }
      await sleep(120);
    }
    throw new Error("pi RPC 启动超时：" + (lastErr?.message || "未知错误"));
  })();
  try {
    return await w.readyPromise;
  } catch (e) {
    w.readyPromise = null;
    throw e;
  }
}

function createWorker(opts) {
  const id = "w" + (nextWorkerSeq++);
  const w = {
    id,
    projectId: opts.projectId,
    cwd: opts.cwd,
    mode: opts.mode || "local",
    branch: opts.branch || null,
    worktreePath: opts.worktreePath || null,
    proc: null,
    status: "starting",
    stdoutBuf: "",
    stderrTail: "",
    nextId: 1,
    pending: new Map(),
    isStreaming: false,
    planMode: false,
    pendingUi: new Map(),
    uiTimers: new Map(),
    pendingDialogs: 0,
    meta: { sessionFile: null, sessionId: null, sessionName: null, model: null, thinkingLevel: null, messageCount: 0, title: "新会话", loaded: false },
    createdAt: new Date().toISOString(),
    lastUsedAt: Date.now(),
  };
  workers.set(id, w);
  evictWorkers(id);
  if (workers.size > MAX_WORKERS) {
    workers.delete(id);
    throw new HttpError(429, `当前已有 ${MAX_WORKERS} 个活跃/待审批线程无法自动淘汰，请先关闭部分线程`);
  }
  try {
    spawnWorkerProc(w, opts.sessionPath || null);
  } catch (e) {
    workers.delete(id);
    throw e;
  }
  broadcast({ type: "thread_added", thread: publicWorkerMeta(w) });
  return w;
}

function killWorker(w, reason = "closed") {
  revokeRestateTokensForThread(w.id);
  try { w.proc?.kill("SIGTERM"); } catch { /* ignore */ }
  const proc = w.proc;
  w.proc = null;
  w.status = "exited";
  w.isStreaming = false;
  clearWorkerUi(w, reason);
  failPending(w, new Error("线程已关闭"));
  if (workers.get(w.id) === w) {
    workers.delete(w.id);
    broadcast({ type: "thread_removed", threadId: w.id, reason });
  }
  if (proc && proc.exitCode === null) {
    setTimeout(() => { try { proc.kill("SIGKILL"); } catch { /* ignore */ } }, 1500).unref?.();
  }
}

function evictWorkers(protectId) {
  if (workers.size <= MAX_WORKERS) return;
  const candidates = [...workers.values()].filter((w) =>
    w.id !== protectId && w.status === "ready" && !w.isStreaming && !currentActivity(w) && !(w.pendingDialogs > 0),
  );
  candidates.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
  while (workers.size > MAX_WORKERS && candidates.length) {
    const victim = candidates.shift();
    killWorker(victim, "evicted");
  }
}

function getWorker(threadId) {
  const w = workers.get(String(threadId || ""));
  if (!w) throw new HttpError(404, "线程不存在或已关闭，请重新打开会话");
  w.lastUsedAt = Date.now();
  return w;
}

async function findWorkerBySession(sessionPath) {
  const target = path.resolve(sessionPath);
  for (const w of workers.values()) {
    if (w.meta.sessionFile && path.resolve(w.meta.sessionFile) === target) return w;
  }
  return null;
}

// ---------- 项目 / Worktree 操作 ----------
async function getProject(projectId) {
  const projects = await loadProjects();
  const hasId = projectId !== undefined && projectId !== null && String(projectId) !== "";
  const proj = hasId ? projects.find((p) => p.id === projectId) : projects[0];
  if (!proj) throw new HttpError(hasId ? 404 : 400, "项目不存在");
  return proj;
}

async function gitInfo(cwd) {
  const r = await git(cwd, ["rev-parse", "--show-toplevel"], { timeout: 10000 });
  if (!r.ok) return null;
  const root = r.stdout.trim();
  if (!root) return null;
  return { root };
}

async function gitStatus(cwd) {
  const info = await gitInfo(cwd);
  if (!info) return { isGit: false };
  const root = info.root;
  const st = await git(root, ["status", "--porcelain=v1", "-z", "-b", "--untracked-files=all"], { timeout: 20000 });
  if (!st.ok) return { isGit: false };
  const hasHead = (await git(root, ["rev-parse", "--verify", "HEAD"], { timeout: 10000 })).ok;
  let branch = null, upstream = null, ahead = 0, behind = 0, detached = false;
  const files = [];
  const tokens = st.stdout.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const line = tokens[i];
    if (!line) continue;
    if (line.startsWith("## ")) {
      const h = line.slice(3).trim();
      if (h.startsWith("No commits yet on ")) {
        branch = h.slice("No commits yet on ".length).trim();
      } else if (h.startsWith("Initial commit on ")) {
        branch = h.slice("Initial commit on ".length).trim();
      } else if (h.startsWith("HEAD (no branch)")) {
        detached = true;
      } else {
        const mm = /^(.+?)(?:\.\.\.(\S+))?(?: \[(.+)\])?$/.exec(h);
        branch = mm?.[1] || null;
        upstream = mm?.[2] || null;
        const extra = mm?.[3] || "";
        const am = /ahead (\d+)/.exec(extra);
        const bm = /behind (\d+)/.exec(extra);
        ahead = am ? Number(am[1]) : 0;
        behind = bm ? Number(bm[1]) : 0;
      }
      continue;
    }
    const xy = line.slice(0, 2);
    const p = line.slice(3);
    let oldPath = null;
    // porcelain v1 -z 格式：重命名/复制输出 "XY 新路径\0旧路径\0"（与换行格式的 old -> new 顺序相反，且不转义路径）
    if (xy[0] === "R" || xy[0] === "C") {
      oldPath = tokens[i + 1] || null;
      if (i + 1 < tokens.length) i++;
    }
    const staged = xy[0] !== " " && xy[0] !== "?";
    const unstaged = xy[1] !== " " && xy[1] !== "?";
    const untracked = xy === "??";
    files.push({
      path: p,
      oldPath,
      staged,
      unstaged,
      untracked,
      index: xy[0],
      worktree: xy[1],
      isNew: xy[0] === "A" || xy === "??",
      isDeleted: xy[0] === "D" || xy[1] === "D",
      isRenamed: xy[0] === "R" || xy[0] === "C",
      label: untracked ? "新" : (xy.trim() || "M"),
    });
  }
  return { isGit: true, root, branch, upstream, ahead, behind, detached, hasHead, files };
}

function untrackedDiff(root, rel) {
  const abs = path.join(root, rel);
  let buf;
  try { buf = fs.readFileSync(abs); } catch { return ""; }
  if (buf.includes(0)) return "";
  let text = buf.toString("utf8");
  if (text.length > 400000) text = text.slice(0, 400000);
  const linesArr = text.split("\n");
  if (linesArr.length && linesArr[linesArr.length - 1] === "") linesArr.pop();
  const n = linesArr.length;
  const body = linesArr.map((l) => "+" + l).join("\n");
  return `diff --git ${quoteGitPath("a/" + rel)} ${quoteGitPath("b/" + rel)}\nnew file mode 100644\n--- /dev/null\n+++ ${quoteGitPath("b/" + rel)}\n@@ -0,0 +${n === 0 ? 0 : 1},${n} @@\n${n ? body + "\n" : ""}`;
}

async function diffForPath(root, rel, staged) {
  if (staged) {
    const r = await git(root, ["-c", "core.quotepath=false", "diff", "--cached", "--no-color", "--no-ext-diff", "-U3", "--", rel], { timeout: 30000 });
    return r.stdout;
  }
  const st = await git(root, ["status", "--porcelain=v1", "-z", "--", rel], { timeout: 10000 });
  const first = st.stdout.split("\0").find((l) => l.trim());
  if (first && first.startsWith("?? ")) {
    return untrackedDiff(root, first.slice(3));
  }
  const r = await git(root, ["-c", "core.quotepath=false", "diff", "--no-color", "--no-ext-diff", "-U3", "--", rel], { timeout: 30000 });
  return r.stdout;
}

async function inHead(root, rel) {
  const r = await git(root, ["cat-file", "-e", `HEAD:${rel}`], { timeout: 10000 });
  return r.ok;
}

async function discardOne(root, st, rel) {
  const f = st.files.find((x) => x.path === rel);
  if (!f) throw new HttpError(404, "文件没有待丢弃的变更");
  const abs = path.resolve(root, rel);
  assertInside(root, abs, "非法文件路径");
  if (abs === path.resolve(root)) throw new HttpError(400, "不能丢弃整个仓库目录");
  if (f.untracked) {
    await fsp.rm(abs, { force: true });
    return;
  }
  if (!(await inHead(root, rel))) {
    if (st.hasHead) await git(root, ["reset", "-q", "HEAD", "--", rel]);
    else await git(root, ["rm", "-f", "-q", "--cached", "--", rel]);
    await fsp.rm(abs, { force: true });
    return;
  }
  const r = await git(root, ["checkout", "HEAD", "--", rel]);
  if (!r.ok) throw new HttpError(400, "丢弃变更失败：" + (r.stderr || r.stdout).trim());
}

async function gitFileAction(cwd, rel, action) {
  const info = await gitInfo(cwd);
  if (!info) throw new HttpError(400, "不是 git 仓库");
  const root = info.root;
  const st = await gitStatus(cwd);
  if (action === "stage-all") {
    const r = await git(root, ["add", "-A"]);
    if (!r.ok) throw new HttpError(400, "暂存失败：" + (r.stderr || r.stdout).trim());
  } else if (action === "unstage-all") {
    const r = st.hasHead
      ? await git(root, ["reset", "-q", "HEAD"])
      : await git(root, ["rm", "-r", "-q", "--cached", "."]);
    if (!r.ok) throw new HttpError(400, "取消暂存失败：" + (r.stderr || r.stdout).trim());
  } else if (action === "discard-all") {
    for (const f of st.files) {
      await discardOne(root, st, f.path);
    }
  } else {
    if (!rel) throw new HttpError(400, "缺少文件路径");
    const clean = normalizeRel(rel);
    if (!clean || clean.startsWith("..")) throw new HttpError(400, "非法路径");
    assertInside(root, path.resolve(root, clean), "非法文件路径");
    if (action === "stage") {
      const r = await git(root, ["add", "-A", "--", clean]);
      if (!r.ok) throw new HttpError(400, "暂存失败：" + (r.stderr || r.stdout).trim());
    } else if (action === "unstage") {
      const r = st.hasHead
        ? await git(root, ["reset", "-q", "HEAD", "--", clean])
        : await git(root, ["rm", "-r", "-q", "--cached", "--", clean]);
      if (!r.ok) throw new HttpError(400, "取消暂存失败：" + (r.stderr || r.stdout).trim());
    } else if (action === "discard") {
      await discardOne(root, st, clean);
    } else {
      throw new HttpError(400, "未知操作");
    }
  }
  return { ok: true, status: await gitStatus(cwd) };
}

async function gitHunkAction(cwd, { path: relRaw, staged, hunkIndex, action }) {
  const info = await gitInfo(cwd);
  if (!info) throw new HttpError(400, "不是 git 仓库");
  const root = info.root;
  const rel = normalizeRel(relRaw);
  if (!rel || rel.startsWith("..")) throw new HttpError(400, "非法路径");
  const targetAbs = path.resolve(root, rel);
  assertInside(root, targetAbs, "非法文件路径");
  if (targetAbs === path.resolve(root)) throw new HttpError(400, "非法文件路径");
  if (!["stage", "unstage", "discard"].includes(action)) throw new HttpError(400, "未知操作");
  const st = await gitStatus(cwd);
  const sf = st.files.find((f) => f.path === rel);
  const idx = Number(hunkIndex);
  if (sf && sf.untracked && action === "stage") {
    const r = await git(root, ["add", "--", rel]);
    if (!r.ok) throw new HttpError(400, "暂存失败：" + (r.stderr || r.stdout).trim());
    return { ok: true, status: await gitStatus(cwd) };
  }
  if (sf && sf.untracked && action === "discard") {
    await fsp.rm(path.join(root, rel), { force: true });
    return { ok: true, status: await gitStatus(cwd) };
  }
  const diffText = await diffForPath(root, rel, action === "unstage");
  const files = parseUnifiedDiff(diffText);
  const file = files.find((f) => f.path === rel);
  const hunk = file?.hunks?.[idx];
  if (!hunk) throw new HttpError(404, "变更块不存在（文件可能已变化，请刷新差异）");
  const patch = buildHunkPatch(file, hunk);
  const args = ["apply"];
  if (action === "stage") args.push("--cached");
  else if (action === "unstage") args.push("--cached", "--reverse");
  else if (action === "discard") args.push("--reverse");
  args.push("--whitespace=nowarn", "-");
  const r = await git(root, args, { input: patch });
  if (!r.ok) throw new HttpError(400, "git apply 失败：" + (r.stderr || r.stdout).trim().slice(0, 600));
  return { ok: true, status: await gitStatus(cwd) };
}

// ---------- 根目录解析（文件 / Git 共用） ----------
async function resolveRoot(searchParams) {
  const threadId = searchParams.get("thread");
  if (threadId) {
    const w = workers.get(threadId);
    if (!w) throw new HttpError(404, "指定线程不存在或已关闭，请重新选择线程后再操作");
    const info = await gitInfo(w.cwd).catch(() => null);
    return { cwd: w.cwd, gitRoot: info?.root || null, projectId: w.projectId, worker: w };
  }
  const projects = await loadProjects();
  const worktrees = await loadWorktrees();
  let base = null;
  let pid = searchParams.get("projectId");
  if (pid) {
    const p = projects.find((x) => x.id === pid);
    if (!p) throw new HttpError(404, "项目不存在：" + pid);
    base = p.path;
  }
  const cwdParam = searchParams.get("cwd");
  if (cwdParam) {
    const c = path.resolve(cwdParam);
    const allowed = projects.some((p) => path.resolve(p.path) === c) || worktrees.some((x) => path.resolve(x.path) === c);
    if (!allowed) throw new HttpError(400, "工作目录不在已注册项目或 Worktree 内");
    base = c;
    if (!pid) pid = projects.find((p) => path.resolve(p.path) === c)?.id || null;
  }
  if (!base && projects[0]) { base = projects[0].path; pid = projects[0].id; }
  if (!base) throw new HttpError(400, "无法确定工作目录");
  const info = await gitInfo(base).catch(() => null);
  return { cwd: base, gitRoot: info?.root || null, projectId: pid, worker: null };
}

async function resolveFilePath(rootInfo, relRaw) {
  const cwd = rootInfo.cwd;
  const gitRoot = rootInfo.gitRoot;
  const abs = path.resolve(cwd, normalizeRel(relRaw) || ".");
  let ok = false;
  try { assertInside(cwd, abs); ok = true; } catch { ok = false; }
  if (!ok && gitRoot) {
    try { assertInside(gitRoot, abs); ok = true; } catch { ok = false; }
  }
  if (!ok) throw new HttpError(400, "路径超出允许范围");
  // 防符号链接逃逸：真实目标必须仍位于 cwd 或 gitRoot 内
  const realAbs = await fsp.realpath(abs).catch(() => {
    throw new HttpError(404, "文件不存在或无法访问");
  });
  let realOk = false;
  try {
    assertInside(await fsp.realpath(cwd), realAbs);
    realOk = true;
  } catch { realOk = false; }
  if (!realOk && gitRoot) {
    try {
      assertInside(await fsp.realpath(gitRoot), realAbs);
      realOk = true;
    } catch { realOk = false; }
  }
  if (!realOk) throw new HttpError(400, "路径超出允许范围（符号链接指向目录外）");
  return abs;
}

// ---------- 概览 ----------
async function getOverview(projectId) {
  const projects = await loadProjects();
  const project = projects.find((p) => p.id === projectId) || projects[0];
  if (!project) throw new HttpError(404, "项目不存在");
  const settings = await loadSettings();
  const allWts = await loadWorktrees();
  const wts = allWts.filter((x) => x.projectId === project.id);
  const dirs = [{ cwd: project.path, isWorktree: false, branch: null }];
  for (const wt of wts) dirs.push({ cwd: wt.path, isWorktree: true, branch: wt.branch });
  for (const w of workers.values()) {
    if (w.projectId === project.id && !dirs.some((d) => path.resolve(d.cwd) === path.resolve(w.cwd))) {
      dirs.push({ cwd: w.cwd, isWorktree: !!w.worktreePath, branch: w.branch || null });
    }
  }
  const seen = new Set();
  const sessions = [];
  for (const d of dirs) {
    if (seen.has(d.cwd)) continue;
    seen.add(d.cwd);
    if (!fs.existsSync(d.cwd)) continue;
    let list = [];
    try { list = await listSessionsInDir(d.cwd); } catch { list = []; }
    for (const s of list) {
      sessions.push({ ...s, cwd: d.cwd, isWorktree: d.isWorktree, branch: d.branch, projectId: project.id });
    }
  }
  sessions.sort((a, b) => b.mtime - a.mtime);
  const threads = [...workers.values()].filter((w) => w.projectId === project.id).map(publicWorkerMeta);
  for (const s of sessions) {
    const t = threads.find((x) => x.sessionFile && path.resolve(x.sessionFile) === path.resolve(s.path));
    if (t) { s.threadId = t.id; s.running = t.streaming; s.planMode = t.planMode; }
  }
  const git = await gitStatus(project.path).catch(() => ({ isGit: false }));
  return {
    projects,
    project: { ...project, isGit: git.isGit, branch: git.branch || null },
    settings: effectiveSettingsForProject(settings, project.id),
    threads,
    sessions,
    worktrees: wts,
    git: { isGit: git.isGit, branch: git.branch || null, root: git.root || null },
  };
}

async function getBootstrap(w) {
  await ensureWorkerReady(w);
  const [stateR, statsR, levelsR, modelsR, cmdsR, msgsR] = await Promise.all([
    workerRpcData(w, "get_state", {}, 10000).catch(() => null),
    workerRpcData(w, "get_session_stats", {}, 15000).catch(() => null),
    workerRpcData(w, "get_available_thinking_levels", {}, 10000).catch(() => ({ levels: [] })),
    workerRpcData(w, "get_available_models", {}, 15000).catch(() => ({ models: [] })),
    workerRpcData(w, "get_commands", {}, 10000).catch(() => ({ commands: [] })),
    workerRpcData(w, "get_messages", {}, 20000).catch(() => ({ messages: [] })),
  ]);
  if (stateR) applyState(w, stateR);
  const settings = await loadSettings();
  const models = (modelsR?.models || []).map((m) => ({
    provider: m.provider, id: m.id, name: m.name, reasoning: !!m.reasoning, contextWindow: m.contextWindow,
  }));
  return {
    meta: publicWorkerMeta(w),
    state: stateR,
    stats: statsR,
    thinkingLevels: levelsR?.levels || [],
    models,
    commands: (cmdsR?.commands || []).map((c) => ({ name: c.name, description: c.description || "", source: c.source || "" })),
    messages: msgsR?.messages || [],
    approvalMode: effectiveSettingsForProject(settings, w.projectId).approvalMode,
    restateConfirm: effectiveSettingsForProject(settings, w.projectId).restateConfirm,
    planMode: w.planMode,
  };
}

// ---------- 文件浏览 ----------
async function listFilesDir(rootInfo, relRaw) {
  const abs = await resolveFilePath(rootInfo, relRaw);
  const st = await fsp.stat(abs);
  if (!st.isDirectory()) throw new HttpError(400, "不是目录");
  const ents = await fsp.readdir(abs, { withFileTypes: true });
  const entries = [];
  for (const e of ents) {
    if (e.name === ".git" || e.name === "node_modules") continue;
    const full = path.join(abs, e.name);
    let type = e.isDirectory() ? "dir" : "file";
    let size = null;
    if (e.isSymbolicLink()) {
      try {
        const s2 = await fsp.stat(full);
        type = s2.isDirectory() ? "dir" : "file";
        size = s2.isDirectory() ? null : s2.size;
      } catch { type = "file"; }
    } else if (type === "file") {
      try { size = (await fsp.stat(full)).size; } catch { /* ignore */ }
    }
    entries.push({ name: e.name, path: normalizeRel(path.relative(rootInfo.cwd, full)), type, size });
  }
  entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1));
  return { root: rootInfo.cwd, path: normalizeRel(path.relative(rootInfo.cwd, abs)), entries };
}

async function readWorkspaceFile(rootInfo, relRaw) {
  const abs = await resolveFilePath(rootInfo, relRaw);
  const st = await fsp.stat(abs);
  if (st.isDirectory()) throw new HttpError(400, "这是目录");
  const rel = normalizeRel(path.relative(rootInfo.cwd, abs));
  const ext = path.extname(abs).toLowerCase();
  if (IMAGE_EXTS.has(ext) && st.size <= MAX_FILE_IMAGE) {
    const buf = await fsp.readFile(abs);
    const mime = ext === ".svg" ? "image/svg+xml" : ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" : `image/${ext.slice(1)}`;
    return { path: rel, size: st.size, image: true, binary: false, dataUrl: `data:${mime};base64,${buf.toString("base64")}` };
  }
  if (st.size > MAX_FILE_READ) {
    return { path: rel, size: st.size, tooLarge: true, binary: false };
  }
  const buf = await fsp.readFile(abs);
  const head = buf.subarray(0, Math.min(buf.length, 8000));
  if (head.includes(0)) return { path: rel, size: st.size, binary: true };
  return { path: rel, size: st.size, binary: false, content: buf.toString("utf8") };
}

async function searchWorkspaceFiles(rootInfo, qRaw, opts = {}) {
  const q = String(qRaw || "").trim();
  const namesOnly = !!opts.namesOnly;
  if (!q && !opts.allowEmpty) return { results: [], truncated: false };
  const needle = q.toLowerCase();
  const results = [];
  let truncated = false;
  let filesSeen = 0;
  const stack = [rootInfo.cwd];
  while (stack.length) {
    const dir = stack.pop();
    // 目录级排除工作台自身数据目录（realpath 处理 /var->/private/var 等软链接前缀差异）
    const dirReal = await fsp.realpath(dir).catch(() => dir);
    if (isInsideWorkbenchDataDir(dir) || isInsideWorkbenchDataDir(dirReal)) continue;
    let ents = [];
    try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      if (IGNORED_DIRS.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (isInsideWorkbenchDataDir(full)) continue;
      if (e.isDirectory()) {
        if (e.isSymbolicLink()) continue;
        stack.push(full);
        continue;
      }
      if (!e.isFile()) continue;
      if (++filesSeen > 5000) { truncated = true; break; }
      const rel = normalizeRel(path.relative(rootInfo.cwd, full));
      if (namesOnly) {
        // 文件补全模式：只按路径/文件名匹配，不读文件内容；空查询时列出浅层优先的文件清单
        if (!needle || rel.toLowerCase().includes(needle)) {
          const depth = rel.split("/").length - 1;
          results.push({ path: rel, line: null, text: depth === 0 ? "顶层文件" : "文件", _depth: depth });
        }
        continue;
      }
      if (rel.toLowerCase().includes(needle)) {
        results.push({ path: rel, line: null, text: "（文件名匹配）" });
        if (results.length >= 80) { truncated = true; return { results, truncated }; }
      }
      let st;
      try { st = await fsp.stat(full); } catch { continue; }
      if (st.size > MAX_FILE_READ) continue;
      let buf;
      try { buf = await fsp.readFile(full); } catch { continue; }
      if (buf.subarray(0, 8000).includes(0)) continue;
      const lines = buf.toString("utf8").split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].toLowerCase().includes(needle)) {
          results.push({ path: rel, line: i + 1, text: lines[i].trim().slice(0, 200) });
          if (results.length >= 80) { truncated = true; return { results, truncated }; }
        }
      }
    }
    if (truncated) break;
  }
  if (namesOnly) {
    results.sort((a, b) => (a._depth - b._depth) || a.path.localeCompare(b.path, "zh-CN"));
    const trimmedResults = results.slice(0, 80).map(({ _depth, ...rest }) => rest);
    return { results: trimmedResults, truncated: truncated || results.length > 80 };
  }
  return { results, truncated };
}

// ---------- 元信息：技能 / 扩展 / MCP / 包 ----------
async function dirEntriesWithDesc(base, kind) {
  const out = [];
  let ents = [];
  try { ents = await fsp.readdir(base, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    if (e.name.startsWith(".")) continue;
    const full = path.join(base, e.name);
    if (e.isDirectory()) {
      let desc = "";
      const md = kind === "skills" ? path.join(full, "SKILL.md") : null;
      if (md) {
        try {
          const txt = await fsp.readFile(md, "utf8");
          const m = /^description:\s*(.+)$/m.exec(txt.slice(0, 2000));
          if (m) desc = m[1].trim().replace(/^["']|["']$/g, "").slice(0, 160);
        } catch { /* ignore */ }
      }
      out.push({ name: e.name, path: full, description: desc });
    } else if (e.isFile()) {
      out.push({ name: e.name.replace(/\.(ts|js|mjs|md)$/, ""), path: full, description: "" });
    }
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

async function readMcpConfig(file, scope) {
  const data = await readJsonFile(file, null);
  const servers = data && typeof data.mcpServers === "object" && data.mcpServers ? data.mcpServers : {};
  return Object.entries(servers).map(([name, cfg]) => ({
    name,
    scope,
    command: cfg?.command || null,
    args: Array.isArray(cfg?.args) ? cfg.args : [],
    url: cfg?.url || null,
    file,
  }));
}

const metaCache = new Map();
const META_CACHE_TTL_MS = 15000;

async function readMeta(projectId, force = false) {
  const projects = await loadProjects();
  const project = projects.find((p) => p.id === projectId) || projects[0];
  const cacheKey = project?.path || "";
  const hit = metaCache.get(cacheKey);
  if (!force && hit && Date.now() - hit.at < META_CACHE_TTL_MS) return hit.value;

  const projPi = project ? path.join(project.path, ".pi") : null;
  const cwd = project?.path || DEFAULT_PROJECT_PATH;
  const [userSkills, userExtensions, userPrompts, agentsSkills, projSkills, projExtensions, projPrompts, userMcp, projMcp, list, pl] = await Promise.all([
    dirEntriesWithDesc(path.join(AGENT_DIR, "skills"), "skills"),
    dirEntriesWithDesc(path.join(AGENT_DIR, "extensions"), "extensions"),
    dirEntriesWithDesc(path.join(AGENT_DIR, "prompts"), "prompts"),
    dirEntriesWithDesc(path.join(os.homedir(), ".agents", "skills"), "skills"),
    projPi ? dirEntriesWithDesc(path.join(projPi, "skills"), "skills") : Promise.resolve([]),
    projPi ? dirEntriesWithDesc(path.join(projPi, "extensions"), "extensions") : Promise.resolve([]),
    projPi ? dirEntriesWithDesc(path.join(projPi, "prompts"), "prompts") : Promise.resolve([]),
    readMcpConfig(path.join(AGENT_DIR, "mcp.json"), "user"),
    projPi ? readMcpConfig(path.join(projPi, "mcp.json"), "project") : Promise.resolve([]),
    run(PI_BIN, ["mcp", "list", "--json"], { cwd, timeout: 6000 }).catch(() => null),
    run(PI_BIN, ["list"], { cwd, timeout: 10000 }).catch(() => null),
  ]);
  let mcpCli = null;
  if (list && list.stdout && list.stdout.trim().startsWith("{")) {
    try { mcpCli = JSON.parse(list.stdout); } catch { mcpCli = null; }
  }
  const packages = pl?.stdout ? pl.stdout.split("\n").map((l) => l.trim()).filter(Boolean) : [];
  const value = {
    agentDir: AGENT_DIR,
    projectPath: project?.path || null,
    skills: [
      ...userSkills.map((s) => ({ ...s, scope: "user" })),
      ...agentsSkills.map((s) => ({ ...s, scope: "~/.agents" })),
      ...projSkills.map((s) => ({ ...s, scope: "project" })),
    ],
    extensions: [
      ...userExtensions.map((s) => ({ ...s, scope: "user" })),
      ...projExtensions.map((s) => ({ ...s, scope: "project" })),
    ],
    prompts: [
      ...userPrompts.map((s) => ({ ...s, scope: "user" })),
      ...projPrompts.map((s) => ({ ...s, scope: "project" })),
    ],
    mcp: [...userMcp, ...projMcp],
    mcpCli,
    packages,
  };
  metaCache.set(cacheKey, { at: Date.now(), value });
  return value;
}

// ---------- 审计日志 ----------
async function readAudit(limit) {
  let fh;
  try { fh = await fsp.open(AUDIT_FILE, "r"); } catch { return { entries: [] }; }
  try {
    const st = await fh.stat();
    if (!st.size) return { entries: [] };
    const bytes = Math.min(st.size, 2 * 1024 * 1024);
    const start = st.size - bytes;
    const buf = Buffer.alloc(bytes);
    const { bytesRead } = await fh.read(buf, 0, bytes, start);
    let text = buf.subarray(0, bytesRead).toString("utf8");
    if (start > 0) {
      const nl = text.indexOf("\n");
      text = nl >= 0 ? text.slice(nl + 1) : "";
    }
    const lines = text.trim() ? text.trim().split("\n").slice(-limit) : [];
    const entries = [];
    for (const line of lines.reverse()) {
      try { entries.push(JSON.parse(line)); } catch { /* ignore */ }
    }
    return { entries };
  } finally {
    await fh.close();
  }
}

function appendServerAudit(entry) {
  fsp.mkdir(DATA_DIR, { recursive: true })
    .then(() => fsp.appendFile(AUDIT_FILE, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n", { encoding: "utf8", mode: 0o600 }))
    .catch(() => {});
}

// ---------- HTTP 安全与工具 ----------
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const LOOPBACK_ADDRS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const WEB_REQUEST_HEADER = "x-pi-web-request";

/** 回环 Host + 同源 Origin + Sec-Fetch-Site 校验（与资料库模块同源策略一致，防 CSRF 与 DNS Rebinding）。 */
function checkSameOriginOrLocalNav(req) {
  const remote = req.socket?.remoteAddress || "";
  const hostEnv = String(HOST || "").toLowerCase();
  const hostAllowLoopbackSocket = LOOPBACK_HOSTNAMES.has(hostEnv) || hostEnv === "0.0.0.0" || hostEnv === "::";
  if (hostAllowLoopbackSocket && !LOOPBACK_ADDRS.has(remote)) throw new HttpError(403, "仅允许本机访问");

  const hostRaw = String(req.headers.host || "").toLowerCase();
  if (!hostRaw) throw new HttpError(403, "缺少 Host");
  let hostUrl;
  try { hostUrl = new URL("http://" + hostRaw); } catch { throw new HttpError(403, "无效 Host"); }
  const configuredHostAllowed = hostEnv && !["0.0.0.0", "::"].includes(hostEnv) && hostUrl.hostname === hostEnv;
  if (!LOOPBACK_HOSTNAMES.has(hostUrl.hostname) && !configuredHostAllowed) throw new HttpError(403, "仅允许本机 Host 访问");

  const origin = req.headers.origin;
  if (origin !== undefined) {
    let o;
    try { o = new URL(String(origin)); } catch { throw new HttpError(403, "无效来源"); }
    if (o.protocol !== "http:" && o.protocol !== "https:") throw new HttpError(403, "非法来源协议");
    if (!LOOPBACK_HOSTNAMES.has(o.hostname.toLowerCase()) || o.host.toLowerCase() !== hostUrl.host) {
      throw new HttpError(403, "跨站请求已拒绝");
    }
  }
  const sfs = req.headers["sec-fetch-site"];
  if (sfs && sfs !== "same-origin" && sfs !== "none") throw new HttpError(403, "跨站请求已拒绝");
}

/** API 调用额外要求自定义请求头（跨站网页伪造自定义头会触发 CORS 预检而失败）与 JSON Content-Type。 */
function checkApiCaller(req) {
  checkSameOriginOrLocalNav(req);
  if (req.headers[WEB_REQUEST_HEADER] !== "1" && req.headers["x-pi-library-request"] !== "1") {
    throw new HttpError(403, "缺少本机请求标识");
  }
  if (req.method === "POST") {
    const ct = String(req.headers["content-type"] || "").toLowerCase();
    if (!ct.startsWith("application/json")) throw new HttpError(415, "仅支持 application/json 请求");
  }
}

function json(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, "请求体过大");
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { throw new HttpError(400, "JSON 解析失败"); }
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

async function serveStatic(pathname, res) {
  let rel = decodeURIComponent(pathname);
  if (rel === "/") rel = "/index.html";
  const filePath = path.resolve(PUBLIC_DIR, "." + rel);
  if (!filePath.startsWith(PUBLIC_DIR + path.sep) && filePath !== PUBLIC_DIR) {
    return json(res, 403, { error: "禁止访问" });
  }
  try {
    const data = await fsp.readFile(filePath);
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(filePath).toLowerCase()] || "application/octet-stream",
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(data);
  } catch {
    json(res, 404, { error: "文件不存在" });
  }
}

// ---------- 终端 bash ----------
let nextTermSeq = 1;

async function threadBash(w, command) {
  const rawCmd = String(command || "").trim();
  if (!rawCmd) throw new HttpError(400, "命令不能为空");
  const mode = await loadEffectiveApprovalMode(w.projectId);
  if (mode === "readonly" && !isSafeCommand(rawCmd)) {
    appendServerAudit({ tool: "terminal_bash", detail: rawCmd.slice(0, 2000), decision: "block", reason: "readonly: 非只读命令", mode, cwd: w.cwd });
    throw new HttpError(403, "当前为「只读」审批模式，终端仅允许只读命令");
  }
  const cmd = mode === "readonly" ? hardenSafeCommand(rawCmd) : rawCmd;
  if (mode === "readonly") appendServerAudit({ tool: "terminal_bash", detail: cmd.slice(0, 2000), decision: "allow", reason: "readonly: 只读命令", mode, cwd: w.cwd });
  const reqId = "term-" + w.id + "-" + (nextTermSeq++);
  w.terminalKind=toolKind("bash",{command:rawCmd});
  broadcast({ type: "term_start",activity:currentActivity(w), threadId: w.id, reqId, command: cmd });
  let rec;
  try {
    rec = await workerRpc(w, "bash", { command: cmd, excludeFromContext: true }, 0, { rpcId: reqId });
  } catch (e) {
    w.terminalKind=null;
    broadcast({ type: "term_end",activity:currentActivity(w), threadId: w.id, reqId, success: false, error: e.message, output: "", exitCode: null, cancelled: false, truncated: false });
    throw new HttpError(500, e.message);
  }
  const data = rec.data || {};
  w.terminalKind=null;
  broadcast({
    type: "term_end",activity:currentActivity(w),
    threadId: w.id,
    reqId,
    success: !!rec.success,
    error: rec.error || undefined,
    output: data.output || "",
    exitCode: data.exitCode ?? null,
    cancelled: !!data.cancelled,
    truncated: !!data.truncated,
  });
  return { ok: !!rec.success, error: rec.error, reqId, output: data.output || "", exitCode: data.exitCode ?? null, cancelled: !!data.cancelled, truncated: !!data.truncated };
}

// ---------- 路由 ----------
const routes = {
  "GET /api/settings": async (_body, url) => {
    const s = await loadSettings();
    const pid = url.searchParams.get("projectId") || null;
    return effectiveSettingsForProject(s, pid);
  },
  "POST /api/settings": async (body) => {
    const patch = {};
    if ("approvalMode" in body) patch.approvalMode = body.approvalMode === null ? null : body.approvalMode;
    if ("restateConfirm" in body) patch.restateConfirm = body.restateConfirm === null ? null : body.restateConfirm === true;
    if (body.clearProject === true) patch.clearProject = true;
    const pid = typeof body.projectId === "string" && body.projectId ? body.projectId : null;
    const before = await loadSettings();
    const prevEff = effectiveSettingsForProject(before, pid);
    const { eff, scope } = await saveSettings(patch, pid);
    try {
      void logExperiment({
        type: "settings_change", scope, projectId: pid,
        prev: { approvalMode: prevEff.approvalMode, restateConfirm: prevEff.restateConfirm },
        next: { approvalMode: eff.approvalMode, restateConfirm: eff.restateConfirm },
      });
    } catch { /* ignore */ }
    return { ok: true, approvalMode: eff.approvalMode, restateConfirm: eff.restateConfirm, scope: eff.scope, override: eff.override };
  },
  "POST /api/experiment/event": async (body) => {
    const type = String(body.event || body.type || "");
    const ALLOWED = new Set(["restate_edit", "restate_cancel", "restate_abandon", "task_start", "task_end", "subjective_score"]);
    if (!ALLOWED.has(type)) throw new HttpError(400, "不支持的实验事件类型", "BAD_EVENT");
    const data = body.data && typeof body.data === "object" ? body.data : {};
    if (JSON.stringify(data).length > 12000) throw new HttpError(413, "实验事件 data 过大", "EVENT_TOO_LARGE");
    await logExperiment({
      type,
      threadId: body.threadId != null ? String(body.threadId).slice(0, 100) : undefined,
      projectId: body.projectId != null ? String(body.projectId).slice(0, 100) : undefined,
      taskId: body.taskId != null ? String(body.taskId).slice(0, 100) : undefined,
      group: body.group != null ? String(body.group).slice(0, 20) : undefined,
      data,
    });
    return { ok: true };
  },

  "GET /api/memories":async (_,url)=>{
    const projectId=url.searchParams.get("projectId");
    if(!projectId)throw new HttpError(400,"请先选择项目");
    await getProject(projectId);
    return {items:await memories.list(projectId)};
  },
  "POST /api/memories":async body=>{
    if(!body.projectId||body.confirmed!==true)throw new HttpError(400,"缺少项目或确认");
    const {id}=await getProject(body.projectId);
    try{
      if(body.action==="save")return {item:await memories.save(id,body.item)};
      if(body.action==="remove"){await memories.remove(id,body.item);return {ok:true}}
      throw Error("未知记忆操作");
    }catch(e){throw new HttpError(409,e.message)}
  },
  "GET /api/deliveries":async (_,url)=>{
    const {id}=await getProject(url.searchParams.get("projectId"));
    return {tasks:await deliveries.list(id)};
  },
  "GET /api/delivery":async (_,url)=>{
    const {id}=await getProject(url.searchParams.get("projectId"));
    const task=await deliveries.get(id,url.searchParams.get("id"));
    return {task:{...task,word:process.platform==="darwin"}};
  },
  "POST /api/delivery/word":async body=>{
    const {id}=await getProject(body.projectId);
    const item=await deliveries.get(id,body.id);
    if(!item.text||item.version!==body.version)throw new HttpError(409,"文稿版本已变化，请刷新后再试");
    return {data:(await wordExport(item.text)).toString("base64")};
  },
  "POST /api/delivery/action":async body=>{
    const {id:project}=await getProject(body.projectId);
    const {action,id,version,expectedVersion}=body;
    if(!Number.isInteger(expectedVersion))throw new HttpError(400,"请先刷新文稿版本");
    try{
      if(action==="stop"){
        const run=[...libraryModule.qa.runningByScope.values()].find(x=>x.entry.projectId===project&&x.entry.deliveryId===id);
        if(!run)throw new Error("任务已结束，请刷新");
        await libraryModule.qa.stop(run.entry.threadId,run.entry.id);
        return {task:await deliveries.get(project,id)};
      }
      if(action==="restore")return {task:{...await deliveries.restore(project,id,version,expectedVersion),word:process.platform==="darwin"}};
      if(action==="accept"||action==="undo")return {task:{...await deliveries[action](project,id,expectedVersion),word:process.platform==="darwin"}};
      throw new Error("无法识别的操作");
    }catch(e){throw new HttpError(409,e.message)}
  },
  "GET /api/tasks": async (_body,url)=>{
    const id=url.searchParams.get("projectId");
    const projects=id?[await getProject(id)]:await loadProjects();
    return taskReport({projects,worktrees:await loadWorktrees(),workers:[...workers.values()],root:SESSIONS_ROOT,encode:encodeSessionDir,qa:libraryModule.qa});
  },
  "GET /api/model-default": async () => {
    const cfg=await readJsonFile(path.join(AGENT_DIR,"settings.json"),{});
    return {provider:cfg?.defaultProvider||null,model:cfg?.defaultModel||null};
  },
  "GET /api/projects": async () => {
    const projects=await loadProjects();
    return {picker:process.platform==="darwin",projects:projects.map(p=>{
      const live=[...workers.values()].filter(w=>w.projectId===p.id);
      return {...p,open:live.length,busy:live.filter(w=>w.isStreaming||w.pendingDialogs||currentActivity(w)).length};
    })};
  },
  "POST /api/projects/pick": async () => createFolderPicker({project:true}).pickFolder(),
  "POST /api/projects/rename": async body=>{
    const projects=await loadProjects(),p=projects.find(p=>p.id===body.id);
    if(!p)throw new HttpError(404,"项目不存在");
    const name=String(body.name||"").trim();
    if(!name || name.length>80)throw new HttpError(400,"请输入 1 至 80 字的项目名称");
    p.name=name;
    await saveProjects(projects);
    return {ok:true,project:p};
  },
  "POST /api/projects": async (body) => {
    const raw = String(body.path || "").trim();
    if (!raw) throw new HttpError(400, "请填写项目路径");
    const abs = path.resolve(raw.startsWith("~") ? path.join(os.homedir(), raw.slice(1)) : raw);
    let st;
    try { st = await fsp.stat(abs); } catch { throw new HttpError(400, "路径不存在：" + abs); }
    if (!st.isDirectory()) throw new HttpError(400, "不是目录：" + abs);
    const projects = await loadProjects();
    let proj = projects.find((p) => path.resolve(p.path) === abs);
    if (!proj) {
      proj = { id: projectIdFor(abs), name: String(body.name || "").trim() || path.basename(abs) || abs, path: abs, createdAt: new Date().toISOString() };
      projects.push(proj);
      await saveProjects(projects);
    }
    return { ok: true, project: proj, projects };
  },
  "POST /api/projects/remove": async (body) => {
    const projects = await loadProjects();
    const id = String(body.id || "");
    const next = projects.filter((p) => p.id !== id);
    if (next.length === 0) throw new HttpError(400, "至少保留一个项目");
    if(next.length===projects.length)throw new HttpError(404,"项目不存在");
    if([...workers.values()].some(w=>w.projectId===id))
      throw new HttpError(409,"项目还有打开的会话，请先关闭会话再移除");
    await saveProjects(next);
    return { ok: true, projects: next };
  },

  "GET /api/overview": async (_body, url) => getOverview(url.searchParams.get("projectId") || ""),

  "GET /api/thread/bootstrap": async (_body, url) => {
    const w = getWorker(url.searchParams.get("thread"));
    return getBootstrap(w);
  },
  "GET /api/thread/status": async (_body, url) => {
    const w = getWorker(url.searchParams.get("thread"));
    await ensureWorkerReady(w);
    const [state, stats, levels] = await Promise.all([
      workerRpcData(w, "get_state", {}, 10000).catch(() => null),
      workerRpcData(w, "get_session_stats", {}, 15000).catch(() => null),
      workerRpcData(w, "get_available_thinking_levels", {}, 10000).catch(() => ({ levels: [] })),
    ]);
    if (state) applyState(w, state);
    return { meta: publicWorkerMeta(w), state, stats, thinkingLevels: levels?.levels || [], planMode: w.planMode };
  },

  "POST /api/threads": async (body) => {
    const proj = await getProject(body.projectId);
    const mode = body.mode === "worktree" ? "worktree" : "local";
    let cwd = proj.path;
    let branch = null;
    let worktreePath = null;
    if (mode === "worktree") {
      const info = await gitInfo(proj.path);
      if (!info) throw new HttpError(400, "该项目不是 git 仓库，无法创建 Worktree");
      const head = await git(info.root, ["rev-parse", "--verify", "HEAD"], { timeout: 10000 });
      if (!head.ok) throw new HttpError(400, "仓库还没有任何提交，请先提交一次再创建 Worktree");
      const slug = "wt-" + new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14) + "-" + crypto.randomBytes(2).toString("hex");
      branch = "pi-web/" + slug;
      worktreePath = path.join(WORKTREES_ROOT, proj.id, slug);
      await fsp.mkdir(path.dirname(worktreePath), { recursive: true });
      const r = await git(info.root, ["worktree", "add", "-b", branch, worktreePath], { timeout: 30000 });
      if (!r.ok) throw new HttpError(400, "创建 worktree 失败：" + (r.stderr || r.stdout).trim().slice(0, 500));
      const reg = await loadWorktrees();
      reg.push({ projectId: proj.id, branch, path: worktreePath, createdAt: new Date().toISOString() });
      await saveWorktrees(reg);
      cwd = worktreePath;
    }
    const w = createWorker({ projectId: proj.id, cwd, mode, branch, worktreePath });
    try {
      await ensureWorkerReady(w);
    } catch (e) {
      killWorker(w, "start-failed");
      throw new HttpError(500, "启动 pi 失败：" + e.message);
    }
    return { ok: true, thread: publicWorkerMeta(w) };
  },

  "POST /api/threads/open": async (body) => {
    let proj = await getProject(body.projectId);
    const raw = String(body.sessionPath || "");
    const sp = path.resolve(raw);
    if (!isValidSessionPath(sp)) throw new HttpError(400, "非法的会话路径");
    let realSp;
    try { realSp = await fsp.realpath(sp); } catch { throw new HttpError(404, "会话文件不存在"); }
    const realSessionsRoot = await fsp.realpath(SESSIONS_ROOT).catch(() => path.resolve(SESSIONS_ROOT));
    assertInside(realSessionsRoot, realSp, "非法的会话路径");
    if (!realSp.endsWith(".jsonl")) throw new HttpError(400, "非法的会话路径");
    const existing = await findWorkerBySession(sp);
    if (existing) {
      await ensureWorkerReady(existing).catch(() => {});
      return { ok: true, thread: publicWorkerMeta(existing), reused: true };
    }
    const header = await readSessionHeader(realSp);
    let cwd = proj.path;
    const allProjects = await loadProjects();
    const wts = await loadWorktrees();
    if (header?.cwd && fs.existsSync(header.cwd)) {
      const candidateReal = await fsp.realpath(header.cwd).catch(() => null);
      let allowed = false;
      const roots = [...allProjects.map((p) => ({ p: p.path, projectId: p.id, wt: null })), ...wts.map((x) => ({ p: x.path, projectId: x.projectId, wt: x }))];
      let owner = null;
      for (const r of roots) {
        const rootReal = await fsp.realpath(r.p).catch(() => null);
        if (!rootReal || !candidateReal) continue;
        try {
          assertInside(rootReal, candidateReal);
          allowed = true;
          if (!owner || rootReal.length > owner.real.length) owner = { ...r, real: rootReal };
        } catch { /* not inside this root */ }
      }
      if (!allowed || !owner) throw new HttpError(400, "该会话所属目录不在已注册项目或 Worktree 内，已拒绝打开");
      cwd = path.resolve(header.cwd);
      proj = await getProject(owner.projectId);
    }
    const wt = wts.find((x) => path.resolve(x.path) === path.resolve(cwd));
    const mode = wt ? "worktree" : "local";
    const w = createWorker({ projectId: proj.id, cwd, mode, branch: wt?.branch || null, worktreePath: wt?.path || null, sessionPath: realSp });
    try {
      await ensureWorkerReady(w);
    } catch (e) {
      killWorker(w, "start-failed");
      throw new HttpError(500, "启动 pi 失败：" + e.message);
    }
    return { ok: true, thread: publicWorkerMeta(w) };
  },

  "POST /api/threads/close": async (body) => {
    const w = getWorker(body.threadId || body.thread);
    if(libraryModule.qa.isLibraryActiveForThread(w.id))throw new HttpError(409,"请先停止资料问答，再关闭会话");
    killWorker(w, "closed");
    return { ok: true };
  },

  "POST /api/threads/worktree/remove": async (body) => {
    const proj = await getProject(body.projectId);
    const target = path.resolve(String(body.worktreePath || ""));
    const reg = await loadWorktrees();
    const rec = reg.find((x) => x.projectId === proj.id && path.resolve(x.path) === target);
    if (!target.startsWith(path.resolve(WORKTREES_ROOT) + path.sep)) throw new HttpError(400, "非法的 Worktree 路径");
    for (const w of [...workers.values()]) {
      if (path.resolve(w.cwd) === target) killWorker(w, "worktree-removed");
    }
    const info = await gitInfo(proj.path);
    if (info) {
      await git(info.root, ["worktree", "remove", "--force", target], { timeout: 30000 });
      await git(info.root, ["worktree", "prune"], { timeout: 15000 });
      if (rec?.branch) await git(info.root, ["branch", "-D", rec.branch], { timeout: 15000 });
    }
    await fsp.rm(target, { recursive: true, force: true });
    await saveWorktrees(reg.filter((x) => !(x.projectId === proj.id && path.resolve(x.path) === target)));
    return { ok: true };
  },

  "POST /api/thread/prompt": async (body) => {
    const w = getWorker(body.thread);
    await ensureWorkerReady(w);
    const message = typeof body.message === "string" ? body.message : "";
    const trimmedMsg = message.trim();
    const images = Array.isArray(body.images) ? body.images : [];
    if (!message.trim() && images.length === 0) throw new HttpError(400, "消息不能为空");
    const isSlash = trimmedMsg.startsWith("/") && !trimmedMsg.startsWith("/skill:");

    // 服务端强制模式互斥：资料问答运行时不并发启动普通任务，连接和查阅不锁定会话
    if (!isSlash && libraryModule.qa?.isLibraryActiveForThread?.(w.id)) {
      throw new HttpError(409, "请先等待本次资料问答完成，或停止后再发送", "LIBRARY_SESSION_ACTIVE");
    }

    let reference="";
    if(body.memories?.length){
      if(trimmedMsg.startsWith("/")||w.isStreaming||!w.memoryMarker)throw new HttpError(409,"请在空闲会话的普通消息中使用记忆");
      const state=await workerRpcData(w,"get_state",{},8000);
      if(state.isStreaming||!state.model?.id||body.recipient!==state.model.provider+"::"+state.model.id)
        throw new HttpError(409,"会话或接收模型已变化，请重新核对记忆");
      try{reference=memoryContext(await memories.resolve(w.projectId,body.memories))}
      catch(e){throw new HttpError(409,e.message)}
    }
    const settings = await loadSettings();
    const effRestate = effectiveSettingsForProject(settings, w.projectId).restateConfirm;
    if (effRestate && !isSlash) {
      const okToken = consumeRestateToken(String(body.restateToken || ""), { threadId: w.id, message: approvalText(trimmedMsg,body.memories), scope: "thread" });
      if (!okToken) throw new HttpError(409, "复述确认模式已开启：请先确认复述后再执行", "RESTATE_REQUIRED");
      void logExperiment({ type: "thread_restate_confirmed", threadId: w.id, projectId: w.projectId, message: trimmedMsg });
    }
    const cleanImages = [];
    for (const img of images.slice(0, 8)) {
      if (!img || typeof img.data !== "string" || typeof img.mimeType !== "string") continue;
      if (!img.mimeType.startsWith("image/")) continue;
      cleanImages.push({ type: "image", data: img.data, mimeType: img.mimeType });
    }
    const args = { message:reference?w.memoryMarker+JSON.stringify({message:trimmedMsg,reference}):message };
    if (cleanImages.length) args.images = cleanImages;
    // 始终携带 streamingBehavior：pi 在非流式时会忽略它；避免 get_state 与 prompt 之间状态变化导致未传参报错（TOCTOU）
    if(!reference)args.streamingBehavior = body.behavior === "followUp" ? "followUp" : "steer";
    const rec = await workerRpc(w, "prompt", args, 30000);
    if (!rec.success) return { ok: false, error: rec.error || "发送失败" };
    return { ok: true, disposition: rec.data?.disposition || null, suggestion:!trimmedMsg.startsWith("/")?suggestMemory(trimmedMsg):"" };
  },

  "POST /api/thread/restate": async (body, _url, _req, res) => {
    const w = getWorker(body.thread);
    await ensureWorkerReady(w);
    const message = typeof body.message === "string" ? body.message.trim() : "";
    if (!message) throw new HttpError(400, "消息不能为空");
    if (message.length > 8000) throw new HttpError(400, "消息过长，请精简后再试");
    const state = await workerRpcData(w, "get_state", {}, 8000).catch(() => null);
    if (state) applyState(w, state);
    const model = state?.model || w.meta.model;
    if (!model || !model.provider || !model.id) throw new HttpError(409, "当前会话没有可用模型，请先选择模型");
    const imageCount = Math.max(0, Math.min(8, Number(body.imageCount) || 0));

    // 浏览器取消复述（AbortController 关闭连接）或服务端连接断开时，立即中止后台模型子进程
    const ac = new AbortController();
    const onResClose = () => { if (res && !res.writableEnded) ac.abort(); };
    if (res) res.on("close", onResClose);
    const t0 = Date.now();
    try {
      const r = await runRestate({ piBin: PI_BIN, provider: model.provider, modelId: model.id, message, imageCount, signal: ac.signal });
      void logExperiment({
        type: "thread_restate_generated", threadId: w.id, projectId: w.projectId, message,
        restatement: r.ok ? r.text : undefined, ok: !!r.ok,
        error: r.error || undefined, cancelled: !!r.cancelled || !res?.writableEnded,
        model: { provider: model.provider, id: model.id }, durationMs: Date.now() - t0,
      });
      if (!r.ok) throw new HttpError(502, r.error || "复述生成失败", r.cancelled ? "CANCELLED" : undefined);
      const restateToken = issueRestateToken({ threadId: w.id, message:approvalText(message,body.memories), scope: "thread" });
      return { ok: true, restatement: r.text, restateToken, model: { provider: model.provider, id: model.id, name: model.name || model.id } };
    } finally {
      if (res) res.off("close", onResClose);
    }
  },

  "POST /api/thread/abort": async (body) => {
    const w = getWorker(body.thread);
    const cleared = await workerRpc(w, "clear_queue", {}, 5000).catch(() => null);
    const rec = await workerRpc(w, "abort", {}, 30000);
    return { ok: rec.success, error: rec.error, cleared: cleared?.success ? cleared.data : null };
  },

  "POST /api/thread/model": async (body) => {
    const w = getWorker(body.thread);
    await ensureWorkerReady(w);
    const rec = await workerRpc(w, "set_model", { provider: String(body.provider || ""), modelId: String(body.modelId || "") }, 15000);
    if (!rec.success) return { ok: false, error: rec.error };
    if (body.thinkingLevel) await workerRpc(w, "set_thinking_level", { level: body.thinkingLevel }, 5000).catch(() => {});
    await refreshWorkerMeta(w);
    return { ok: true };
  },

  "POST /api/thread/thinking": async (body) => {
    const w = getWorker(body.thread);
    await ensureWorkerReady(w);
    const rec = await workerRpc(w, "set_thinking_level", { level: String(body.level || "") }, 10000);
    if (!rec.success) return { ok: false, error: rec.error };
    await refreshWorkerMeta(w);
    return { ok: true };
  },

  "POST /api/thread/plan": async (body) => {
    const w = getWorker(body.thread);
    await ensureWorkerReady(w);
    const enabled = !!body.enabled;
    if (w.planMode === enabled) return { ok: true, planMode: w.planMode };
    const rec = await workerRpc(w, "prompt", { message: enabled ? "/plan on" : "/plan off" }, 10000);
    if (!rec.success) return { ok: false, error: rec.error || "Plan 切换失败" };
    if (rec.data?.disposition !== "handled") {
      return { ok: false, error: "扩展命令未被执行（pi-web-kit 扩展可能未加载）" };
    }
    for (let i = 0; i < 30 && w.planMode !== enabled; i++) await sleep(50);
    return { ok: true, planMode: w.planMode };
  },

  "POST /api/thread/plan/approve": async (body) => {
    const w = getWorker(body.thread);
    await ensureWorkerReady(w);
    if (libraryModule.qa?.isLibraryActiveForThread?.(w.id)) {
      throw new HttpError(409, "请等待本次资料问答完成后再执行计划", "LIBRARY_SESSION_ACTIVE");
    }
    if (w.planMode) {
      const off = await workerRpc(w, "prompt", { message: "/plan off" }, 10000);
      if (off.success) {
        for (let i = 0; i < 30 && w.planMode; i++) await sleep(50);
      }
    }
    const args = { message: "计划已批准，请按上面的计划开始执行。", streamingBehavior: "steer" };
    const rec = await workerRpc(w, "prompt", args, 30000);
    if (!rec.success) return { ok: false, error: rec.error || "发送失败" };
    return { ok: true, planMode: w.planMode, disposition: rec.data?.disposition || null };
  },

  "POST /api/thread/rename": async (body) => {
    const w = getWorker(body.thread);
    await ensureWorkerReady(w);
    const name = String(body.name || "").trim();
    if (!name) throw new HttpError(400, "名称不能为空");
    const rec = await workerRpc(w, "set_session_name", { name }, 10000);
    if (!rec.success) return { ok: false, error: rec.error };
    await refreshWorkerMeta(w);
    return { ok: true, meta: publicWorkerMeta(w) };
  },

  "POST /api/thread/compact": async (body) => {
    const w = getWorker(body.thread);
    await ensureWorkerReady(w);
    const args = {};
    if (typeof body.customInstructions === "string" && body.customInstructions.trim()) {
      args.customInstructions = body.customInstructions.trim();
    }
    const rec = await workerRpc(w, "compact", args, 180000);
    if (!rec.success) return { ok: false, error: rec.error || "压缩失败" };
    await refreshWorkerMeta(w);
    return { ok: true, data: rec.data };
  },

  "POST /api/thread/export": async (body) => {
    const w = getWorker(body.thread);
    await ensureWorkerReady(w);
    await fsp.mkdir(EXPORTS_DIR, { recursive: true });
    const name = `session-${w.id}-${Date.now()}.html`;
    const out = path.join(EXPORTS_DIR, name);
    const data = await workerRpcData(w, "export_html", { outputPath: out }, 30000);
    return { ok: true, path: data?.path || out, name, url: "/api/export-file?name=" + encodeURIComponent(name) };
  },

  "GET /api/thread/tree": async (_body, url) => {
    const w = getWorker(url.searchParams.get("thread"));
    await ensureWorkerReady(w);
    const data = await workerRpcData(w, "get_tree", {}, 15000);
    return { tree: data?.tree || [], leafId: data?.leafId || null };
  },

  "POST /api/thread/fork": async (body) => {
    const w = getWorker(body.thread);
    await ensureWorkerReady(w);
    const rec = await workerRpc(w, "fork", { entryId: String(body.entryId || "") }, 30000);
    if (!rec.success) return { ok: false, error: rec.error || "分叉失败" };
    if (rec.data?.cancelled) return { ok: false, error: "分叉被取消" };
    await refreshWorkerMeta(w);
    return { ok: true, text: rec.data?.text || "", meta: publicWorkerMeta(w) };
  },

  "POST /api/thread/clone": async (body) => {
    const w = getWorker(body.thread);
    await ensureWorkerReady(w);
    const rec = await workerRpc(w, "clone", {}, 30000);
    if (!rec.success) return { ok: false, error: rec.error || "克隆失败" };
    if (rec.data?.cancelled) return { ok: false, error: "克隆被取消" };
    await refreshWorkerMeta(w);
    return { ok: true, meta: publicWorkerMeta(w) };
  },

  "POST /api/thread/bash": async (body) => {
    const w = getWorker(body.thread);
    await ensureWorkerReady(w);
    return threadBash(w, body.command);
  },
  "POST /api/thread/bash/abort": async (body) => {
    const w = getWorker(body.thread);
    const rec = await workerRpc(w, "abort_bash", {}, 10000);
    return rec.success ? { ok: true } : { ok: false, error: rec.error };
  },

  "POST /api/thread/extension-ui-response": async (body) => {
    const w = getWorker(body.thread);
    if (!body || typeof body.id !== "string") throw new HttpError(400, "缺少 id");
    const tracked = w.pendingUi ? w.pendingUi.has(body.id) : null;
    if (w.pendingUi) w.pendingUi.delete(body.id);
    if (w.uiTimers) {
      const t = w.uiTimers.get(body.id);
      if (t) clearTimeout(t);
      w.uiTimers.delete(body.id);
    }
    w.pendingDialogs = w.pendingUi ? w.pendingUi.size : Math.max(0, (w.pendingDialogs || 0) - 1);
    if (!w.proc || w.proc.exitCode !== null) return { ok: false, gone: true, error: "线程已退出，该审批已失效" };
    // 已被其他标签页回答或已超时的弹窗：幂等返回，不再向 pi 重复写入响应
    if (tracked === false) return { ok: true, alreadyResolved: true };
    const out = { type: "extension_ui_response", id: body.id };
    if ("value" in body) out.value = body.value;
    if ("confirmed" in body) out.confirmed = !!body.confirmed;
    if (body.cancelled) out.cancelled = true;
    w.proc.stdin.write(JSON.stringify(out) + "\n");
    return { ok: true };
  },

  "GET /api/files": async (_body, url) => {
    const rootInfo = await resolveRoot(url.searchParams);
    return listFilesDir(rootInfo, url.searchParams.get("path") || "");
  },
  "GET /api/file": async (_body, url) => {
    const rootInfo = await resolveRoot(url.searchParams);
    return readWorkspaceFile(rootInfo, url.searchParams.get("path") || "");
  },
  "GET /api/files/search": async (_body, url) => {
    const rootInfo = await resolveRoot(url.searchParams);
    const names = url.searchParams.get("names") === "1";
    return searchWorkspaceFiles(rootInfo, url.searchParams.get("q") || "", { namesOnly: names, allowEmpty: names });
  },

  "GET /api/git/status": async (_body, url) => {
    const rootInfo = await resolveRoot(url.searchParams);
    return gitStatus(rootInfo.cwd);
  },
  "GET /api/git/diff": async (_body, url) => {
    const rootInfo = await resolveRoot(url.searchParams);
    const info = await gitInfo(rootInfo.cwd);
    if (!info) throw new HttpError(400, "不是 git 仓库");
    const rel = normalizeRel(url.searchParams.get("path") || "");
    if (rel) {
      const target = path.resolve(info.root, rel);
      assertInside(info.root, target, "非法文件路径");
      if (target === path.resolve(info.root)) throw new HttpError(400, "非法文件路径");
    }
    const staged = url.searchParams.get("staged") === "1";
    let diffText = "";
    if (rel) {
      diffText = await diffForPath(info.root, rel, staged);
    } else {
      const r = await git(info.root, ["-c", "core.quotepath=false", "diff", "--no-color", "--no-ext-diff", "-U3", ...(staged ? ["--cached"] : [])], { timeout: 30000 });
      diffText = r.stdout;
    }
    return { isGit: true, root: info.root, path: rel, staged, files: parseUnifiedDiff(diffText) };
  },
  "POST /api/git/hunk": async (body) => {
    const rootInfo = await resolveRoot(postParams(body));
    return gitHunkAction(rootInfo.cwd, body);
  },
  "POST /api/git/file": async (body) => {
    const rootInfo = await resolveRoot(postParams(body));
    return gitFileAction(rootInfo.cwd, body.path, body.action);
  },
  "POST /api/git/commit": async (body) => {
    const rootInfo = await resolveRoot(postParams(body));
    const info = await gitInfo(rootInfo.cwd);
    if (!info) throw new HttpError(400, "不是 git 仓库");
    const message = String(body.message || "").trim();
    if (!message) throw new HttpError(400, "提交说明不能为空");
    if (body.all) {
      const a = await git(info.root, ["add", "-A"]);
      if (!a.ok) throw new HttpError(400, "暂存失败：" + (a.stderr || a.stdout).trim());
    }
    const r = await git(info.root, ["commit", "-m", message], { timeout: 60000 });
    if (!r.ok) {
      const out = ((r.stdout || "") + "\n" + (r.stderr || "")).trim();
      let msg = out || "提交失败";
      if (/Please tell me who you are|Author identity unknown|empty ident|user\.name|user\.email/i.test(out)) {
        msg = "Git 未配置提交身份，请先执行：git config user.name \"你的名字\" && git config user.email \"you@example.com\"\n\n" + out;
      }
      return { ok: false, error: msg };
    }
    return { ok: true, output: ((r.stdout || "") + (r.stderr || "")).trim(), status: await gitStatus(rootInfo.cwd) };
  },
  "POST /api/git/push": async (body) => {
    const rootInfo = await resolveRoot(postParams(body));
    const info = await gitInfo(rootInfo.cwd);
    if (!info) throw new HttpError(400, "不是 git 仓库");
    const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
    let r = await git(info.root, ["push"], { timeout: 90000, env });
    let out = ((r.stdout || "") + "\n" + (r.stderr || "")).trim();
    if (!r.ok && /no upstream|has no upstream|set-upstream|no upstream branch/i.test(out)) {
      r = await git(info.root, ["push", "-u", "origin", "HEAD"], { timeout: 90000, env });
      out = ((r.stdout || "") + "\n" + (r.stderr || "")).trim();
    }
    if (!r.ok) return { ok: false, error: out || "push 失败" };
    return { ok: true, output: out };
  },
  "POST /api/git/pr": async (body) => {
    const rootInfo = await resolveRoot(postParams(body));
    const info = await gitInfo(rootInfo.cwd);
    if (!info) throw new HttpError(400, "不是 git 仓库");
    const title = String(body.title || "").trim();
    const bd = String(body.body || "").trim();
    if (!title) throw new HttpError(400, "PR 标题不能为空");
    const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
    const r = await run("gh", ["pr", "create", "--title", title, "--body", bd || " "], { cwd: info.root, timeout: 90000, env });
    const out = ((r.stdout || "") + "\n" + (r.stderr || "")).trim();
    if (!r.ok) {
      if (r.code === -1) return { ok: false, error: "未找到 gh CLI，请先安装 GitHub CLI 并登录（gh auth login）。" };
      return { ok: false, error: out || "创建 PR 失败" };
    }
    return { ok: true, output: out };
  },
  "POST /api/git/init": async (body) => {
    const proj = await getProject(body.projectId);
    const r = await git(proj.path, ["init"], { timeout: 30000 });
    if (!r.ok) return { ok: false, error: (r.stderr || r.stdout || "git init 失败").trim() };
    return { ok: true, output: ((r.stdout || "") + (r.stderr || "")).trim(), status: await gitStatus(proj.path) };
  },

  "GET /api/blocks": async (_body,url)=>{
    const w=getWorker(url.searchParams.get("thread"));
    await ensureWorkerReady(w);
    const user=await mcpNames(AGENT_DIR);
    const project=await mcpNames(path.join(w.cwd,".pi"));
    return {tools:w.toolNames||[],user,project};
  },
  "POST /api/blocks/mcp": async body=>{
    await getProject(body.projectId);
    if(body.confirmed!==true||updatingMcp)throw new HttpError(409,"请确认操作，或等待上一项结束");
    updatingMcp=true;
    try{
      let args;
      try{args=mcpArgs(body,await mcpNames(AGENT_DIR))}
      catch(e){throw new HttpError(400,e.message)}
      const result=await run(PI_BIN,args,{cwd:os.homedir(),timeout:15000});
      if(!result.ok)throw new HttpError(400,"Pi 未能更新 MCP 配置，请检查名称和本机配置");
      metaCache.clear();
      return {ok:true};
    }finally{updatingMcp=false}
  },
  "GET /api/meta": async (_body, url) => readMeta(url.searchParams.get("projectId") || "", url.searchParams.get("fresh") === "1"),
  "POST /api/meta/install": async (body) => {
    const source = String(body.source || "").trim();
    if (!source || source.startsWith("-") || source.length > 500) throw new HttpError(400, "安装源不合法");
    if (!/^(npm:|git:|https?:\/\/|ssh:\/\/|\.{0,2}\/|~\/)/.test(source)) {
      throw new HttpError(400, "安装源需以 npm:、git:、https://、ssh://、./ 或 ~/ 开头");
    }
    const proj = await getProject(body.projectId);
    const args = ["install", source];
    if (body.local) args.push("-l", "-a");
    const r = await run(PI_BIN, args, { cwd: proj.path, timeout: 180000 }).catch((e) => ({ ok: false, stdout: "", stderr: e.message }));
    metaCache.delete(proj.path);
    const output = ((r.stdout || "") + "\n" + (r.stderr || "")).trim();
    return { ok: r.ok, output };
  },
  "POST /api/meta/remove": async (body) => {
    const source = String(body.source || "").trim();
    if (!source || source.startsWith("-") || source.length > 500) throw new HttpError(400, "安装源不合法");
    const proj = await getProject(body.projectId);
    const args = ["remove", source];
    if (body.local) args.push("-l", "-a");
    const r = await run(PI_BIN, args, { cwd: proj.path, timeout: 120000 }).catch((e) => ({ ok: false, stdout: "", stderr: e.message }));
    metaCache.delete(proj.path);
    const output = ((r.stdout || "") + "\n" + (r.stderr || "")).trim();
    return { ok: r.ok, output };
  },

  "GET /api/audit": async (_body, url) => {
    const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit") || 100) || 100));
    return readAudit(limit);
  },
  "GET /api/sysinfo": async () => ({
    ok: true,
    host: HOST,
    port: PORT,
    url: `http://${HOST}:${PORT}`,
    defaultCwd: DEFAULT_PROJECT_PATH,
    dataDir: DATA_DIR,
    settingsFile: SETTINGS_FILE,
    auditFile: AUDIT_FILE,
    experimentLogFile: EXPERIMENT_LOG_FILE,
    agentDir: AGENT_DIR,
    maxWorkers: MAX_WORKERS,
    node: process.version,
  }),
  "GET /api/experiment/log": async (_body, url) => {
    const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit") || 100) || 100));
    let text = "";
    try { text = await fsp.readFile(EXPERIMENT_LOG_FILE, "utf8"); } catch { return { entries: [] }; }
    const lines = text.trim() ? text.trim().split("\n").slice(-limit) : [];
    const entries = [];
    for (const line of lines.reverse()) {
      try { entries.push(JSON.parse(line)); } catch { /* ignore */ }
    }
    return { entries, file: EXPERIMENT_LOG_FILE };
  },
};

const WEB_MUTATING_ROUTES = new Set([
  "POST /api/git/hunk", "POST /api/git/file", "POST /api/git/commit", "POST /api/git/push", "POST /api/git/pr", "POST /api/git/init",
  "POST /api/meta/install", "POST /api/meta/remove", "POST /api/blocks/mcp",
  "POST /api/threads/worktree/remove", "POST /api/threads", "POST /api/thread/bash",
]);

async function assertWebMutationAllowed(routeKey, body, url) {
  if (!WEB_MUTATING_ROUTES.has(routeKey)) return;
  if (routeKey === "POST /api/threads" && body.mode !== "worktree") return;
  let projectId = body.projectId || url.searchParams.get("projectId") || null;
  if (body.thread) {
    const w = workers.get(String(body.thread));
    if (w) projectId = w.projectId;
  }
  const mode = await loadEffectiveApprovalMode(projectId);
  if (mode !== "readonly") return;
  if (routeKey === "POST /api/thread/bash") return;
  appendServerAudit({ tool: routeKey, detail: routeKey==="POST /api/blocks/mcp"?"MCP":JSON.stringify(body).slice(0, 500), decision: "block", reason: "readonly: Web 写操作拦截", mode, cwd: projectId });
  throw new HttpError(403, "当前为「只读」审批模式，禁止通过面板执行 Git/Worktree/扩展写操作");
}

function postParams(body) {
  const sp = new URLSearchParams();
  if (body.thread) sp.set("thread", String(body.thread));
  if (body.projectId) sp.set("projectId", String(body.projectId));
  if (body.cwd) sp.set("cwd", String(body.cwd));
  return sp;
}

async function serveExport(url, res) {
  const name = url.searchParams.get("name") || "";
  if (!/^[A-Za-z0-9._-]+\.html$/.test(name)) return json(res, 400, { error: "非法文件名" });
  const file = path.resolve(EXPORTS_DIR, name);
  if (!file.startsWith(path.resolve(EXPORTS_DIR) + path.sep)) return json(res, 400, { error: "非法文件名" });
  try {
    const data = await fsp.readFile(file);
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      // 沙箱化导出页面（opaque origin），即使会话内容包含脚本也无法携带工作台来源调用 API
      "Content-Security-Policy": "sandbox allow-scripts",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(data);
  } catch {
    json(res, 404, { error: "导出文件不存在" });
  }
}

function handleSSE(req, res) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no",
  });
  const pendingDialogs = [];
  for (const w of workers.values()) if (w.pendingUi) pendingDialogs.push(...w.pendingUi.values());
  res.write("data: " + JSON.stringify({ type: "hello", threads: [...workers.values()].map(publicWorkerMeta), pendingDialogs }) + "\n\n");
  sseClients.add(res);
  const timer = setInterval(() => {
    try { res.write(": ping\n\n"); } catch { /* ignore */ }
  }, 15000);
  req.on("close", () => {
    clearInterval(timer);
    sseClients.delete(res);
  });
}

const libraryModule = createLibraryModule({
  deliveries,memories,
  onActivity(threadId,running){
    const worker=workers.get(threadId);
    if(worker)broadcast({type:"qa_activity",threadId,running,activity:currentActivity(worker)});
  },
  getThreadContext: async (threadId) => {
    const w = getWorker(threadId);
    await ensureWorkerReady(w);
    const state = await workerRpcData(w, "get_state", {}, 8000);
    if (state) applyState(w, state);
    const model = state?.model || w.meta.model || null;
    return {
      threadId: w.id,
      projectId: w.projectId || "",
      sessionFile: state?.sessionFile || w.meta.sessionFile || null,
      streaming: !!(state?.isStreaming ?? w.isStreaming),
      model: model && model.provider && model.id ? { provider: model.provider, id: model.id, name: model.name || model.id } : null,
    };
  },
  getFlowDocContext: async (threadId) => {
    const w = getWorker(threadId);
    await ensureWorkerReady(w);
    const state = await workerRpcData(w, "get_state", {}, 8000).catch(() => null);
    if (state) applyState(w, state);
    const proj = await getProject(w.projectId);
    const msgs = await workerRpcData(w, "get_messages", {}, 20000).catch(() => ({ messages: [] }));
    const model = state?.model || w.meta.model || null;
    return {
      threadId: w.id,
      projectId: proj.id,
      projectName: proj.name || path.basename(proj.path || "") || "未命名项目",
      projectPath: proj.path || "",
      cwd: w.cwd,
      title: w.meta.title || w.meta.sessionName || "新会话",
      streaming: !!(state?.isStreaming ?? w.isStreaming),
      model: model && model.provider && model.id ? { provider: model.provider, id: model.id, name: model.name || model.id } : null,
      messages: Array.isArray(msgs?.messages) ? msgs.messages : [],
    };
  },
  restateEnforced: async (threadId) => {
    const w = threadId ? workers.get(String(threadId)) : null;
    const s = await loadSettings();
    return effectiveSettingsForProject(s, w ? w.projectId : null).restateConfirm;
  },
  onExperimentEvent: async (ev) => { await logExperiment(ev); },
});
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    // 全局来源校验（防 CSRF / DNS Rebinding）。EventSource 与导出页新窗口导航无法带自定义头，
    // 这两项靠回环 Host + 同源 Origin + Sec-Fetch-Site 防护（跨站网页的浏览器请求必带 cross-site/Origin）。
    const isHeaderlessSafeGet = req.method === "GET" && (url.pathname === "/api/events" || url.pathname === "/api/export-file");
    if (isHeaderlessSafeGet || !url.pathname.startsWith("/api/")) {
      checkSameOriginOrLocalNav(req);
    } else {
      checkApiCaller(req);
    }
    if (url.pathname.startsWith("/api/library/")) return await libraryModule.handle(req, res, url);
    if (req.method === "GET" && url.pathname === "/api/events") return handleSSE(req, res);
    if (req.method === "GET" && url.pathname === "/api/export-file") return serveExport(url, res);
    if (url.pathname.startsWith("/api/")) {
      const handler = routes[`${req.method} ${url.pathname}`];
      if (!handler) return json(res, 404, { error: "接口不存在" });
      const body = req.method === "POST" ? await readJson(req) : {};
      await assertWebMutationAllowed(`${req.method} ${url.pathname}`, body, url);
      const result = await handler(body, url, req, res);
      return json(res, 200, result);
    }
    if (req.method === "GET" || req.method === "HEAD") return serveStatic(url.pathname, res);
    return json(res, 405, { error: "方法不允许" });
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500;
    return json(res, status, { error: err?.message || String(err), ...(err?.code ? { code: err.code } : {}) });
  }
});

async function initDataDir() {
  await fsp.mkdir(DATA_DIR, { recursive: true });
  await fsp.mkdir(EXPORTS_DIR, { recursive: true });
  await deliveries.recover();
  if (!fs.existsSync(SETTINGS_FILE)) await writeJsonAtomic(SETTINGS_FILE, DEFAULT_SETTINGS);
  await loadProjects();
}

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) { process.exit(0); return; }
  shuttingDown = true;
  const workerProcs = [...workers.values()].map((w) => w.proc).filter((p) => p && p.exitCode === null);
  for (const p of workerProcs) {
    try { p.kill("SIGTERM"); } catch { /* ignore */ }
  }
  try { libraryModule.flow?.shutdown?.(); } catch { /* ignore */ }
  try { server.close(); } catch { /* ignore */ }
  for (const res of sseClients) { try { res.end(); } catch { /* ignore */ } }
  const workersGone = Promise.all(workerProcs.map((p) => new Promise((resolve) => {
    if (p.exitCode !== null || p.signalCode !== null) { resolve(); return; }
    p.once("exit", () => resolve());
  })));
  try {
    await Promise.race([
      Promise.all([
        workersGone,
        Promise.resolve(libraryModule.qa?.shutdown?.()).catch(() => {}),
      ]),
      sleep(2500),
    ]);
  } catch { /* ignore */ }
  for (const p of workerProcs) {
    if (p.exitCode === null && p.signalCode === null) { try { p.kill("SIGKILL"); } catch { /* ignore */ } }
  }
  process.exit(0);
}
process.on("SIGINT", () => { void shutdown(); });
process.on("SIGTERM", () => { void shutdown(); });

initDataDir().then(() => {
  server.listen(PORT, HOST, () => {
    console.log(`[pi-web v2] http://${HOST}:${PORT}  (default cwd: ${DEFAULT_PROJECT_PATH})`);
  });
}).catch((e) => {
  console.error("[pi-web] 初始化数据目录失败:", e.message);
  process.exit(1);
});
