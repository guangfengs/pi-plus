/**
 * pi-web-kit —— pi Web 工作台专用扩展（仅在 Web 服务通过 -e 显式加载时生效）。
 *
 * 提供：
 *  1. 审批门禁（approvalMode：readonly / ask / auto，读取 PI_WEB_SETTINGS 指向的 JSON）
 *  2. Plan 模式（/plan [on|off]，经 setStatus("pi-web-plan") 同步给 Web 端）
 *  3. update_plan 工具（结构化待办/计划，前端渲染计划面板）
 *  4. 审计日志（PI_WEB_AUDIT_LOG 指向的 JSONL）
 */
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { isSafeCommand, hardenSafeCommand } from "./command-safety.mjs";

const SETTINGS_FILE = process.env.PI_WEB_SETTINGS || "";
const AUDIT_FILE = process.env.PI_WEB_AUDIT_LOG || "";
const PLAN_STATUS_KEY = "pi-web-plan";
const APPROVAL_TIMEOUT_MS = 10 * 60 * 1000; // 审批弹窗 10 分钟无响应自动按拒绝处理，避免永久挂起 worker

// 纯读取类内置工具；powershell、MCP、扩展自定义工具不在此列
const READONLY_TOOLS = new Set(["read", "grep", "find", "ls"]);

type ApprovalMode = "readonly" | "ask" | "auto";

const APPROVAL_MODES = new Set<ApprovalMode>(["readonly", "ask", "auto"]);
let approvalModeCache: { mtimeMs: number; size: number; mode: ApprovalMode } | null = null;

function readApprovalMode(): ApprovalMode {
  try {
    if (SETTINGS_FILE) {
      const st = fs.statSync(SETTINGS_FILE);
      if (approvalModeCache && approvalModeCache.mtimeMs === st.mtimeMs && approvalModeCache.size === st.size) {
        return approvalModeCache.mode;
      }
      const obj = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8"));
      // 项目级覆盖优先：只对该项目线程生效，不影响其它项目
      const pid = process.env.PI_WEB_PROJECT_ID || "";
      const projMode = pid && obj.projectSettings && typeof obj.projectSettings[pid] === "object"
        ? obj.projectSettings[pid].approvalMode
        : undefined;
      const candidate = (APPROVAL_MODES.has(projMode) ? projMode : obj.approvalMode) as ApprovalMode;
      const mode: ApprovalMode = APPROVAL_MODES.has(candidate) ? candidate : "ask";
      approvalModeCache = { mtimeMs: st.mtimeMs, size: st.size, mode };
      return mode;
    }
  } catch { /* 文件不存在或损坏时回退 ask */ }
  return "ask";
}

const MAX_AUDIT_BYTES = 8 * 1024 * 1024;

function audit(entry: Record<string, unknown>): void {
  if (!AUDIT_FILE) return;
  try {
    try {
      if (fs.statSync(AUDIT_FILE).size > MAX_AUDIT_BYTES) {
        fs.rmSync(AUDIT_FILE + ".1", { force: true });
        fs.renameSync(AUDIT_FILE, AUDIT_FILE + ".1");
      }
    } catch { /* 首次写入尚无文件 */ }
    fs.appendFileSync(AUDIT_FILE, JSON.stringify(entry) + "\n", { encoding: "utf8", mode: 0o600 });
    try { fs.chmodSync(AUDIT_FILE, 0o600); } catch { /* ignore */ }
  } catch { /* 审计失败不阻塞工具调用 */ }
}

function summarize(toolName: string, input: any): string {
  try {
    if (toolName === "bash") return String(input?.command ?? "").slice(0, 2000);
    if (toolName === "write" || toolName === "edit" || toolName === "read") return String(input?.path ?? "");
    return JSON.stringify(input ?? {}).slice(0, 1000);
  } catch {
    return "";
  }
}

function paramsSafeReadonly(input: any): boolean {
  return input?.readonly !== false;
}

/** 与 pi write/edit 的路径解析保持一致：展开 ~ 与 file:// URL。 */
function normalizeInputPath(p: string): string | null {
  let s = String(p || "");
  if (!s) return null;
  if (s === "~") return os.homedir();
  if (s.startsWith("~/")) return path.join(os.homedir(), s.slice(2));
  if (/^file:\/\//i.test(s)) {
    try { return fileURLToPath(new URL(s)); } catch { return null; }
  }
  return s;
}

function realpathExisting(p: string): string {
  return fs.realpathSync(p);
}

/** 目标文件可能尚不存在：向上找最近存在的父目录做 realpath，再拼回剩余相对路径（避免目录内软链接逃逸）。 */
function realpathAllowMissing(p: string): string {
  try { return fs.realpathSync(p); } catch { /* 继续向上找 */ }
  const missing: string[] = [];
  let cur = p;
  for (let i = 0; i < 100; i++) {
    const parent = path.dirname(cur);
    if (parent === cur) return path.resolve(p);
    missing.push(path.basename(cur));
    try {
      const realParent = fs.realpathSync(parent);
      return path.resolve(realParent, ...missing.reverse());
    } catch {
      cur = parent;
    }
  }
  return path.resolve(p);
}

function isInside(root: string, p: string): boolean {
  const expanded = normalizeInputPath(p);
  if (!expanded) return false;
  let rootReal = path.resolve(root);
  try { rootReal = realpathExisting(rootReal); } catch { /* ignore */ }
  const abs = path.resolve(rootReal, expanded);
  const realAbs = realpathAllowMissing(abs);
  const rel = path.relative(rootReal, realAbs);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

/** 即使在项目目录内，写入 .pi/（扩展、settings）或 .git/（hooks、config）也必须人工审批，防自举执行代码。 */
function isSensitiveProjectWrite(cwd: string, target: string): boolean {
  const expanded = normalizeInputPath(target);
  if (!expanded) return true;
  let cwdReal = path.resolve(cwd);
  try { cwdReal = realpathExisting(cwdReal); } catch { /* ignore */ }
  const rel = path.relative(cwdReal, realpathAllowMissing(path.resolve(cwdReal, expanded)));
  const segs = rel.split(path.sep);
  return segs.some((s) => s === ".pi" || s === ".git");
}

function getUiSelectOpts(ctx: ExtensionContext): { signal?: AbortSignal; timeout: number } {
  let signal: AbortSignal | undefined;
  try { signal = ctx.signal ?? undefined; } catch { /* ctx 已失效时不传 signal */ }
  return { signal, timeout: APPROVAL_TIMEOUT_MS };
}

/**
 * pi 的 SessionManager 对“还不含 user/assistant 消息”的会话延迟到发送下一条消息时才落盘
 *（见 pi session-manager 的 _hasConversation/_persist）。从第一条用户消息“之前”分叉时，
 * 新分支不含任何对话消息，于是会话文件不存在，导致分叉后立即导出/克隆失败。
 * 这里在 pi 完成 fork/clone（session_start reason === "fork"）后立即写出会话文件，
 * 并把 SessionManager 的内部 flushed 标记置为 true，保证之后发消息走追加而不是再次创建文件。
 */
function persistForkedSession(ctx: ExtensionContext): void {
  try {
    const sm: any = (ctx as any).sessionManager;
    if (!sm || typeof sm.getSessionFile !== "function" || typeof sm._rewriteFile !== "function") return;
    const file = sm.getSessionFile();
    if (!file || fs.existsSync(file)) return;
    sm._rewriteFile();
    sm.flushed = true;
  } catch {
    /* 落盘失败不阻塞分叉/克隆本身 */
  }
}

export default function piWebKit(pi: ExtensionAPI): void {
  // Strip the RPC envelope before Pi records the user's message. Context events
  // receive a per-request copy, so the reference is never added to session history.
  const marker = "pi-plus-context-" + randomUUID() + ":";
  let pending: { message:string; reference:string } | undefined;
  let reference = "";
  pi.on("input", async event => {
    pending = undefined;
    if (event.source !== "rpc" || !event.text.startsWith(marker)) return;
    const payload = JSON.parse(event.text.slice(marker.length));
    pending = payload;
    return { action:"transform", text:payload.message, images:event.images };
  });
  pi.on("before_agent_start",async event=>{
    reference = pending && event.messageType==="user" && pending.message===event.prompt ? pending.reference : "";
    pending = undefined;
  });
  pi.on("context",async event=>{
    if(!reference)return;
    const messages=event.messages.slice();
    const idx=messages.findLastIndex(m=>m.role==="user");
    const m=messages[idx];
    if(m?.role!=="user")return;
    const content=typeof m.content==="string"?[{type:"text" as const,text:m.content}]:m.content;
    messages[idx]={...m,content:[{type:"text",text:reference+"\n\n本次要求："},...content]};
    return {messages};
  });
  pi.on("agent_end",async()=>{reference="";pending=undefined});
  let planModeEnabled = false;
  let allowAllBash = false;
  let allowAllWritableSubagent = false;

  // ---------- Plan 模式 ----------
  function setPlanMode(enabled: boolean, ctx: ExtensionContext): void {
    planModeEnabled = enabled;
    ctx.ui.setStatus(PLAN_STATUS_KEY, enabled ? "on" : "off");
  }

  pi.on("session_start", async (event, ctx) => {
    reference="";pending=undefined;ctx.ui.setStatus("pi-web-memory",marker);
    // 会话切换/新建/fork 时重置 Plan；扩展 reload 触发 session_start 时保留当前 Plan 开关
    // Only share registered names with the local workbench, never credentials or tool input.
    const reportTools = () => {
      try {
        ctx.ui.setStatus("pi-web-tools", JSON.stringify(pi.getAllTools()
          .filter(t => t.exposure !== "hidden").map(t => t.name)));
      } catch { /* Older Pi versions may not expose a tool catalogue. */ }
    };
    reportTools();
    // Built-in MCP registers namespaces after other session_start handlers.
    setImmediate(() => {
      reportTools();
      for (const ns of pi.getPendingNamespaces?.() ?? []) ns.ready.then(reportTools,reportTools);
    });
    const reason = (event as any)?.reason;
    if (!reason || reason !== "reload") setPlanMode(false, ctx);
    // fork 与 clone 在 pi 内部都会触发 reason === "fork" 的 session_start：
    // 立即把分叉/克隆出的会话落盘，修复“发送下一条消息前无法导出/克隆”的问题
    if ((event as any)?.reason === "fork") persistForkedSession(ctx);
  });

  pi.registerCommand("plan", {
    description: "切换 Plan 模式（只读探索）：/plan on | /plan off | /plan",
    handler: async (args, ctx) => {
      const arg = String(args || "").trim().toLowerCase();
      let next: boolean;
      if (arg === "on" || arg === "true" || arg === "1") next = true;
      else if (arg === "off" || arg === "false" || arg === "0") next = false;
      else next = !planModeEnabled;
      setPlanMode(next, ctx);
      ctx.ui.notify(
        next
          ? "Plan 模式已开启：只读探索，禁止写入文件与执行非只读命令；请输出带编号步骤的 Plan。"
          : "Plan 模式已关闭：恢复完整工具能力。",
        next ? "warning" : "info",
      );
    },
  });

  // ---------- Plan 模式下的系统提示 ----------
  pi.on("before_agent_start", async (event) => {
    if (!planModeEnabled) return undefined;
    return {
      systemPrompt:
        event.systemPrompt +
        `

## Plan Mode（只读规划模式，当前已开启）
你现在处于只读规划模式：禁止修改任何文件（write/edit 会被拦截），只能执行只读命令（bash 仅允许白名单只读命令）。
请先充分探索代码库，然后用 update_plan 工具登记结构化步骤，并在最终回复中给出以 "Plan:" 开头的编号步骤清单（1. 2. 3. ...），每一步说明要改什么、为什么。不要假装已执行修改。
`,
    };
  });

  // ---------- update_plan 工具 ----------
  pi.registerTool({
    name: "update_plan",
    label: "Update Plan",
    description:
      "维护当前任务的步骤计划。用于多步骤任务或用户要求给出计划时，记录/更新每一步的状态（pending / in_progress / completed）。",
    promptSnippet: "Maintain a structured task plan (steps with pending/in_progress/completed)",
    promptGuidelines: [
      "Use update_plan to record and refresh a concise step plan for any multi-step task or when the user asks for a plan.",
      "Keep at most one step in_progress at a time, and mark steps completed as soon as they are done; keep step texts short and actionable.",
    ],
    parameters: Type.Object({
      explanation: Type.Optional(Type.String({ description: "本次更新计划的简短说明" })),
      plan: Type.Array(
        Type.Object({
          step: Type.String({ description: "步骤描述" }),
          status: StringEnum(["pending", "in_progress", "completed"] as const),
        }),
        { description: "完整的有序步骤列表" },
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      const plan = Array.isArray(params.plan) ? params.plan : [];
      const done = plan.filter((s: any) => s.status === "completed").length;
      const lines = plan.map(
        (s: any, i: number) => `${i + 1}. [${s.status === "completed" ? "x" : s.status === "in_progress" ? ">" : " "}] ${s.step}`,
      );
      return {
        content: [
          {
            type: "text",
            text: `计划已更新（${done}/${plan.length} 完成）\n${lines.join("\n")}`,
          },
        ],
        details: { plan, explanation: params.explanation ?? "" },
      };
    },
  });

  // ---------- 子代理工具（独立 pi 进程，不共享当前上下文） ----------
  pi.registerTool({
    name: "run_subagent",
    label: "Run Subagent",
    description:
      "启动一个独立的 pi 子代理进程来完成一个聚焦的子任务（不共享当前对话上下文），返回其最终文本答复。默认只读（read/grep/find/ls）；需要写权限时传 readonly=false（在询问/只读模式下会受审批限制）。",
    promptSnippet: "Run an isolated pi subagent for a self-contained subtask and return its final answer",
    promptGuidelines: [
      "Use run_subagent to delegate a self-contained research or analysis subtask to an isolated pi process; include all necessary context in task because the subagent cannot see this conversation.",
      "Prefer run_subagent with readonly=true (default) unless the subtask must modify files.",
    ],
    parameters: Type.Object({
      task: Type.String({ description: "完整、自包含的子任务描述（子代理看不到当前对话）" }),
      readonly: Type.Optional(Type.Boolean({ description: "是否只读（默认 true，仅 read/grep/find/ls；false 可读写和运行 bash）" })),
      model: Type.Optional(Type.String({ description: "可选：子代理使用的模型 ID（如 k3）" })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const task = String(params.task || "").trim();
      if (!task) return { content: [{ type: "text", text: "错误：task 不能为空" }], details: {} };
      const readonly = params.readonly !== false;
      const tools = readonly ? "read,grep,find,ls" : "read,bash,grep,find,ls,edit,write";
      // 不信任项目 .pi/（--no-approve），不加载任何自动发现扩展/MCP/技能，防止只读子代理被项目扩展执行代码；
      // task 通过 stdin 传入，避免 @ 开头被当作附件路径、/ 开头被当作斜杠命令或超长参数 E2BIG。
      const args = [
        "--print", "--no-session", "--no-approve",
        "--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-context-files",
        "--tools", tools,
      ];
      if (params.model) args.push("--model", String(params.model));
      const bin = process.env.PI_BIN || "pi";
      const result = await new Promise<{ code: number | null; signal: string | null; out: string; err: string; timedOut: boolean }>((resolve) => {
        let child: ReturnType<typeof spawn>;
        try {
          child = spawn(bin, args, {
            cwd: ctx.cwd,
            env: process.env,
            stdio: ["pipe", "pipe", "pipe"],
            detached: process.platform !== "win32",
          });
        } catch (e: any) {
          resolve({ code: -1, signal: null, out: "", err: e?.message || String(e), timedOut: false });
          return;
        }
        let out = "", err = "", timedOut = false, done = false, terminating = false, exited = false;
        let timer: ReturnType<typeof setTimeout> | null = null;
        let killTimer: ReturnType<typeof setTimeout> | null = null;
        let settleGuard: ReturnType<typeof setTimeout> | null = null;
        const signalGroup = (sig: NodeJS.Signals) => {
          if (exited) return;
          if (process.platform !== "win32" && child.pid) {
            try { process.kill(-child.pid, sig); return; } catch { /* 回退到单进程 */ }
          }
          try { child.kill(sig); } catch { /* ignore */ }
        };
        const cleanupListeners = () => {
          if (timer) clearTimeout(timer);
          if (killTimer) clearTimeout(killTimer);
          if (settleGuard) clearTimeout(settleGuard);
          if (signal) signal.removeEventListener("abort", onAbort);
        };
        const finish = (code: number | null, sig: string | null = null) => {
          if (done) return;
          done = true;
          cleanupListeners();
          resolve({ code, signal: sig, out, err, timedOut });
        };
        const terminate = () => {
          if (terminating || exited) return;
          terminating = true;
          signalGroup("SIGTERM");
          // 给 pi 优雅退出清理 detached bash 子进程的时间，超时后对整个进程组 SIGKILL
          killTimer = setTimeout(() => signalGroup("SIGKILL"), 3000);
          // 兜底保证 Promise 一定按时结束（即便孙进程持有 stdio 导致 close 迟迟不来）
          settleGuard = setTimeout(() => { signalGroup("SIGKILL"); finish(null, "SIGKILL"); }, 6000);
        };
        const onAbort = () => { terminate(); };
        timer = setTimeout(() => { timedOut = true; terminate(); }, 180000);
        if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener("abort", onAbort, { once: true }); }
        child.stdout?.setEncoding("utf8");
        child.stderr?.setEncoding("utf8");
        child.stdout?.on("data", (d: string) => { if (out.length < 200000) out = (out + d).slice(0, 200000); });
        child.stderr?.on("data", (d: string) => { if (err.length < 20000) err = (err + d).slice(0, 20000); });
        child.stdin?.on("error", () => { /* EPIPE 时由 close/exit 处理 */ });
        child.on("exit", (code, sig) => { exited = true; finish(code, sig); });
        child.on("error", (e: any) => { exited = true; err += "\n" + (e?.message || String(e)); finish(-1); });
        child.on("close", (code, sig) => { exited = true; finish(code, sig); });
        try { child.stdin?.end("请完成以下子任务：\n\n" + task); } catch { /* ignore */ }
      });
      const body = (result.out || "").trim();
      const errTail = (result.err || "").trim().slice(-1500);
      let text: string;
      if (result.timedOut) text = "子代理超时（180 秒）已终止。部分输出：\n" + body.slice(-4000);
      else if (result.signal) text = `子代理被信号 ${result.signal} 终止\n${body.slice(-4000)}${errTail ? "\n[stderr]\n" + errTail : ""}`.trim();
      else if (result.code !== 0) text = `子代理退出码 ${result.code}\n${body.slice(-4000)}${errTail ? "\n[stderr]\n" + errTail : ""}`.trim();
      else if (!body) text = "子代理未产生文本输出（可能只执行了工具而未给出最终文本答复）。";
      else text = body.length > 16000 ? body.slice(0, 16000) + "\n…（已截断）" : body;
      return { content: [{ type: "text", text }], details: { readonly, exitCode: result.code, timedOut: result.timedOut } };
    },
  });

  // ---------- 工具调用：Plan 拦截 + 审批门禁 + 审计 ----------
  pi.on("tool_call", async (event, ctx) => {
    const toolName = event.toolName;
    const input: any = event.input ?? {};
    const mode = readApprovalMode();
    let cwdAtStart = "";
    try { cwdAtStart = ctx.cwd; } catch { /* ignore */ }

    const record = (decision: string, reason?: string) => {
      try {
        audit({
          ts: new Date().toISOString(),
          tool: toolName,
          toolCallId: (event as any).toolCallId || undefined,
          detail: summarize(toolName, input),
          decision,
          reason: reason || undefined,
          mode,
          planMode: planModeEnabled,
          cwd: cwdAtStart,
        });
      } catch { /* ignore */ }
    };

    // update_plan 永远放行
    if (toolName === "update_plan") return undefined;

    // 子代理工具：只读/Plan 模式下强制只读；询问模式下可写子代理需审批
    if (toolName === "run_subagent") {
      if (planModeEnabled || mode === "readonly" || paramsSafeReadonly(input)) {
        const forced = !paramsSafeReadonly(input);
        if (forced) {
          try { input.readonly = true; } catch { /* ignore */ }
        }
        record("allow", forced ? "run_subagent: 模型请求 readonly=false，已强制改为只读" : "run_subagent: 只读");
        return undefined;
      }
      if (mode === "auto") {
        record("allow", "auto: run_subagent");
        return undefined;
      }
      if (allowAllWritableSubagent) {
        record("allow", "ask: 本会话已允许可写子代理");
        return undefined;
      }
      if (!ctx.hasUI) {
        record("block", "ask: run_subagent 可写但无 UI 可询问");
        return { block: true, reason: "可写子代理需要人工审批，但没有可用 UI；已拦截。可改用 readonly=true。" };
      }
      const taskPreview = String(input.task ?? "").slice(0, 600);
      const choice = await ctx.ui.select(
        `需要审批：启动可写子代理（readonly=false）\n\n${taskPreview}\n\n（10 分钟未操作将自动拒绝）`,
        ["允许一次", "本会话允许可写子代理", "拒绝"],
        getUiSelectOpts(ctx),
      );
      if (choice === "允许一次" || choice === "本会话允许可写子代理") {
        if (choice === "本会话允许可写子代理") allowAllWritableSubagent = true;
        record("ask-allow", `用户选择：${choice}`);
        return undefined;
      }
      record("ask-deny", choice ? `用户选择：${choice}` : "用户取消或超时");
      return { block: true, reason: "用户拒绝启动可写子代理（或审批超时）。" };
    }

    // 1) Plan 模式：只读（白名单放行，其余工具一律拦截）
    if (planModeEnabled) {
      if (toolName === "write" || toolName === "edit") {
        record("block", "plan-mode: 只读规划模式禁止写入");
        return {
          block: true,
          reason: "当前处于 Plan 模式（只读探索），已拦截文件写入。请先输出计划，等待用户批准并退出 Plan 模式后再执行。",
        };
      }
      if (toolName === "bash") {
        const command = String(input.command ?? "");
        if (!isSafeCommand(command)) {
          record("block", "plan-mode: 非只读命令");
          return {
            block: true,
            reason: `当前处于 Plan 模式（只读探索），仅允许只读白名单命令。已拦截：${command.slice(0, 200)}`,
          };
        }
      } else if (!READONLY_TOOLS.has(toolName)) {
        record("block", "plan-mode: 非只读白名单工具");
        return { block: true, reason: `当前处于 Plan 模式（只读探索），工具 ${toolName} 不在只读白名单内，已拦截。` };
      }
      if (toolName === "bash") input.command = hardenSafeCommand(String(input.command ?? ""));
      record("allow", "plan-mode-ok");
      return undefined;
    }

    // 2) auto：全部放行
    if (mode === "auto") {
      record("allow", "auto");
      return undefined;
    }

    // 3) readonly：白名单只读工具放行，写入/非只读 bash/其他工具拦截
    if (mode === "readonly") {
      if (toolName === "write" || toolName === "edit") {
        record("block", "readonly: 禁止写入");
        return { block: true, reason: "当前为「只读」审批模式，禁止修改文件。请让用户在顶栏切换到「询问」或「完全访问」。" };
      }
      if (toolName === "bash") {
        const command = String(input.command ?? "");
        if (!isSafeCommand(command)) {
          record("block", "readonly: 非只读命令");
          return { block: true, reason: `当前为「只读」审批模式，仅允许只读命令。已拦截：${command.slice(0, 200)}` };
        }
      } else if (!READONLY_TOOLS.has(toolName)) {
        record("block", "readonly: 非只读白名单工具");
        return { block: true, reason: `当前为「只读」审批模式，工具 ${toolName} 未列入只读白名单，已拦截。` };
      }
      if (toolName === "bash") input.command = hardenSafeCommand(String(input.command ?? ""));
      record("allow", "readonly-ok");
      return undefined;
    }

    // 4) ask（默认）
    if (toolName === "bash") {
      const command = String(input.command ?? "");
      if (isSafeCommand(command)) {
        input.command = hardenSafeCommand(command);
        record("allow", "ask: 只读命令直接放行");
        return undefined;
      }
      if (allowAllBash) {
        record("allow", "ask: 本会话已允许所有 bash");
        return undefined;
      }
      if (!ctx.hasUI) {
        record("block", "ask: 无 UI 可询问");
        return { block: true, reason: "需要人工审批，但当前没有可用的 UI；已拦截。" };
      }
      const choice = await ctx.ui.select(
        `需要审批：执行 bash 命令\n\n${command.length > 600 ? command.slice(0, 600) + "…" : command}\n\n（10 分钟未操作将自动拒绝）`,
        ["允许一次", "本会话允许所有 bash", "拒绝"],
        getUiSelectOpts(ctx),
      );
      if (choice === "允许一次" || choice === "本会话允许所有 bash") {
        if (choice === "本会话允许所有 bash") allowAllBash = true;
        record("ask-allow", `用户选择：${choice}`);
        return undefined;
      }
      record("ask-deny", choice ? `用户选择：${choice}` : "用户取消或超时");
      return { block: true, reason: "用户拒绝执行该 bash 命令（或审批超时）。" };
    }

    if (toolName === "write" || toolName === "edit") {
      const target = String(input.path ?? "");
      const sensitive = target ? isSensitiveProjectWrite(cwdAtStart, target) : false;
      if (target && !sensitive && isInside(cwdAtStart, target)) {
        record("allow", "ask: 项目目录内写入直接放行");
        return undefined;
      }
      if (!ctx.hasUI) {
        record("block", "ask: 需审批的写入无 UI 可询问");
        return { block: true, reason: "写入目录外或 .pi/.git 等敏感位置需要审批，但没有可用 UI；已拦截。" };
      }
      const choice = await ctx.ui.select(
        `需要审批：${sensitive ? "修改 .pi / .git 敏感配置文件" : "修改项目目录之外的文件"}\n\n${target}\n\n（10 分钟未操作将自动拒绝）`,
        ["允许一次", "拒绝"],
        getUiSelectOpts(ctx),
      );
      if (choice === "允许一次") {
        record("ask-allow", "用户允许敏感/目录外写入");
        return undefined;
      }
      record("ask-deny", choice ? `用户选择：${choice}` : "用户取消或超时");
      return { block: true, reason: "用户拒绝修改该文件（或审批超时）。" };
    }

    // 其他非只读白名单工具（如 powershell、MCP 写工具、扩展自定义工具）：默认询问，不再静默放行
    if (READONLY_TOOLS.has(toolName)) {
      record("allow", "ask: 只读工具放行");
      return undefined;
    }
    if (!ctx.hasUI) {
      record("block", "ask: 非只读工具无 UI 可询问");
      return { block: true, reason: `工具 ${toolName} 需要人工审批，但没有可用 UI；已拦截。` };
    }
    const otherChoice = await ctx.ui.select(
      `需要审批：调用工具 ${toolName}\n\n${summarize(toolName, input)}\n\n（10 分钟未操作将自动拒绝）`,
      ["允许一次", "拒绝"],
      getUiSelectOpts(ctx),
    );
    if (otherChoice === "允许一次") {
      record("ask-allow", `用户允许工具 ${toolName}`);
      return undefined;
    }
    record("ask-deny", otherChoice ? `用户选择：${otherChoice}` : "用户取消或超时");
    return { block: true, reason: `用户拒绝调用工具 ${toolName}（或审批超时）。` };
  });
}
