import {setupMemory} from "./memory-use.js";
import {deliveryCenter} from "./delivery-center.js";
import { bindNextStep } from "./next-step.js";
import { openBlocks } from "./blocks.js";
let refreshNextStep;
import { statistics } from "./statistics.js";
import {paintActivity,projectPage} from "./workspace.js";
let projectsView;
import { settingsPage } from "./preferences.js";
import {drawLandscape} from "./landscape.js";
/* pi-web v2 前端 —— 零依赖原生 JS */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const div = (cls) => { const d = document.createElement("div"); d.className = cls; return d; };
const h = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

const S = {
  projects: [],
  projectId: null,
  project: null,
  isGit: false,
  gitBranch: null,
  settings: { approvalMode: "ask", restateConfirm: false },
  threads: [],
  sessions: [],
  worktrees: [],
  activeThreadId: null,
  meta: null,
  stateInfo: null,
  stats: null,
  models: [],
  thinkingLevels: [],
  commands: [],
  messages: [],
  tools: new Map(),
  streaming: false,
  sending: false,
  planMode: false,
  plan: null,
  restate: null,
  assistantStream: null,
  autoScroll: true,
  connected: false,
  bootstrapped: false,
  images: [],
  rightPanelOpen: true,
  panelTab: "files",
  codeWrap: false,
  files: { path: "", entries: [], loading: false, file: null, fileLoading: false },
  git: { loading: false, status: null, selected: null, diff: null, loadingDiff: false, message: "", all: true, output: "", comments: {}, commentOpen: null },
  tree: { loading: false, data: null },
  sys: { loading: false, meta: null, audit: [], output: "", installSource: "", installLocal: false },
  terminal: { open: false, entries: [], history: [], histIdx: -1 },
  dialogs: [],
  modalOpen: false,
  ac: { open: false, kind: null, items: [], index: 0, start: 0, end: 0, loading: false },
  sidebarSearch: "",
};

/* ================= 基础工具 ================= */
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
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
function toolResultText(result) {
  if (!result) return "";
  if (typeof result === "string") return result;
  const content = result.content != null ? result.content : result;
  if (Array.isArray(content)) {
    return content.map((b) => (b && b.type === "text" ? b.text || "" : b && b.type === "image" ? "[图片]" : "")).join("");
  }
  if (typeof content === "string") return content;
  try { return JSON.stringify(content, null, 2); } catch { return String(content); }
}
function fmtTokens(n) {
  const num = Number(n || 0);
  if (num >= 1e6) return (num / 1e6).toFixed(1) + "M";
  if (num >= 1e3) return (num / 1e3).toFixed(1) + "K";
  return String(num);
}
function fmtSize(n) {
  if (n == null) return "";
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  return (n / 1024 / 1024).toFixed(1) + " MB";
}
function truncate(s, n) {
  s = String(s || "");
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}
function relativeTime(value) {
  if (!value) return "";
  const ts = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(ts)) return "";
  const diff = Math.max(0, Date.now() - ts);
  if (diff < 60e3) return "刚刚";
  if (diff < 3600e3) return Math.floor(diff / 60e3) + " 分钟前";
  if (diff < 86400e3) return Math.floor(diff / 3600e3) + " 小时前";
  const d = new Date(ts);
  const pad = (x) => String(x).padStart(2, "0");
  return pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes());
}
function fmtClock(value) {
  const d = new Date(value || Date.now());
  const pad = (x) => String(x).padStart(2, "0");
  return pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds());
}
function approvalLabel(mode) {
  return mode === "readonly" ? "只读（禁止写入与非只读命令）" : mode === "auto" ? "完全访问（不再逐次询问）" : "询问（危险操作弹窗确认）";
}

async function getJson(path) {
  const res = await fetch(path, { cache: "no-store", headers: { "x-pi-web-request": "1" } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
  return data;
}
async function post(path, body = {}, opts = {}) {
  const res = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-pi-web-request": "1" },
    body: JSON.stringify(body),
    ...(opts && opts.signal ? { signal: opts.signal } : {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error((data && data.error) || ("HTTP " + res.status));
    if (data && data.code) err.code = data.code;
    throw err;
  }
  return data;
}
function logExpEvent(type, extra = {}) {
  post("/api/experiment/event", {
    event: type,
    threadId: extra.threadId || S.activeThreadId || undefined,
    projectId: extra.projectId || S.projectId || undefined,
    data: extra.data || {},
  }).catch(() => {});
}
function rootParams(extra = {}) {
  const p = new URLSearchParams();
  if (S.activeThreadId) p.set("thread", S.activeThreadId);
  if (S.projectId) p.set("projectId", S.projectId);
  if (S.meta && S.meta.cwd) p.set("cwd", S.meta.cwd);
  for (const k of Object.keys(extra)) if (extra[k] != null) p.set(k, extra[k]);
  return p.toString();
}
function rootObj(extra = {}) {
  const o = { projectId: S.projectId };
  if (S.activeThreadId) o.thread = S.activeThreadId;
  if (S.meta && S.meta.cwd) o.cwd = S.meta.cwd;
  return Object.assign(o, extra);
}

function showToast(text, type = "") {
  const holder = $("#toasts");
  if (!holder) return;
  const t = h("div", "toast" + (type ? " " + type : ""), text == null ? "" : String(text));
  holder.appendChild(t);
  while (holder.children.length > 4) holder.removeChild(holder.firstChild);
  t.setAttribute("role",type==="error"?"alert":"status");
  const dismiss=()=>{clearTimeout(timer);window.piExit(t);};
  const timer=setTimeout(dismiss,type==="error"?7000:4200);
  t.addEventListener("click",dismiss,{once:true});
}
function setStatusText(text) { const el = $("#status-text"); if (el) el.textContent = text; }
function closeSidebarMobile() { $("#sidebar").classList.remove("open"); $("#sidebar-scrim").classList.remove("show"); }
async function copyText(text) {
  const s = String(text == null ? "" : text);
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) await navigator.clipboard.writeText(s);
    else {
      const ta = document.createElement("textarea");
      ta.value = s; ta.style.position = "fixed"; ta.style.opacity = "0";
      document.body.appendChild(ta); ta.select();
      document.execCommand("copy"); ta.remove();
    }
    showToast("已复制到剪贴板", "ok");
    return true;
  } catch (e) { showToast("复制失败：" + (e.message || e), "error"); return false; }
}

/* ================= Markdown 渲染 ================= */
function renderCodeBlock(b) {
  if (!b) return "";
  const cls = "code-block" + (S.codeWrap ? " wrap" : "");
  return '<div class="code-wrap-box"><pre class="' + cls + '" data-lang="' + escapeHtml(b.lang || "") + '"><code>' + escapeHtml(b.code || "") + "</code></pre>"
    + '<button type="button" class="code-copy" data-copy-code="' + escapeHtml(encodeURIComponent(b.code || "")) + '" aria-label="复制代码">复制</button></div>';
}
function isMdTableSep(s) {
  return /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(s);
}
function splitMdTableRow(s) {
  let t = String(s || "").trim();
  if (t.startsWith("|")) t = t.slice(1);
  if (t.endsWith("|")) t = t.slice(0, -1);
  const cells = [];
  let cur = "";
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (ch === "\\" && t[i + 1] === "|") { cur += "|"; i++; continue; }
    if (ch === "|") { cells.push(cur.trim()); cur = ""; continue; }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}
function isMdTableRow(s) {
  const t = String(s || "").trim();
  return !!t && t.includes("|") && !/^\u0002/.test(t);
}
function renderMarkdown(text) {
  const blocks = [];
  const inline = [];
  // 每次渲染使用随机控制字符前缀占位符，且最后一次单遍替换：
  // 用户正文里的 "@@B0@@" 等字面量不会碰撞，替换结果也不会被二次扫描。
  const nonce = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  const blockToken = (i) => "\u0002" + nonce + "B" + i + "\u0003";
  const inlineToken = (i) => "\u0002" + nonce + "I" + i + "\u0003";
  const blockOnlyRe = new RegExp("^\\u0002" + nonce + "B(\\d+)\\u0003$");
  const anyTokenRe = new RegExp("\\u0002" + nonce + "(B|I)(\\d+)\\u0003", "g");
  const BT = String.fromCharCode(96);
  const FENCE = BT + BT + BT;
  let src = String(text == null ? "" : text).replace(/\r\n/g, "\n");
  const fenceRe = new RegExp(FENCE + "([^" + BT + "\\n]*)\\n([\\s\\S]*?)" + FENCE, "g");
  src = src.replace(fenceRe, (m, lang, code) => { const i = blocks.length; blocks.push({ lang: lang.trim(), code }); return blockToken(i); });
  const openFenceRe = new RegExp(FENCE + "([^" + BT + "\\n]*)\\n([\\s\\S]*)$");
  src = src.replace(openFenceRe, (m, lang, code) => { const i = blocks.length; blocks.push({ lang: lang.trim(), code }); return blockToken(i); });
  let out = escapeHtml(src);
  const inlineRe = new RegExp(BT + "([^" + BT + "\\n]+)" + BT, "g");
  out = out.replace(inlineRe, (m, c) => { const i = inline.length; inline.push(c); return inlineToken(i); });
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (m, label, url) => '<a href="' + url + '" target="_blank" rel="noopener noreferrer">' + label + "</a>");
  out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  const lines = out.split("\n");
  const html = [];
  let inUl = false, inOl = false;
  const closeLists = () => { if (inUl) { html.push("</ul>"); inUl = false; } if (inOl) { html.push("</ol>"); inOl = false; } };
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    const trimmed = line.trim();
    const bt = trimmed.match(blockOnlyRe);
    if (bt) { closeLists(); html.push(renderCodeBlock(blocks[Number(bt[1])])); continue; }
    // GFM 风格表格：表头行 + 分隔行（--- | ---），单元格沿用已处理的内联 HTML
    if (isMdTableRow(line) && li + 1 < lines.length && isMdTableSep(lines[li + 1])) {
      const headCells = splitMdTableRow(line);
      const bodyRows = [];
      li += 2;
      while (li < lines.length && isMdTableRow(lines[li]) && lines[li].trim() !== "") { bodyRows.push(splitMdTableRow(lines[li])); li++; }
      li--;
      closeLists();
      let t = '<table class="md-table"><thead><tr>' + headCells.map((c) => "<th>" + c + "</th>").join("") + "</tr></thead><tbody>";
      for (const r of bodyRows) t += "<tr>" + r.map((c) => "<td>" + c + "</td>").join("") + "</tr>";
      t += "</tbody></table>";
      html.push(t);
      continue;
    }
    const hm = trimmed.match(/^(#{1,4})\s+(.*)$/);
    if (hm) { closeLists(); const level = Math.min(hm[1].length + 2, 6); html.push("<h" + level + ">" + hm[2] + "</h" + level + ">"); continue; }
    const um = line.match(/^\s*[-*]\s+(.*)$/);
    if (um) { if (inOl) { html.push("</ol>"); inOl = false; } if (!inUl) { html.push("<ul>"); inUl = true; } html.push("<li>" + um[1] + "</li>"); continue; }
    const om = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (om) { if (inUl) { html.push("</ul>"); inUl = false; } if (!inOl) { html.push("<ol>"); inOl = true; } html.push("<li>" + om[1] + "</li>"); continue; }
    closeLists();
    if (trimmed === "") html.push('<div class="md-line">&nbsp;</div>');
    else html.push('<div class="md-line">' + line + "</div>");
  }
  closeLists();
  out = html.join("");
  out = out.replace(anyTokenRe, (m, kind, i) => {
    if (kind === "B") return renderCodeBlock(blocks[Number(i)]);
    const c = inline[Number(i)];
    return c === undefined ? "" : "<code>" + c + "</code>";
  });
  return out;
}

/* ================= 侧栏 ================= */
function renderApprovalOverview() {
  const sec = $("#approval-section"), list = $("#approval-list"), count = $("#approval-count");
  if (!sec || !list) return;
  const dialogs = S.dialogs || [];
  sec.classList.toggle("hidden", dialogs.length === 0);
  if (count) count.textContent = String(dialogs.length);
  list.innerHTML = "";
  for (const d of dialogs) {
    const t = S.threads.find((x) => x.id === d.threadId);
    const item = div("approval-item");
    const head = div("approval-item-head");
    head.append(h("span", "badge amber", "待审批"), h("span", "approval-thread", (t && t.title) || d.threadId));
    item.append(head);
    item.append(h("div", "approval-title", truncate(d.title || d.method || "", 90)));
    const act = h("button", "btn tiny primary", d.threadId === S.activeThreadId ? "处理" : "去该线程处理");
    act.type = "button";
    act.addEventListener("click", () => { void handleApprovalFromList(d); });
    item.append(act);
    list.append(item);
  }
}
function renderSidebar() {
  $("#btn-new-worktree").classList.toggle("hidden",!S.isGit);
  $('.panel-tab[data-tab="changes"]').classList.toggle("hidden",!S.isGit);
  renderApprovalOverview();
  const ps = $("#project-select");
  if (ps) {
    ps.innerHTML = "";
    for (const p of S.projects) {
      const o = document.createElement("option");
      o.value = p.id; o.textContent = p.name; o.title = p.path;
      if (p.id === S.projectId) o.selected = true;
      ps.appendChild(o);
    }
  }
  const cwdEl = $("#cwd-label");
  if (cwdEl) cwdEl.textContent = (S.meta && S.meta.cwd) || (S.project && S.project.path) || "—";

  if (cwdEl) cwdEl.title = cwdEl.textContent;
  ps.disabled=S.projects.length<2;
  const query = S.sidebarSearch.trim().toLowerCase();
  const matches = s => (s.title || "新会话").toLowerCase().includes(query);
  const ts = $("#thread-section"), tl = $("#thread-list");
  if (ts && tl) {
    const live = (S.threads || []).filter(matches);
    ts.classList.toggle("hidden", live.length === 0);
    tl.innerHTML = "";
    for (const t of live) {
      const item = document.createElement("button");
      item.type = "button";
      item.className = "session-item" + (t.id === S.activeThreadId ? " active" : "");
      item.title = t.id + " · " + t.cwd;
      const title = div("session-title");
      const dot = document.createElement("span");
      dot.className = "thread-dot" + (t.streaming ? " busy" : t.planMode ? " plan" : "");
      item.dataset.thread=t.id;
      title.append(dot,h("span","thread-name",t.title||"新会话"));
      const sub = div("session-sub");
      const mode = h("span", "badge" + (t.mode === "worktree" ? " cyan" : ""), t.mode === "worktree" ? "Worktree" : "本地");
      sub.append(mode);

      if (t.planMode) sub.append(h("span", null, "Plan"));
      if (S.dialogs.some((d) => d.threadId === t.id)) sub.append(h("span", "badge amber", "待审批"));
      const close = document.createElement("button");
      close.type = "button"; close.className = "session-close"; close.textContent = "×"; close.title = "关闭会话";
      close.addEventListener("click", (e) => { e.stopPropagation(); closeThread(t.id); });
      item.append(title, sub, close);
      paintActivity(item,t,S.dialogs.some(d=>d.threadId===t.id),qaThreads.has(t.id));
      item.addEventListener("click", () => { switchThread(t.id); closeSidebarMobile(); });
      tl.appendChild(item);
    }
  }

  const sl = $("#session-list");
  if (sl) {
    sl.innerHTML = "";
    const open = new Set(S.threads.map(t => t.id));
    const list = S.sessions.filter(s => !open.has(s.threadId) && matches(s));
    if (!list.length) {
      const d = div("session-empty");
      d.textContent = query ? "没有匹配的历史会话" : "暂无其他历史会话";
      sl.appendChild(d);
    }
    for (const s of list) {
      const item = document.createElement("button");
      item.type = "button";
      const isActive = !!(s.threadId && s.threadId === S.activeThreadId);
      item.className = "session-item" + (isActive ? " active" : "");
      item.title = s.path;
      const title = div("session-title"); title.innerHTML = '<svg class="ico chat" aria-hidden="true" viewBox="0 0 24 24"><path d="M3 17V6q0-2 2-2h14q2 0 2 2v10q0 2-2 2H8l-5 3z"/></svg>'; title.append(s.title || "新会话");
      const sub = div("session-sub");
      sub.append(h("span", null, relativeTime(s.updatedAt || s.mtime)), h("span", null, (s.messageCount || 0) + " 条消息"));
      if (s.isWorktree) sub.append(h("span", "badge cyan", s.branch ? "🌿 " + String(s.branch).replace(/^pi-web\//, "") : "Worktree"));
      if (s.running) sub.append(h("span", "badge amber", "运行中"));
      item.append(title, sub);
      item.addEventListener("click", () => openSession(s));
      sl.appendChild(item);
    }
  }

  const ws = $("#worktree-section"), wl = $("#worktree-list");
  if (ws && wl) {
    const wts = S.worktrees || [];
    ws.classList.toggle("hidden", wts.length === 0);
    wl.innerHTML = "";
    for (const wt of wts) {
      const d = div("worktree-item");
      d.append(h("div", "wt-branch", "🌿 " + wt.branch));
      const p = h("div", "muted", wt.path); p.style.fontSize = "10.5px"; p.style.wordBreak = "break-all"; p.title = wt.path;
      const acts = div("wt-actions");
      const rm = h("button", "btn tiny danger", "移除 Worktree");
      rm.type = "button";
      rm.addEventListener("click", () => removeWorktree(wt));
      acts.append(rm);
      d.append(p, acts);
      wl.appendChild(d);
    }
  }

  const ok = S.connected && (!S.meta || S.meta.status === "ready");
  $("#conn-dot").className = "dot " + (S.connected ? (ok ? "ok" : "") : "err");
  $("#conn-text").textContent = !S.connected ? "连接中…" : S.meta && S.meta.status !== "ready" ? "线程启动中…" : "已连接";
}

/* ================= 顶栏 ================= */
function renderTopbar() {
  const title = $("#thread-title");
  title.textContent = S.meta ? (S.meta.title || "新会话") : (S.activeThreadId ? "新会话" : "未选择线程");
  title.title = (S.meta && S.meta.sessionFile) || "";
  const badge = $("#thread-badge");
  if (S.meta && (S.streaming||S.meta.mode==="worktree"||S.planMode)) {
    badge.classList.remove("hidden");
    const parts = [S.meta.mode === "worktree" ? "Worktree" : "本地"];
    if (S.meta.mode === "worktree" && S.meta.branch) parts.push(String(S.meta.branch).replace(/^pi-web\//, ""));
    let cls = "badge";
    if (S.streaming) { parts.push("运行中"); cls += " amber"; }
    else if (S.planMode) { parts.push("Plan"); cls += " cyan"; }
    badge.className = cls;
    badge.textContent = parts.join(" · ");
  } else badge.classList.add("hidden");

  const ms = $("#model-select");
  ms.innerHTML = "";
  if (!S.models.length) {
    const o = document.createElement("option"); o.value = ""; o.textContent = S.activeThreadId ? "（无可用模型）" : "—";
    ms.append(o); ms.disabled = true;
  } else {
    ms.disabled = false;
    const cur = S.stateInfo && S.stateInfo.model;
    for (const m of S.models) {
      const o = document.createElement("option");
      o.value = m.provider + "::" + m.id; o.textContent = m.name || m.id; o.title = m.provider + " / " + m.id;
      if (cur && cur.provider === m.provider && (cur.id === m.id || cur.model === m.id)) o.selected = true;
      ms.append(o);
    }
  }

  const ts = $("#thinking-select");
  ts.innerHTML = "";
  const currentId=S.stateInfo?.model?.id||"";
  const forced=/^(glm-5\.[34]|minimax-m4|minimax-m3\.1-flash)(?:-|$)/i.test(currentId);
  const levels=(S.thinkingLevels||[]).filter(l=>!forced||l!=="off");
  ts.closest("label").classList.toggle("hidden",levels.length<2);
  if (!levels.length) {
    const o = document.createElement("option"); o.value = ""; o.textContent = "—";
    ts.append(o); ts.disabled = true;
  } else {
    ts.disabled = false;
    for (const lv of levels) {
      const o = document.createElement("option"); o.value = lv; o.textContent = ({off:"关闭思考",minimal:"极低",low:"低",medium:"中",high:"高",xhigh:"极高"})[lv] || lv;
      if (S.stateInfo && S.stateInfo.thinkingLevel === lv) o.selected = true;
      ts.append(o);
    }
  }

  const pb = $("#btn-plan");
  pb.classList.toggle("active", !!S.planMode);
  pb.setAttribute("aria-pressed",String(!!S.planMode));
  pb.textContent = S.planMode ? "计划已开启" : "计划模式";
  pb.disabled = !S.activeThreadId;

  $("#approval-select").value = S.settings.approvalMode || "ask";

  const cu = S.stats && S.stats.contextUsage;
  $("#ctx-pill").textContent = cu && cu.percent != null
    ? "上下文 " + Number(cu.percent).toFixed(1) + "% · " + fmtTokens(cu.tokens) + "/" + fmtTokens(cu.contextWindow)
    : "上下文 —";
  $("#cost-pill").textContent = typeof (S.stats && S.stats.cost) === "number" ? "$" + S.stats.cost.toFixed(4) : "$0";

  $("#ctx-pill").hidden=cu?.percent==null;
  $("#cost-pill").hidden=!S.stats?.cost;
  const trBtn = $("#more-menu button[data-action=\"toggle-restate\"]");
  if (trBtn) trBtn.textContent = "复述确认：" + (S.settings.restateConfirm ? "开" : "关");
}

/* ================= Plan 面板 ================= */
function renderPlanUI() {
  const panel = $("#plan-panel");
  if (!panel) return;
  const plan = S.plan;
  const show = !!(plan && plan.steps && plan.steps.length) || S.planMode;
  panel.classList.toggle("hidden", !show);
  if (!show) { panel.innerHTML = ""; return; }
  panel.classList.toggle("plan-off", !S.planMode);
  panel.innerHTML = "";
  const head = div("plan-head");
  head.append(h("span", "plan-title", S.planMode ? "计划模式（只读探索）" : "任务计划"));
  if (plan && plan.steps && plan.steps.length) {
    const done = plan.steps.filter((x) => x.status === "completed").length;
    head.append(h("span", "plan-context", done + "/" + plan.steps.length + " 已完成" + (plan.explanation ? " · " + truncate(plan.explanation, 90) : "")));
    if (S.planMode) {
      const btn = h("button", "btn primary small", "批准并执行");
      btn.type = "button"; btn.id = "btn-plan-approve";
      btn.addEventListener("click", approvePlan);
      head.append(btn);
    }
  }
  panel.appendChild(head);
  if (plan && plan.steps && plan.steps.length) {
    const ol = document.createElement("ol");
    ol.className = "plan-steps";
    for (const st of plan.steps) {
      const li = document.createElement("li");
      li.className = "plan-step " + (st.status || "pending");
      const icon = h("span", "st", st.status === "completed" ? "✓" : st.status === "in_progress" ? "▶" : "○");
      li.append(icon, h("span", "plan-text", st.step || ""));
      ol.append(li);
    }
    if (!S.planMode && plan.steps.every(st => st.status === "completed")) {
      const toggle = h("button","link-btn","展开");
      ol.classList.add("hidden");
      toggle.onclick = () => { toggle.textContent = ol.classList.toggle("hidden") ? "展开" : "收起"; };
      head.append(toggle);
    }
    panel.appendChild(ol);
  } else if (S.planMode) {
    panel.append(h("div", "plan-empty", "pi 正在只读探索，完成后会给出步骤计划。你也可以在顶栏关闭计划模式。"));
  }
}
async function approvePlan() {
  if (!S.activeThreadId) return;
  try {
    const r = await post("/api/thread/plan/approve", { thread: S.activeThreadId });
    if (!r.ok) { showToast(r.error || "发送失败", "error"); return; }
    S.planMode = !!r.planMode;
    renderPlanUI(); renderTopbar();
    setStatusText("pi 正在工作…");
  } catch (e) { showToast(e.message, "error"); }
}

/* ================= 消息渲染 ================= */
function ensureTool(id) {
  if (!S.tools.has(id)) S.tools.set(id, { name: "", args: null, running: false, partialText: "", resultText: undefined, isError: false, durationMs: undefined });
  return S.tools.get(id);
}
function summarizeArgs(name, args) {
  if (!args || typeof args !== "object") return "";
  if (name === "bash") return String(args.command || "").slice(0, 140);
  if (name === "read" || name === "write" || name === "edit") return String(args.path || "");
  if (name === "update_plan") return (Array.isArray(args.plan) ? args.plan.length : 0) + " 个步骤";
  if (name === "run_subagent") return String(args.task || "").slice(0, 100);
  let s = "";
  try { s = JSON.stringify(args); } catch { s = String(args); }
  return s === "{}" ? "" : s.slice(0, 140);
}
function renderToolCard(block, msg) {
  const id = block.id || "";
  const t = ensureTool(id);
  const name = t.name || block.name || "tool";
  const args = t.args && Object.keys(t.args).length ? t.args : (block.arguments || {});
  const running = !!t.running;
  const hasResult = t.resultText !== undefined;
  const isError = !!t.isError;
  const d = document.createElement("details");
  d.className = "tool-card" + (isError ? " error" : "");
  const sm = document.createElement("summary");
  sm.append(h("span", "tool-badge", name));
  sm.append(h("span", "tool-arg", summarizeArgs(name, args) || (block._raw || "")));
  let stateText = running ? "运行中…" : isError ? "失败" : hasResult ? "完成" : (msg._streaming ? "准备中…" : "无结果");
  if (!running && t.durationMs != null) stateText += " · " + (t.durationMs < 1000 ? t.durationMs + "ms" : (t.durationMs / 1000).toFixed(1) + "s");
  sm.append(h("span", "tool-state", stateText));
  const body = div("tool-body");
  body.append(h("div", "tool-label", "参数"));
  const pre1 = h("pre", "tool-pre");
  let argText = "";
  try { argText = JSON.stringify(args, null, 2); } catch { argText = String(args); }
  pre1.textContent = argText && argText !== "{}" ? argText : (block._raw || "（无参数）");
  body.append(pre1);
  const outText = running ? (t.partialText || "") : (hasResult ? t.resultText : "");
  if (running || (hasResult && outText)) {
    body.append(h("div", "tool-label", "输出"));
    const pre2 = h("pre", "tool-pre");
    pre2.textContent = outText || "（等待输出…）";
    body.append(pre2);
  }
  d.append(sm, body);
  return d;
}
function renderAssistantMeta(msg) {
  if (msg._streaming) return null;
  const parts = [];
  if (msg.model) parts.push(msg.model);
  const u = msg.usage;
  if (u) {
    if (u.totalTokens) parts.push(fmtTokens(u.input || 0) + " 入 / " + fmtTokens(u.output || 0) + " 出");
    if (u.cost && u.cost.total) parts.push("$" + Number(u.cost.total).toFixed(4));
  }
  if (msg.durationMs != null) parts.push((msg.durationMs / 1000).toFixed(1) + "s");
  if (msg.stopReason === "length") parts.push("输出达到上限");
  if (!parts.length) return null;
  const meta = div("msg-meta");
  for (const p of parts) meta.append(h("span", null, p));
  return meta;
}
function renderUserImages(content) {
  if (!Array.isArray(content)) return null;
  const imgs = content.filter((b) => b && b.type === "image" && b.data);
  if (!imgs.length) return null;
  const wrap = div("user-images");
  for (const b of imgs) {
    const img = document.createElement("img");
    img.src = "data:" + (b.mimeType || "image/png") + ";base64," + b.data;
    img.alt = "图片";
    wrap.append(img);
  }
  return wrap;
}
function renderMessage(msg) {
  const el = document.createElement("div");
  if (msg.role === "bashExecution") {
    // 终端命令是独立条目，不渲染成 AI 助手气泡
    el.className = "msg bash-term";
    const card = div("bash-term-card");
    card.append(h("div", "bash-term-cmd", "$ " + (msg.command || "")));
    const det = document.createElement("details");
    det.className = "bash-term-details";
    det.append(h("summary", null, "查看输出" + (msg.exitCode != null ? "（exit " + msg.exitCode + "）" : "")));
    det.append(h("pre", "bash-term-out", msg.output || "（无输出）"));
    card.append(det);
    const meta = "终端命令" + (msg.excludeFromContext ? " · 不进入模型上下文" : "") + (msg.cancelled ? " · 已中止" : "") + (msg.truncated ? " · 输出已截断" : "");
    card.append(h("div", "bash-term-meta", meta));
    el.append(card);
    return el;
  }
  if (msg.role === "user") {
    el.className = "msg user";
    const bubble = div("user-bubble");
    let text = "";
    if (Array.isArray(msg.content)) text = msg.content.filter((b) => b && b.type === "text").map((b) => b.text || "").join("");
    else text = String(msg.content || "");
    if (text) bubble.append(h("div", "user-text", text));
    const imgs = renderUserImages(msg.content);
    if (imgs) bubble.append(imgs);
    if (!bubble.childNodes.length) bubble.append(h("div", "user-text", "（空消息）"));
    el.append(bubble);
    return el;
  }
  if (msg.role === "assistant") {
    el.className = "msg assistant";
    el.append(h("div", "avatar assistant-avatar", "π"));
    const body = div("assistant-body");
    const blocks = Array.isArray(msg.content) ? msg.content : [];
    let hasVisible = false;
    for (const b of blocks) {
      if (!b) continue;
      if (b.type === "text" && b.text) {
        hasVisible = true;
        const md = div("md"); md.innerHTML = renderMarkdown(b.text); body.append(md);
      } else if (b.type === "thinking") {
        const txt = b.thinking || (b.redacted ? "（加密思考内容，不可见）" : "");
        if (txt) {
          hasVisible = true;
          const det = document.createElement("details");
          det.className = "thinking";
          det.append(h("summary", null, msg._streaming ? "思考中…" : "思考过程"));
          det.append(h("div", "thinking-text", txt));
          body.append(det);
        }
      } else if (b.type === "toolCall") {
        hasVisible = true;
        body.append(renderToolCard(b, msg));
      }
    }
    if (msg._streaming && !hasVisible) {
      const typing = div("typing");
      typing.innerHTML = "<span></span><span></span><span></span>";
      body.append(typing);
    }
    if (msg.stopReason === "error" && msg.errorMessage) body.append(h("div", "error-box", "出错：" + msg.errorMessage));
    else if (msg.stopReason === "aborted") body.append(h("div", "error-box aborted", "已中止"));
    const meta = renderAssistantMeta(msg);
    if (meta) body.append(meta);
    el.append(body);
    return el;
  }
  el.className = "msg assistant";
  el.append(h("div", "avatar assistant-avatar", "·"));
  const body = div("assistant-body");
  const md = div("md");
  const txt = extractText(msg.content) || (msg.role === "bashExecution" ? "终端：" + (msg.command || "") + "\n" + (msg.output || "") : JSON.stringify(msg, null, 2));
  md.innerHTML = renderMarkdown(txt);
  body.append(md);
  el.append(body);
  return el;
}
function buildEmptyState() {
  const wrap = div("empty-state");
  const art = document.createElement("canvas");
  art.width = 320;
  art.height = 74;
  art.setAttribute("aria-hidden","true");
  drawLandscape(art);
  wrap.classList.add("welcome");
  wrap.append(art, h("div", "empty-title", "今天想做点什么？"));
  return wrap;
}
function appendMessageNode(msg) {
  if (bulkReplaying) return; // bootstrap 重放排队事件时只改数据，最后统一 renderMessages 一次
  const holder = $("#messages");
  const empty = holder.querySelector(".empty-state");
  if (empty) empty.remove();
  const el = renderMessage(msg);
  msg._el = el;
  holder.appendChild(el);
  maybeAutoScroll();
}
function renderMessages() {
  const holder = $("#messages");
  holder.innerHTML = "";
  if (!S.activeThreadId) {
    const wrap = div("empty-state");
    wrap.append(h("div", "empty-logo", "π"), h("div", "empty-title", "没有打开的会话"));
    wrap.append(h("div", "empty-sub", "请从左侧选择历史会话，或点击「＋ 新会话」开始。"));
    holder.appendChild(wrap);
    return;
  }
  if (!S.messages.length) { holder.appendChild(buildEmptyState()); return; }
  const fragment = document.createDocumentFragment();
  for (const m of S.messages) { m._el = renderMessage(m); fragment.append(m._el); }
  holder.append(fragment);
  window.__piPlusLibrary?.renderChat?.();
  holder.scrollTop = holder.scrollHeight;
}
const dirtyMessages = new Set();
let rafPending = false;
let bulkReplaying = false;
let activeBootLoad = null;
const BOOT_QUEUED_TYPES = new Set([
  "agent_start", "agent_settled",
  "message_start", "message_update", "message_end",
  "tool_execution_start", "tool_execution_update", "tool_execution_end",
]);
function scheduleRefresh(msg) {
  dirtyMessages.add(msg);
  if (rafPending) return;
  rafPending = true;
  requestAnimationFrame(() => {
    rafPending = false;
    const list = Array.from(dirtyMessages); dirtyMessages.clear();
    for (const m of list) {
      if (!S.messages.includes(m)) continue;
      if (m._el) {
        const el = renderMessage(m);
        // 保留用户手动展开的 thinking / 工具卡片 open 状态，避免流式输出时自动合上
        const prevOpen = Array.from(m._el.querySelectorAll("details")).map((d) => d.open);
        if (prevOpen.some(Boolean)) Array.from(el.querySelectorAll("details")).forEach((d, i) => { if (prevOpen[i]) d.open = true; });
        m._el.replaceWith(el);
        m._el = el;
      } else appendMessageNode(m);
    }
    maybeAutoScroll();
  });
}
function scrollToBottom() { const holder = $("#messages"); if (holder) holder.scrollTop = holder.scrollHeight; }
function maybeAutoScroll() { if (!S.autoScroll) return; const holder = $("#messages"); if (holder) holder.scrollTop = holder.scrollHeight; }
function refreshAssistantForTool(toolCallId) {
  for (let i = S.messages.length - 1; i >= 0; i--) {
    const m = S.messages[i];
    if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
    if (m.content.some((b) => b && b.type === "toolCall" && b.id === toolCallId)) { scheduleRefresh(m); return; }
  }
  if (S.assistantStream) scheduleRefresh(S.assistantStream);
}

/* ================= 消息事件处理 ================= */
function ingestMessages(raw, streaming = false) {
  S.tools = new Map();
  S.assistantStream = null;
  const list = [];
  for (const m of raw || []) {
    if (!m || m.role === "system") continue;
    if (m.role === "toolResult") {
      const t = ensureTool(m.toolCallId);
      t.name = m.toolName || t.name;
      t.resultText = toolResultText({ content: m.content });
      t.isError = !!m.isError;
      if (m.durationMs != null) t.durationMs = m.durationMs;
      t.running = false;
      continue;
    }
    if (m.role === "assistant" && Array.isArray(m.content)) {
      for (const b of m.content) {
        if (b && b.type === "toolCall") {
          const t = ensureTool(b.id);
          t.name = b.name || t.name;
          t.args = b.arguments;
        }
      }
    }
    list.push(Object.assign({}, m, { _streaming: false }));
  }
  // 若线程仍在流式运行：最后一条尚未结束（无 stopReason）的 assistant 消息就是当前正在流式的消息
  if (streaming) {
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i];
      if (m.role === "assistant") {
        if (!m.stopReason) { m._streaming = true; S.assistantStream = m; }
        break;
      }
    }
  }
  S.messages = list;
}
function onMessageStart(m) {
  if (!m || m.role === "system") return;
  if (m.role === "assistant") {
    const existing = S.messages.slice().reverse().find((x) => x.role === "assistant" && x.timestamp === m.timestamp);
    if (existing) { existing._streaming = true; S.assistantStream = existing; return; }
    const obj = Object.assign({}, m, { content: Array.isArray(m.content) ? m.content.slice() : [], _streaming: true });
    S.messages.push(obj);
    S.assistantStream = obj;
    appendMessageNode(obj);
  } else if (m.role === "user") {
    const existing = S.messages.slice().reverse().find((x) => x.role === "user" && x.timestamp === m.timestamp);
    if (existing) return;
    const obj = Object.assign({}, m);
    S.messages.push(obj);
    appendMessageNode(obj);
  } else if (m.role === "toolResult") {
    onToolResultMessage(m);
  } else {
    const obj = Object.assign({}, m);
    S.messages.push(obj);
    appendMessageNode(obj);
  }
}
function onMessageUpdate(ev) {
  const ame = ev.assistantMessageEvent;
  if (!ame) return;
  let msg = S.assistantStream;
  if (!msg) msg = S.messages.slice().reverse().find((x) => x.role === "assistant" && x._streaming);
  if (!msg) return;
  const ci = ame.contentIndex == null ? 0 : ame.contentIndex;
  if (!Array.isArray(msg.content)) msg.content = [];
  const ensure = (block) => { if (!msg.content[ci]) msg.content[ci] = block; return msg.content[ci]; };
  switch (ame.type) {
    case "text_start": ensure({ type: "text", text: "" }); break;
    case "text_delta": ensure({ type: "text", text: "" }).text += ame.delta || ""; break;
    case "text_end": ensure({ type: "text", text: "" }).text = ame.content != null ? ame.content : ((msg.content[ci] && msg.content[ci].text) || ""); break;
    case "thinking_start": ensure({ type: "thinking", thinking: "" }); break;
    case "thinking_delta": ensure({ type: "thinking", thinking: "" }).thinking += ame.delta || ""; break;
    case "thinking_end": ensure({ type: "thinking", thinking: "" }).thinking = ame.content != null ? ame.content : ((msg.content[ci] && msg.content[ci].thinking) || ""); break;
    case "toolcall_start":
      msg.content[ci] = { type: "toolCall", id: ame.id || "", name: ame.toolName || "", arguments: {}, _raw: "" };
      break;
    case "toolcall_delta": {
      const blk = ensure({ type: "toolCall", id: ame.id || "", name: ame.toolName || "", arguments: {}, _raw: "" });
      blk._raw = (blk._raw || "") + (ame.delta || "");
      try { blk.arguments = JSON.parse(blk._raw); } catch {}
      break;
    }
    case "toolcall_end":
      if (ame.toolCall) msg.content[ci] = Object.assign({}, ame.toolCall);
      break;
    default: break;
  }
  scheduleRefresh(msg);
}
function onMessageEnd(m) {
  if (!m || m.role === "system") return;
  if (m.role === "toolResult") { onToolResultMessage(m); return; }
  if (m.role === "user") {
    const existing = S.messages.slice().reverse().find((x) => x.role === "user" && x.timestamp === m.timestamp);
    if (existing) { Object.assign(existing, m); scheduleRefresh(existing); }
    else { const obj = Object.assign({}, m); S.messages.push(obj); appendMessageNode(obj); }
    return;
  }
  if (m.role === "assistant") {
    let msg = S.assistantStream;
    if (!msg) msg = S.messages.slice().reverse().find((x) => x.role === "assistant" && x._streaming);
    if (msg) {
      Object.assign(msg, m, { _streaming: false });
      S.assistantStream = null;
      scheduleRefresh(msg);
    } else {
      const existing = S.messages.slice().reverse().find((x) => x.role === "assistant" && x.timestamp === m.timestamp);
      if (existing) { Object.assign(existing, m, { _streaming: false }); scheduleRefresh(existing); }
      else { const obj = Object.assign({}, m, { _streaming: false }); S.messages.push(obj); appendMessageNode(obj); }
    }
    return;
  }
  const obj = Object.assign({}, m);
  S.messages.push(obj);
  appendMessageNode(obj);
}
function onToolResultMessage(m) {
  const t = ensureTool(m.toolCallId);
  t.name = m.toolName || t.name;
  t.resultText = toolResultText({ content: m.content });
  t.isError = !!m.isError;
  if (m.durationMs != null) t.durationMs = m.durationMs;
  t.running = false;
  refreshAssistantForTool(m.toolCallId);
}
function onToolStart(ev) {
  const t = ensureTool(ev.toolCallId);
  t.running = true; t.name = ev.toolName; t.args = ev.args;
  t.partialText = ""; t.resultText = undefined; t.isError = false; t.durationMs = undefined;
  if (ev.toolName === "update_plan" && ev.args && Array.isArray(ev.args.plan)) {
    S.plan = { explanation: ev.args.explanation || "", steps: ev.args.plan };
    renderPlanUI();
  }
  refreshAssistantForTool(ev.toolCallId);
}
function onToolUpdate(ev) {
  const t = ensureTool(ev.toolCallId);
  t.running = true;
  if (ev.args) t.args = ev.args;
  const txt = toolResultText(ev.partialResult);
  if (txt) t.partialText = txt;
  refreshAssistantForTool(ev.toolCallId);
}
function onToolEnd(ev) {
  const t = ensureTool(ev.toolCallId);
  t.running = false; t.name = ev.toolName || t.name;
  t.isError = !!ev.isError;
  if (ev.durationMs != null) t.durationMs = ev.durationMs;
  t.resultText = toolResultText(ev.result);
  t.partialText = "";
  refreshAssistantForTool(ev.toolCallId);
}
function derivePlanFromMessages() {
  for (let i = S.messages.length - 1; i >= 0; i--) {
    const m = S.messages[i];
    if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
    for (let j = m.content.length - 1; j >= 0; j--) {
      const b = m.content[j];
      if (b && b.type === "toolCall" && b.name === "update_plan" && b.arguments && Array.isArray(b.arguments.plan)) {
        return { explanation: b.arguments.explanation || "", steps: b.arguments.plan };
      }
    }
  }
  return null;
}
function renderQueueHint(ev) {
  const el = $("#queue-hint");
  if (!el) return;
  const parts = [];
  if (ev.steering && ev.steering.length) parts.push("待引导 " + ev.steering.length + " 条：" + String(ev.steering[0]).slice(0, 40));
  if (ev.followUp && ev.followUp.length) parts.push("待后续 " + ev.followUp.length + " 条：" + String(ev.followUp[0]).slice(0, 40));
  if (parts.length) { el.textContent = parts.join(" · "); el.classList.remove("hidden"); }
  else el.classList.add("hidden");
}

/* ================= 输入区 / 附件 / 自动补全 ================= */
function autoGrow() {
  refreshNextStep?.();
  const el = $("#input");
  if (!el) return;
  el.style.height = "auto";
  el.style.height = Math.min(el.scrollHeight, 190) + "px";
}
function updateComposer() {
  window.piMemory?.sync();
  refreshNextStep?.();
  const send = $("#btn-send"), stop = $("#btn-stop");
  if (!send || !stop) return;
  const busy = S.streaming || !!window.__piPlusLibrary?.running();
  send.classList.toggle("hidden", busy);
  stop.classList.toggle("hidden", !busy);
  send.disabled = !S.activeThreadId || S.sending || !!(S.restate && S.restate.status === "loading");
}
function renderComposer() { updateComposer(); renderRestateUI(); }
function insertAtCursor(text) {
  const input = $("#input");
  if (!input) return;
  if (document.activeElement !== input) {
    input.value = input.value + (input.value && !input.value.endsWith("\n") ? "\n" : "") + text;
    const pos = input.value.length;
    input.focus(); input.setSelectionRange(pos, pos);
  } else {
    const start = input.selectionStart == null ? input.value.length : input.selectionStart;
    const end = input.selectionEnd == null ? input.value.length : input.selectionEnd;
    input.value = input.value.slice(0, start) + text + input.value.slice(end);
    const pos = start + text.length;
    input.focus(); input.setSelectionRange(pos, pos);
  }
  autoGrow();
}
function renderAttachments() {
  refreshNextStep?.();
  const row = $("#attach-row");
  if (!row) return;
  row.innerHTML = "";
  if (!S.images.length) { row.classList.add("hidden"); return; }
  row.classList.remove("hidden");
  S.images.forEach((im, idx) => {
    const chip = div("attach-chip");
    const img = document.createElement("img"); img.src = im.previewUrl; img.alt = im.name || "图片";
    const rm = document.createElement("button"); rm.type = "button"; rm.textContent = "×"; rm.title = "移除图片";
    rm.addEventListener("click", () => { S.images.splice(idx, 1); renderAttachments(); });
    chip.append(img, rm);
    row.append(chip);
  });
}
async function addImageFile(file) {
  if (!file || !String(file.type || "").startsWith("image/")) return;
  if (S.images.length >= 8) { showToast("最多附加 8 张图片", "warn"); return; }
  try {
    const url = await new Promise((res, rej) => {
      const fr = new FileReader();
      fr.onload = () => res(fr.result);
      fr.onerror = () => rej(new Error("读取图片失败"));
      fr.readAsDataURL(file);
    });
    const img = await new Promise((res, rej) => {
      const i = new Image();
      i.onload = () => res(i);
      i.onerror = () => rej(new Error("图片解码失败"));
      i.src = url;
    });
    const MAX = 1600;
    let w = img.naturalWidth || 1, hgt = img.naturalHeight || 1;
    const scale = Math.min(1, MAX / Math.max(w, hgt));
    w = Math.max(1, Math.round(w * scale)); hgt = Math.max(1, Math.round(hgt * scale));
    const canvas = document.createElement("canvas"); canvas.width = w; canvas.height = hgt;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, w, hgt);
    ctx.drawImage(img, 0, 0, w, hgt);
    const outUrl = canvas.toDataURL("image/jpeg", 0.85);
    S.images.push({ data: outUrl.split(",")[1], mimeType: "image/jpeg", name: file.name || "image", previewUrl: outUrl });
    renderAttachments();
  } catch (e) { showToast(e.message || "添加图片失败", "error"); }
}
function closeAutocomplete() {
  S.ac = { open: false, kind: null, items: [], index: 0, start: 0, end: 0, loading: false };
  renderAutocomplete();
}
function renderAutocomplete() {
  const box = $("#autocomplete");
  if (!box) return;
  if (!S.ac.open) { box.classList.add("hidden"); box.innerHTML = ""; return; }
  box.classList.remove("hidden");
  box.innerHTML = "";
  if (S.ac.kind === "at" && S.ac.loading) { box.append(h("div", "ac-empty", "搜索文件中…")); return; }
  const items = S.ac.items || [];
  if (!items.length) {
    box.append(h("div", "ac-empty", S.ac.kind === "slash" ? "没有匹配的命令" : "没有匹配的文件（继续输入文件名或内容关键词）"));
    return;
  }
  items.forEach((it, idx) => {
    const row = div("ac-item" + (idx === S.ac.index ? " active" : ""));
    row.append(h("span", "ac-name", it.name), h("span", "ac-desc", it.desc || ""), h("span", "ac-src", it.src || ""));
    row.addEventListener("mousedown", (e) => { e.preventDefault(); selectAc(idx); });
    box.append(row);
  });
  const active = box.querySelector(".ac-item.active");
  if (active && active.scrollIntoView) active.scrollIntoView({ block: "nearest" });
}
function selectAc(idx) {
  const it = (S.ac.items || [])[idx == null ? S.ac.index : idx];
  if (!it) return;
  const input = $("#input");
  if (S.ac.kind === "slash") {
    input.value = it.insert;
    input.setSelectionRange(input.value.length, input.value.length);
  } else {
    const start = S.ac.start == null ? input.selectionStart : S.ac.start;
    const end = S.ac.end == null ? input.selectionStart : S.ac.end;
    const v = input.value;
    input.value = v.slice(0, start) + it.insert + v.slice(end);
    const pos = start + it.insert.length;
    input.setSelectionRange(pos, pos);
  }
  closeAutocomplete();
  autoGrow();
  input.focus();
}
let acSeq = 0, acTimer = null;
async function refreshAutocomplete() {
  const input = $("#input");
  if (!input) return;
  const v = input.value;
  if (v.startsWith("/")) {
    const m = /^\/([^\s]*)$/.exec(v);
    if (m) {
      const q = m[1].toLowerCase();
      const items = (S.commands || [])
        .filter((c) => !q || String(c.name).toLowerCase().includes(q) || String(c.description || "").toLowerCase().includes(q))
        .slice(0, 50)
        .map((c) => ({ name: "/" + c.name, insert: "/" + c.name + " ", desc: c.description || "", src: c.source === "extension" ? "扩展" : c.source === "skill" ? "技能" : c.source === "prompt" ? "模板" : (c.source || "") }));
      S.ac = { open: true, kind: "slash", items, index: 0, start: 0, end: v.length, loading: false };
      renderAutocomplete();
      return;
    }
  }
  const pos = input.selectionStart == null ? v.length : input.selectionStart;
  const before = v.slice(0, pos);
  const at = /(^|\s)@([^\s@]*)$/.exec(before);
  if (at) {
    const query = at[2];
    const start = pos - query.length - 1;
    const seq = ++acSeq;
    S.ac = { open: true, kind: "at", items: [], index: 0, start, end: pos, loading: true };
    renderAutocomplete();
    clearTimeout(acTimer);
    acTimer = setTimeout(async () => {
      try {
        const d = await getJson("/api/files/search?" + rootParams({ q: query, names: "1" }));
        if (seq !== acSeq) return;
        const seen = new Set(); const items = [];
        for (const r of d.results || []) {
          if (seen.has(r.path)) continue;
          seen.add(r.path);
          items.push({ name: r.path, insert: "@" + r.path + " ", desc: r.text || "文件", src: "文件" });
          if (items.length >= 20) break;
        }
        S.ac = { open: true, kind: "at", items, index: 0, start, end: pos, loading: false };
        renderAutocomplete();
      } catch {
        if (seq === acSeq) closeAutocomplete();
      }
    }, 200);
    return;
  }
  closeAutocomplete();
}
let lastPromptError = null;
async function dispatchPrompt(text, images, opts = {}) {
  const submittedThread = S.activeThreadId, submittedText = $("#input").value, submittedImages = S.images.slice();
  S.sending = true; updateComposer(); lastPromptError = null;
  try {
    const body = {
      thread: S.activeThreadId,
      message: text,
      images,
      behavior: S.streaming ? "steer" : undefined,
    };
    if(opts.memories?.length){body.memories=opts.memories;body.recipient=opts.recipient;}
    if (opts.restateToken) body.restateToken = opts.restateToken;
    const r = await post("/api/thread/prompt", body);
    if (!r.ok) { lastPromptError = new Error(r.error || "发送失败"); showToast(r.error || "发送失败", "error"); return false; }
    window.piMemory.sent(submittedThread,body.memories,r.suggestion);
    if (S.activeThreadId!==submittedThread) {
      const draft = drafts.get(submittedThread);
      if (!opts.keepDraft && draft?.text===submittedText && draft.images.length===submittedImages.length) drafts.delete(submittedThread);
      return true;
    }
    if (!opts.keepDraft && $("#input").value===submittedText && submittedImages.length===S.images.length && submittedImages.every((v,i)=>v===S.images[i])) {
      const input = $("#input");
      input.value = ""; autoGrow();
      S.images = []; renderAttachments();
      closeAutocomplete();
    }
    if (r.disposition === "handled") {
      await refreshActiveStatus();
    }
    if (!S.modalOpen && !S.rightPanelOpen) $("#input")?.focus();
    return true;
  } catch (e) { lastPromptError = e; showToast(e.message || "发送失败", "error"); return false; }
  finally { S.sending = false; updateComposer(); }
}
async function sendPrompt() {
  if (S.sending) return;
  const input = $("#input");
  const message = input.value.trim();
  const images = S.images.map((im) => ({ type: "image", data: im.data, mimeType: im.mimeType }));
  if (!message && !images.length) return;
  if (!S.activeThreadId) { showToast("没有打开的会话，请先新建或打开一个会话", "warn"); return; }
  const text = message || "请查看这张图片。";
  if (document.querySelector("#library-ref-bar:not(.hidden)") && (message.startsWith("/") || message.includes("本次任务请按需使用工具 "))) {
    showToast("资料问答不调用插件或技能，请先移除引用或工具指令","warn"); return;
  }
  if (window.__piPlusLibrary?.handleSend) {
    const handled = await window.__piPlusLibrary.handleSend({ message: text, images, rawMessage: message });
    if (handled) return;
  }
  if (S.restate && S.restate.threadId === S.activeThreadId) {
    showToast(S.restate.status === "loading" ? "正在整理你的要求，请稍候" : "请先确认或修改上面的复述", "warn");
    return;
  }
  const memories=window.piMemory.refs(),model=S.stateInfo?.model;
  const recipient=model?.provider+"::"+model?.id;
  if(memories.length&&(S.streaming||message.startsWith("/"))){
    showToast("请等当前任务结束，或移除本次记忆后再使用命令","warn");return;
  }
  if (S.settings.restateConfirm && (!message.startsWith("/") || message.startsWith("/skill:"))) {
    await requestRestate({ message: text, rawMessage: message, images: S.images.slice(),memories,recipient });
    return;
  }
  await dispatchPrompt(text, images,{memories,recipient});
}

/* ================= 复述确认（实验开关 · B 组） ================= */
function renderRestateUI() {
  const el = $("#restate-box");
  if (!el) return;
  const p = S.restate;
  if (!p || p.threadId !== S.activeThreadId) {
    el.classList.add("hidden"); el.innerHTML = "";
    return;
  }
  el.classList.remove("hidden");
  el.innerHTML = "";
  const loading = p.status === "loading";
  const head = div("restate-head");
  head.append(h("span", "restate-title", loading ? "正在整理你的要求…" : "请确认我的理解"));
  head.append(h("span", "restate-sub", loading ? "先复述，确认后才会执行" : "确认后才会执行，也可以改一下原话"));
  el.append(head);
  if(p.memories?.length)el.append(h("div","restate-sub","确认执行时使用记忆 · "+window.piMemory.chosen().map(x=>x.text).join(" / ")));
  if (loading) {
    el.append(h("div", "restate-text restate-wait", "正在生成复述，请稍候…"));
    const lActions = div("restate-actions");
    const cancelLoading = h("button", "btn small", "取消"); cancelLoading.type = "button"; cancelLoading.id = "btn-restate-cancel";
    cancelLoading.addEventListener("click", cancelRestate);
    lActions.append(cancelLoading);
    el.append(lActions);
    return;
  }
  el.append(h("div", "restate-text", p.text || ""));
  const actions = div("restate-actions");
  const editBtn = h("button", "btn small", "不对，改一下");
  editBtn.type = "button"; editBtn.id = "btn-restate-edit";
  editBtn.addEventListener("click", editRestate);
  const cancelBtn = h("button", "btn small", "取消");
  cancelBtn.type = "button"; cancelBtn.id = "btn-restate-cancel";
  cancelBtn.addEventListener("click", cancelRestate);
  const okBtn = h("button", "btn primary small", "对，执行");
  okBtn.type = "button"; okBtn.id = "btn-restate-confirm";
  okBtn.addEventListener("click", confirmRestate);
  actions.append(editBtn, cancelBtn, okBtn);
  el.append(actions);
}
function restoreComposer(text, images) {
  const input = $("#input");
  if (input && !String(input.value || "").trim()) {
    input.value = text || "";
    autoGrow();
  }
  if (Array.isArray(images) && images.length && !S.images.length) {
    S.images = images.slice();
    renderAttachments();
  }
  input?.focus();
}
async function requestRestate(payload) {
  const threadId = S.activeThreadId;
  const input = $("#input");
  const ac = new AbortController();
  S.restate = {
    threadId, status: "loading",
    memories:payload.memories,recipient:payload.recipient,
    rawMessage: payload.rawMessage || "",
    message: payload.message,
    images: payload.images || [],
    text: "", restateToken: "", ac,
  };
  input.value = ""; autoGrow();
  S.images = []; renderAttachments();
  closeAutocomplete();
  renderRestateUI(); updateComposer();
  try {
    const r = await post("/api/thread/restate", {
      thread: threadId,
      message: payload.message,
      memories:payload.memories,
      imageCount: (payload.images || []).length,
    }, { signal: ac.signal });
    if (!S.restate || S.restate.threadId !== threadId || S.restate.ac !== ac) return;
    if (!r || !r.restatement) throw new Error((r && r.error) || "复述生成失败");
    S.restate.status = "ready";
    S.restate.text = r.restatement;
    S.restate.restateToken = r.restateToken || "";
    renderRestateUI();
  } catch (e) {
    if (e && e.name === "AbortError") return;
    if (!S.restate || S.restate.threadId !== threadId || S.restate.ac !== ac) return;
    const p = S.restate;
    S.restate = null;
    renderRestateUI(); updateComposer();
    restoreComposer(p.rawMessage || p.message, p.images);
    showToast("生成复述失败：" + (e.message || "未知错误"), "error");
  }
}
function abandonPendingRestate() {
  const p = S.restate;
  if (!p) return;
  try { p.ac?.abort(); } catch {}
  S.restate = null;
  restoreComposer(p.rawMessage || p.message, p.images);
  renderRestateUI(); updateComposer();
}
function editRestate() {
  const p = S.restate;
  if (p) logExpEvent("restate_edit", { data: { stage: p.status, restatement: p.text || "", message: p.message } });
  abandonPendingRestate();
}
function cancelRestate() {
  const p = S.restate;
  if (!p) return;
  logExpEvent("restate_cancel", { data: { stage: p.status, restatement: p.text || "", message: p.message } });
  abandonPendingRestate();
}
async function confirmRestate() {
  const p = S.restate;
  if (!p || p.status !== "ready" || p.threadId !== S.activeThreadId) return;
  const images = (p.images || []).map((im) => ({ type: "image", data: im.data, mimeType: im.mimeType }));
  if(JSON.stringify(p.memories||[])!==JSON.stringify(window.piMemory.refs())){
    abandonPendingRestate();showToast("记忆选择已变化，请重新发送","warn");return;
  }
  const ok = await dispatchPrompt(p.message, images, { memories:p.memories,recipient:p.recipient,restateToken: p.restateToken, keepDraft: true });
  if (ok && S.restate === p) {
    S.restate = null;
    renderRestateUI(); updateComposer();
    return;
  }
  if (!ok && lastPromptError && lastPromptError.code === "RESTATE_REQUIRED") {
    // 一次性 token 已消费或过期：保留原话自动重新生成复述，让用户对最新复述再次确认
    showToast("复述确认凭证已失效，已重新生成复述，请再次确认", "warn");
    await requestRestate({ memories:p.memories,recipient:p.recipient,message: p.message, rawMessage: p.rawMessage || p.message, images: p.images || [] });
    return;
  }
  if (!ok) showToast("执行发送失败，复述仍保留，可重试或改一下", "warn");
}
async function toggleRestate() {
  const next = !S.settings.restateConfirm;
  try {
    const r = await post("/api/settings", { restateConfirm: next, projectId: S.projectId || undefined });
    S.settings.restateConfirm = !!r.restateConfirm;
    if (!S.settings.restateConfirm && S.restate) abandonPendingRestate();
    renderTopbar(); renderComposer();
    showToast(S.settings.restateConfirm ? "当前项目复述确认已开启：发送后先复述，确认后才执行" : "当前项目复述确认已关闭", "ok");
  } catch (e) { showToast(e.message || "切换失败", "error"); }
}
async function stopRun() {
  if (!S.activeThreadId) return;
  if (window.__piPlusLibrary?.stopIfRunning) {
    const stopped = await window.__piPlusLibrary.stopIfRunning();
    if (stopped) return;
  }
  try {
    const r = await post("/api/thread/abort", { thread: S.activeThreadId });
    if (!r.ok) showToast(r.error || "中止失败", "error");
    else setStatusText("正在中止…");
  } catch (e) { showToast(e.message, "error"); }
}

/* ================= 右侧面板：文件 ================= */
async function loadFiles(path = "") {
  const current=S.files;
  const valid=()=>current===S.files && S.files.path===path;
  S.files.loading = true; S.files.path = path; S.files.file = null; renderPanel();
  try {
    const d = await getJson("/api/files?" + rootParams({ path }));
    if (!valid()) return;
    S.files.entries = d.entries || [];
    S.files.path = d.path || "";
  } catch (e) { if(!valid())return;
    showToast(e.message, "error");
    S.files.entries = [];
  }
  S.files.loading = false;
  renderPanel();
}
async function openWorkspaceFile(path) {
  const current=S.files;
  const valid=()=>current===S.files && S.files.file?.path===path;
  S.files.file = { path };
  S.files.fileLoading = true;
  renderPanel();
  try {
    const d = await getJson("/api/file?" + rootParams({ path }));
    if (!valid()) return;
    S.files.file = d;
  } catch (e) { if(!valid())return;
    showToast(e.message, "error");
    S.files.file = null;
  }
  S.files.fileLoading = false;
  renderPanel();
}
function renderFilesPanel(body) {
  const f = S.files;
  if (f.file) {
    const wrap = div("file-preview");
    const head = div("file-preview-head");
    const back = h("button", "btn small", "← 列表"); back.type = "button";
    back.addEventListener("click", () => { S.files.file = null; renderPanel(); });
    head.append(back, h("div", "file-preview-path", f.file.path || ""));
    if (f.file.size != null) head.append(h("span", "e-meta", fmtSize(f.file.size)));
    const ins = h("button", "btn small", "@ 引用"); ins.type = "button"; ins.title = "在输入框中插入 @文件引用";
    ins.addEventListener("click", () => { insertAtCursor("@" + (f.file.path || "") + " "); showToast("已插入 @引用", "ok"); });
    head.append(ins);
    wrap.append(head);
    if (f.fileLoading) wrap.append(h("div", "loading", "读取中…"));
    else if (f.file.image && f.file.dataUrl) {
      const img = document.createElement("img"); img.className = "file-image"; img.src = f.file.dataUrl; img.alt = f.file.path || "";
      wrap.append(img);
    } else if (f.file.binary) wrap.append(h("div", "panel-note", "二进制文件，无法预览。"));
    else if (f.file.tooLarge) wrap.append(h("div", "panel-note", "文件过大（" + fmtSize(f.file.size) + "），超过 512KB 预览上限。"));
    else if (typeof f.file.content === "string") {
      const tools = div("file-preview-tools");
      const text = f.file.content;
      const copyBtn = h("button", "btn small", "复制"); copyBtn.type = "button";
      copyBtn.addEventListener("click", () => copyText(text));
      const wrapBtn = h("button", "btn small", S.codeWrap ? "取消换行" : "自动换行"); wrapBtn.type = "button";
      wrapBtn.addEventListener("click", () => {
        setWrap(!S.codeWrap);
        wrapBtn.textContent = S.codeWrap ? "取消换行" : "自动换行";
      });
      tools.append(copyBtn, wrapBtn);
      wrap.append(tools);
      const pre = document.createElement("pre");
      pre.className = "file-content with-lines" + (S.codeWrap ? " wrap" : "");
      const lines = text.split("\n");
      // 与编辑器一致：文件以换行结尾时不额外显示一个空行号
      if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
      const MAXL = 20000;
      let html = "";
      for (let i = 0; i < Math.min(lines.length, MAXL); i++) {
        html += '<span class="file-line" data-ln="' + (i + 1) + '">' + escapeHtml(lines[i]) + "</span>" + (i < lines.length - 1 ? "\n" : "");
      }
      pre.innerHTML = html;
      wrap.append(pre);
      if (lines.length > MAXL) wrap.append(h("div", "panel-note", "行数过多，仅显示前 " + MAXL + " 行。"));
    } else wrap.append(h("div", "panel-note", "无法预览该文件。"));
    body.append(wrap);
    return;
  }
  const bar = div("panel-toolbar");
  const crumb = h("div", "breadcrumb", f.path ? f.path : ((S.meta && S.meta.cwd) || (S.project && S.project.path) || "项目根目录"));
  const up = h("button", "btn small", "↑ 上级"); up.type = "button"; up.disabled = !f.path;
  up.addEventListener("click", () => { const parent = f.path.split("/").slice(0, -1).join("/"); loadFiles(parent); });
  const rf = h("button", "btn small", "刷新"); rf.type = "button"; rf.addEventListener("click", () => loadFiles(f.path));
  bar.append(up, crumb, rf);
  body.append(bar);
  if (f.loading) { body.append(h("div", "loading", "加载中…")); return; }
  if (!f.entries.length) { body.append(h("div", "panel-empty", "空目录")); return; }
  const list = div("entry-list");
  for (const ent of f.entries) {
    const row = document.createElement("button");
    row.type = "button"; row.className = "entry-row";
    row.append(h("span", "e-icon", ent.type === "dir" ? "▸" : "≡"), h("span", "e-name", ent.name));
    if (ent.type !== "dir") row.append(h("span", "e-meta", fmtSize(ent.size)));
    row.addEventListener("click", () => { if (ent.type === "dir") loadFiles(ent.path); else openWorkspaceFile(ent.path); });
    list.append(row);
  }
  body.append(list);
}

/* ================= 右侧面板：变更（Git） ================= */
async function loadGitStatus(keepSelection = false) {
  const current=S.git;
  const valid=()=>current===S.git;
  if (!S.projectId) return;
  S.git.loading = true; renderPanel();
  try {
    const st = await getJson("/api/git/status?" + rootParams());
    if (!valid()) return;
    S.git.status = st;
    S.isGit = !!st.isGit; S.gitBranch = st.branch || null;
    if (!keepSelection) { S.git.selected = null; S.git.diff = null; }
  } catch (e) { if(!valid())return; showToast(e.message, "error"); }
  S.git.loading = false;
  if (keepSelection && S.git.selected) {
    const f = ((S.git.status && S.git.status.files) || []).find((x) => x.path === S.git.selected);
    if (f) { await selectGitFile(S.git.selected); return; }
    S.git.selected = null; S.git.diff = null;
  }
  renderPanel();
}
async function selectGitFile(path) {
  const current=S.git;
  const valid=()=>current===S.git && S.git.selected===path;
  S.git.selected = path; S.git.diff = null; S.git.loadingDiff = true; S.git.commentOpen = null;
  renderPanel();
  try {
    const f = ((S.git.status && S.git.status.files) || []).find((x) => x.path === path);
    const needStaged = !!(f && (f.staged || f.isNew));
    const [u, s] = await Promise.all([
      getJson("/api/git/diff?" + rootParams({ path, staged: "0" })),
      needStaged ? getJson("/api/git/diff?" + rootParams({ path, staged: "1" })) : Promise.resolve({ files: [] }),
    ]);
    if (!valid()) return;
    const uf = (u.files || [])[0] || null;
    const sf = (s.files || [])[0] || null;
    S.git.diff = { unstaged: (uf && uf.hunks) || [], staged: (sf && sf.hunks) || [], file: uf || sf };
  } catch (e) { if(!valid())return; showToast(e.message, "error"); }
  S.git.loadingDiff = false;
  renderPanel();
}
async function doGitFile(path, action) {
  if (action === "discard" || action === "discard-all") {
    const ok = await confirmModal(
      action === "discard" ? "丢弃文件修改" : "丢弃全部修改",
      action === "discard"
        ? "将丢弃 " + path + " 的全部未提交修改（未跟踪文件会被删除），不可恢复。继续吗？"
        : "将丢弃所有未提交修改（未跟踪文件也会被删除），不可恢复。继续吗？",
      { danger: true, okLabel: "丢弃" },
    );
    if (!ok) return;
  }
  try {
    const r = await post("/api/git/file", rootObj({ path: path || "", action }));
    if (r.status) S.git.status = r.status;
    S.git.comments = {};
    if (action === "discard-all") { S.git.selected = null; S.git.diff = null; renderPanel(); }
    else if (S.git.selected && ((S.git.status && S.git.status.files) || []).some((x) => x.path === S.git.selected)) await selectGitFile(S.git.selected);
    else { S.git.selected = null; S.git.diff = null; renderPanel(); }
  } catch (e) { showToast(e.message, "error"); await loadGitStatus(true); }
}
async function doHunk(path, staged, hunkIndex, action) {
  if (action === "discard") {
    const ok = await confirmModal("丢弃此变更块", "将丢弃这个代码块在当前工作区的修改，不可恢复。继续吗？", { danger: true, okLabel: "丢弃" });
    if (!ok) return;
  }
  try {
    const r = await post("/api/git/hunk", rootObj({ path, staged: !!staged, hunkIndex, action }));
    if (r.status) S.git.status = r.status;
    S.git.comments = {};
    await selectGitFile(path);
  } catch (e) { showToast(e.message, "error"); await loadGitStatus(true); }
}
async function doCommit() {
  const msg = (S.git.message || "").trim();
  if (!msg) { showToast("请先填写提交说明", "warn"); return; }
  try {
    const r = await post("/api/git/commit", rootObj({ message: msg, all: !!S.git.all }));
    if (r.ok) {
      S.git.message = ""; S.git.output = r.output || "提交成功";
      if (r.status) S.git.status = r.status;
      S.git.selected = null; S.git.diff = null;
      showToast("提交成功", "ok");
      renderPanel();
    } else {
      S.git.output = r.error || "提交失败";
      renderPanel();
      showToast("提交失败", "error");
    }
  } catch (e) { showToast(e.message, "error"); }
}
async function doPush() {
  try {
    const r = await post("/api/git/push", rootObj());
    S.git.output = r.ok ? (r.output || "已推送") : (r.error || "推送失败");
    showToast(r.ok ? "推送成功" : "推送失败", r.ok ? "ok" : "error");
    renderPanel();
  } catch (e) { showToast(e.message, "error"); }
}
function doPrModal() {
  openFormModal({
    title: "创建 Pull Request（需要已安装并登录 gh CLI）",
    fields: [
      { key: "title", label: "标题", placeholder: "PR 标题", value: "" },
      { key: "body", label: "描述（可选）", type: "textarea", placeholder: "PR 描述", value: "" },
    ],
    submitLabel: "创建 PR",
    onSubmit: async (v) => {
      const r = await post("/api/git/pr", rootObj({ title: v.title, body: v.body }));
      S.git.output = r.ok ? (r.output || "PR 已创建") : (r.error || "创建 PR 失败");
      if (!r.ok) throw new Error(r.error || "创建 PR 失败");
      showToast("PR 已创建", "ok");
      renderPanel();
    },
  });
}
async function doGitInit() {
  const ok = await confirmModal("初始化 Git 仓库", "将在项目目录 " + ((S.project && S.project.path) || "") + " 执行 git init。继续吗？", { okLabel: "初始化" });
  if (!ok) return;
  try {
    const r = await post("/api/git/init", { projectId: S.projectId });
    if (!r.ok) { showToast(r.error || "初始化失败", "error"); return; }
    S.isGit = true;
    S.git.status = r.status || null;
    showToast("已初始化 Git 仓库", "ok");
    await refreshOverview();
    await loadGitStatus(false);
  } catch (e) { showToast(e.message, "error"); }
}
function renderDiffHunks(container, path, hunks, staged) {
  for (let idx = 0; idx < hunks.length; idx++) {
    const hk = hunks[idx];
    const hd = div("hunk");
    const head = div("hunk-head");
    const txt = h("div", "hunk-text", hk.header || "");
    txt.title = hk.header || "";
    head.append(txt);
    const key = (staged ? "s" : "u") + ":" + idx;
    if (!staged) {
      const b1 = h("button", "btn tiny", "暂存此块"); b1.type = "button";
      b1.addEventListener("click", () => doHunk(path, false, idx, "stage"));
      const b2 = h("button", "btn tiny danger", "丢弃此块"); b2.type = "button";
      b2.addEventListener("click", () => doHunk(path, false, idx, "discard"));
      const b3 = h("button", "btn tiny", "评论"); b3.type = "button";
      b3.addEventListener("click", () => { S.git.commentOpen = S.git.commentOpen === key ? null : key; renderPanel(); });
      head.append(b1, b2, b3);
    } else {
      const b1 = h("button", "btn tiny", "取消暂存"); b1.type = "button";
      b1.addEventListener("click", () => doHunk(path, true, idx, "unstage"));
      const b3 = h("button", "btn tiny", "评论"); b3.type = "button";
      b3.addEventListener("click", () => { S.git.commentOpen = S.git.commentOpen === key ? null : key; renderPanel(); });
      head.append(b1, b3);
    }
    hd.append(head);
    const lines = div("hunk-lines");
    for (const l of hk.lines || []) {
      const dl = div("diff-line " + l.t);
      const sign = h("span", "dl-sign", l.t === "add" ? "+" : l.t === "del" ? "-" : l.t === "ctx" ? " " : "");
      dl.append(sign, h("span", null, l.text == null ? "" : l.text));
      lines.append(dl);
    }
    hd.append(lines);
    if (S.git.commentOpen === key) {
      const cbox = div("hunk-comment");
      const ta = document.createElement("textarea");
      ta.placeholder = "写一条内联评论，再点“加入对话”插入输入框…";
      ta.value = S.git.comments[key] || "";
      ta.addEventListener("input", () => { S.git.comments[key] = ta.value; });
      const add = h("button", "btn small primary", "加入对话"); add.type = "button";
      add.addEventListener("click", () => {
        const v = (S.git.comments[key] || "").trim();
        if (!v) { showToast("请输入评论内容", "warn"); return; }
        insertAtCursor("关于文件 " + path + " 的变更块 " + (hk.header || "") + "：" + v + "\n");
        S.git.commentOpen = null;
        renderPanel();
        showToast("评论已加入输入框", "ok");
      });
      const cancel = h("button", "btn small", "收起"); cancel.type = "button";
      cancel.addEventListener("click", () => { S.git.commentOpen = null; renderPanel(); });
      cbox.append(ta, add, cancel);
      hd.append(cbox);
      setTimeout(() => { try { ta.focus(); } catch {} }, 20);
    }
    container.append(hd);
  }
}
function renderChangesPanel(body) {
  const g = S.git;
  const top = div("panel-toolbar");
  const rf = h("button", "btn small", "刷新"); rf.type = "button"; rf.addEventListener("click", () => loadGitStatus(true));
  top.append(rf);
  if (g.status && g.status.isGit) {
    const gh = div("git-head");
    gh.append(h("span", "git-branch", "⑂ " + (g.status.branch || "（detached）")));
    if (g.status.upstream) gh.append(h("span", null, "→ " + g.status.upstream));
    if (g.status.ahead) gh.append(h("span", "badge amber", "领先 " + g.status.ahead));
    if (g.status.behind) gh.append(h("span", "badge amber", "落后 " + g.status.behind));
    top.append(gh);
  }
  body.append(top);
  if (g.loading) { body.append(h("div", "loading", "加载中…")); return; }
  if (!g.status) { body.append(h("div", "panel-empty", "点击刷新加载 Git 状态")); return; }
  if (!g.status.isGit) {
    body.append(h("div", "panel-note", "当前目录不是 Git 仓库。初始化后即可使用差异查看、逐块暂存、提交、推送与 PR。"));
    const btn = h("button", "btn primary", "初始化 Git 仓库"); btn.type = "button";
    btn.addEventListener("click", doGitInit);
    body.append(btn);
    return;
  }
  const files = g.status.files || [];
  const listTitle = div("panel-section-title");
  listTitle.append(h("span", null, "变更文件（" + files.length + "）"));
  const bulk = div("change-actions");
  const bStageAll = h("button", "btn tiny", "全部暂存"); bStageAll.type = "button";
  bStageAll.disabled = !files.some((f) => f.unstaged || f.untracked);
  bStageAll.addEventListener("click", () => doGitFile("", "stage-all"));
  const bUnstageAll = h("button", "btn tiny", "全部取消暂存"); bUnstageAll.type = "button";
  bUnstageAll.disabled = !files.some((f) => f.staged);
  bUnstageAll.addEventListener("click", () => doGitFile("", "unstage-all"));
  const bDiscardAll = h("button", "btn tiny danger", "全部丢弃"); bDiscardAll.type = "button";
  bDiscardAll.disabled = !files.length;
  bDiscardAll.addEventListener("click", () => doGitFile("", "discard-all"));
  bulk.append(bStageAll, bUnstageAll, bDiscardAll);
  listTitle.append(bulk);
  body.append(listTitle);

  if (!files.length) body.append(h("div", "panel-empty", "工作区干净，没有未提交的变更"));
  for (const f of files) {
    const card = div("change-file" + (g.selected === f.path ? " selected" : ""));
    const row = div("change-file-row");
    const labelCls = f.untracked || f.isNew ? "green" : f.isDeleted ? "red" : "amber";
    row.append(h("span", "badge " + labelCls, f.label || "M"));
    const p = h("span", "cf-path", f.oldPath ? f.oldPath + " → " + f.path : f.path);
    p.title = f.path;
    row.append(p);
    if (f.staged) row.append(h("span", "badge green", "已暂存"));
    if (f.unstaged) row.append(h("span", "badge amber", "未暂存"));
    row.addEventListener("click", () => { if (S.git.selected === f.path) { S.git.selected = null; S.git.diff = null; renderPanel(); } else selectGitFile(f.path); });
    const acts = div("change-actions");
    if (f.unstaged || f.untracked) {
      const b = h("button", "btn tiny", "暂存"); b.type = "button";
      b.addEventListener("click", (e) => { e.stopPropagation(); doGitFile(f.path, "stage"); });
      acts.append(b);
    }
    if (f.staged) {
      const b = h("button", "btn tiny", "取消暂存"); b.type = "button";
      b.addEventListener("click", (e) => { e.stopPropagation(); doGitFile(f.path, "unstage"); });
      acts.append(b);
    }
    const bd = h("button", "btn tiny danger", "丢弃"); bd.type = "button";
    bd.addEventListener("click", (e) => { e.stopPropagation(); doGitFile(f.path, "discard"); });
    acts.append(bd);
    card.append(row, acts);
    body.append(card);
  }

  if (g.selected) {
    const diffTitle = div("panel-section-title");
    const back = h("button", "btn tiny", "← 返回变更列表"); back.type = "button";
    back.addEventListener("click", () => { S.git.selected = null; S.git.diff = null; renderPanel(); });
    diffTitle.append(h("span", null, "差异：" + g.selected), back);
    body.append(diffTitle);
    if (g.loadingDiff) body.append(h("div", "loading", "加载差异中…"));
    else if (!g.diff) body.append(h("div", "panel-empty", "没有差异"));
    else {
      const wrap = div("diff-wrap");
      const f = files.find((x) => x.path === g.selected);
      if (f && f.untracked) {
        wrap.append(h("div", "panel-note", "未跟踪文件：在变更块上点「暂存此块」会把整个文件加入暂存区；点「丢弃」会删除该文件。"));
      }
      if (g.diff.staged.length) {
        wrap.append(h("div", "diff-section-title", "已暂存（" + g.diff.staged.length + " 块）"));
        renderDiffHunks(wrap, g.selected, g.diff.staged, true);
      }
      if (g.diff.unstaged.length) {
        wrap.append(h("div", "diff-section-title", "未暂存（" + g.diff.unstaged.length + " 块）"));
        renderDiffHunks(wrap, g.selected, g.diff.unstaged, false);
      }
      if (!g.diff.staged.length && !g.diff.unstaged.length) {
        wrap.append(h("div", "panel-empty", "该文件没有可显示的差异（可能是二进制文件或过大）"));
      }
      body.append(wrap);
    }
  }

  const box = div("commit-box");
  box.append(h("div", "panel-section-title", "提交"));
  const ta = document.createElement("textarea");
  ta.className = "commit-msg"; ta.placeholder = "提交说明（必填）";
  ta.value = g.message || "";
  ta.addEventListener("input", () => { S.git.message = ta.value; });
  box.append(ta);
  const row1 = div("row");
  const cb = document.createElement("input"); cb.type = "checkbox"; cb.id = "commit-all-check"; cb.checked = !!g.all;
  cb.addEventListener("change", () => { S.git.all = cb.checked; });
  const lb = document.createElement("label"); lb.className = "checkbox-row"; lb.htmlFor = "commit-all-check";
  lb.append(cb, document.createTextNode("提交前暂存全部变更（git add -A）"));
  row1.append(lb);
  box.append(row1);
  const row2 = div("row");
  const bCommit = h("button", "btn primary small", "提交"); bCommit.type = "button"; bCommit.addEventListener("click", doCommit);
  const bPush = h("button", "btn small", "推送"); bPush.type = "button"; bPush.addEventListener("click", doPush);
  const bPr = h("button", "btn small", "创建 PR"); bPr.type = "button"; bPr.addEventListener("click", doPrModal);
  row2.append(bCommit, bPush, bPr);
  box.append(row2);
  if (g.output) {
    const pre = document.createElement("pre"); pre.className = "output-pre"; pre.textContent = g.output;
    box.append(pre);
  }
  body.append(box);
}

/* ================= 右侧面板：会话树 ================= */
async function loadTree() {
  if (!S.activeThreadId) { S.tree = { loading: false, data: null }; renderPanel(); return; }
  S.tree.loading = true; renderPanel();
  try {
    const d = await getJson("/api/thread/tree?thread=" + encodeURIComponent(S.activeThreadId));
    S.tree.data = d;
  } catch (e) { showToast(e.message, "error"); S.tree.data = null; }
  S.tree.loading = false;
  renderPanel();
}
function activePathIds(tree, leafId) {
  const parentOf = new Map();
  const walk = (nodes) => { for (const n of nodes || []) { if (n && n.entry) { parentOf.set(n.entry.id, n.entry.parentId || null); } walk(n.children || []); } };
  walk(tree);
  const set = new Set();
  let cur = leafId; let guard = 0;
  while (cur && parentOf.has(cur) && guard++ < 10000) { set.add(cur); cur = parentOf.get(cur); }
  return set;
}
function treeNodeLabel(entry) {
  if (entry.type === "message" && entry.message) {
    const m = entry.message;
    if (m.role === "user") return { role: "user", text: "你：" + truncate(extractText(m.content).replace(/\s+/g, " "), 70) };
    if (m.role === "assistant") {
      const blocks = Array.isArray(m.content) ? m.content : [];
      const txt = blocks.filter((b) => b && b.type === "text").map((b) => b.text || "").join(" ").trim();
      const tcs = blocks.filter((b) => b && b.type === "toolCall").map((b) => b.name || "");
      let label = txt ? truncate(txt.replace(/\s+/g, " "), 60) : "";
      if (tcs.length) label += (label ? " · " : "") + "工具:" + tcs.join(",");
      return { role: "assistant", text: label || "（思考/空）" };
    }
    if (m.role === "toolResult") return { role: "toolResult", text: "结果 " + (m.toolName || "") + (m.isError ? "（失败）" : "") };
    if (m.role === "bashExecution") return { role: "bash", text: "终端：" + truncate(String(m.command || ""), 50) };
    return { role: m.role || "?", text: truncate(extractText(m.content), 60) };
  }
  if (entry.type === "session_info") return { role: "info", text: "会话信息" + (entry.name ? "：" + entry.name : "") };
  if (entry.type === "compaction") return { role: "info", text: "上下文压缩" };
  if (entry.type === "label") return { role: "info", text: "书签：" + (entry.label || "") };
  return { role: entry.type || "?", text: "" };
}
function roleLabel(role) {
  return role === "user" ? "你" : role === "assistant" ? "AI" : role === "toolResult" ? "工具" : role === "bash" ? "终端" : role === "info" ? "信息" : role;
}
function renderTreePanel(body) {
  const t = S.tree;
  const bar = div("panel-toolbar");
  const info = h("div", "breadcrumb", S.meta && S.meta.sessionFile ? "当前会话的会话树" : "尚未保存的会话");
  const rf = h("button", "btn small", "刷新"); rf.type = "button"; rf.addEventListener("click", loadTree);
  const cl = h("button", "btn small", "克隆当前会话"); cl.type = "button"; cl.addEventListener("click", doClone);
  bar.append(info, rf, cl);
  body.append(bar);
  if (t.loading) { body.append(h("div", "loading", "加载中…")); return; }
  if (!t.data || !t.data.tree || !t.data.tree.length) {
    body.append(h("div", "panel-empty", "暂无会话树数据（发送第一条消息后生成）"));
    return;
  }
  const onPath = activePathIds(t.data.tree, t.data.leafId);
  const wrap = div("tree-wrap");
  let count = 0;
  const MAX_NODES = 600;
  const walk = (nodes, container) => {
    for (const n of nodes || []) {
      if (!n || !n.entry) continue;
      if (++count > MAX_NODES) return;
      const e = n.entry;
      const lab = treeNodeLabel(e);
      const row = div("tree-row" + (onPath.has(e.id) ? " on-path" : ""));
      row.title = e.id + " · " + (lab.text || e.type);
      row.append(h("span", "tree-role " + lab.role, roleLabel(lab.role)));
      row.append(h("span", "tree-label", lab.text || e.id));
      if (e.id === t.data.leafId) row.append(h("span", "tree-leaf", "● 当前"));
      if (lab.role === "user" && e.id) {
        const fb = h("button", "btn tiny", "分叉"); fb.type = "button"; fb.title = "从这条用户消息分叉出新会话";
        fb.addEventListener("click", (ev) => { ev.stopPropagation(); doFork(e.id); });
        row.append(fb);
      }
      container.append(row);
      if (n.children && n.children.length) {
        const kids = div("tree-node");
        walk(n.children, kids);
        container.append(kids);
      }
    }
  };
  walk(t.data.tree, wrap);
  if (count >= MAX_NODES) wrap.append(h("div", "panel-note", "会话树节点过多，仅显示前 " + MAX_NODES + " 个节点。"));
  body.append(wrap);
}
async function doFork(entryId) {
  if (!S.activeThreadId || !entryId) return;
  const ok = await confirmModal("从此处分叉", "将基于这条用户消息创建一个新分支（新的会话），当前会话将切换到该分支。继续吗？", { okLabel: "分叉" });
  if (!ok) return;
  try {
    const r = await post("/api/thread/fork", { thread: S.activeThreadId, entryId });
    if (!r.ok) { showToast(r.error || "分叉失败", "error"); return; }
    showToast("已分叉到新分支", "ok");
    await reloadActiveThread(true);
    await loadTree();
    refreshOverview();
  } catch (e) { showToast(e.message, "error"); }
}
async function doClone() {
  if (!S.activeThreadId) return;
  try {
    const r = await post("/api/thread/clone", { thread: S.activeThreadId });
    if (!r.ok) { showToast(r.error || "克隆失败", "error"); return; }
    showToast("已克隆为新会话", "ok");
    await reloadActiveThread(true);
    if (S.panelTab === "tree") await loadTree();
    refreshOverview();
  } catch (e) { showToast(e.message, "error"); }
}
async function compactThread() {
  if (!S.activeThreadId) return;
  setStatusText("正在压缩上下文…");
  try {
    const r = await post("/api/thread/compact", { thread: S.activeThreadId });
    if (!r.ok) { showToast(r.error || "压缩失败", "error"); setStatusText("就绪"); return; }
    const d = r.data || {};
    showToast("压缩完成：约 " + fmtTokens(d.tokensBefore || 0) + " → " + fmtTokens(d.estimatedTokensAfter || 0) + " tokens", "ok");
    await reloadActiveThread(true);
    await refreshActiveStatus();
    setStatusText(S.streaming ? "pi 正在工作…" : "就绪");
  } catch (e) { showToast(e.message, "error"); setStatusText("就绪"); }
}
async function exportThread() {
  if (!S.activeThreadId) return;
  try {
    const r = await post("/api/thread/export", { thread: S.activeThreadId });
    if (!r.ok) { showToast(r.error || "导出失败", "error"); return; }
    window.open(r.url, "_blank");
    showToast("已导出 HTML：" + r.name, "ok");
  } catch (e) { showToast(e.message, "error"); }
}

/* ================= 右侧面板：系统 ================= */
async function loadSystem() {
  S.sys.loading = true; renderPanel();
  try {
    const q = "?projectId=" + encodeURIComponent(S.projectId || "");
    const [meta, audit] = await Promise.all([getJson("/api/meta" + q), getJson("/api/audit?limit=100")]);
    S.sys.meta = meta;
    S.sys.audit = audit.entries || [];
  } catch (e) { showToast(e.message, "error"); }
  S.sys.loading = false;
  renderPanel();
}
function sysItem(name, scope, desc, cmd) {
  const d = div("sys-item");
  const nm = div("si-name");
  nm.append(h("span", null, name));
  if (scope) nm.append(h("span", "badge", scope === "project" ? "项目" : scope === "user" ? "用户" : scope));
  d.append(nm);
  if (desc) d.append(h("div", "si-desc", desc));
  if (cmd) d.append(h("div", "si-cmd", cmd));
  return d;
}
function renderSystemPanel(body) {
  const sys = S.sys;
  const top = div("panel-toolbar");
  const rf = h("button", "btn small", "刷新全部"); rf.type = "button"; rf.addEventListener("click", loadSystem);
  top.append(rf);
  body.append(top);
  body.append(h("div", "panel-note", "内置扩展 pi-web-kit（仅 Web 线程加载）：/plan 只读规划、update_plan 计划面板、run_subagent 子代理、审批门禁与审计日志。"));
  if (sys.loading) { body.append(h("div", "loading", "加载中…")); return; }
  const meta = sys.meta;
  if (!meta) { body.append(h("div", "panel-empty", "暂无数据")); return; }

  const sec = (title) => { const d = div("panel-section-title"); d.append(h("span", null, title)); body.append(d); };

  sec("MCP 服务器（" + (meta.mcp || []).length + "）");
  if (!(meta.mcp || []).length) body.append(h("div", "panel-empty", "未配置 MCP 服务器。可在终端运行 pi mcp add <名称> --url <URL> 或 -- <命令> 添加。"));
  for (const m of meta.mcp || []) {
    body.append(sysItem(m.name, m.scope, null, m.url ? m.url : [m.command].concat(m.args || []).join(" ") + "   [" + m.file + "]"));
  }

  sec("扩展包（pi install / pi list）");
  const pkgPre = document.createElement("pre");
  pkgPre.className = "output-pre";
  pkgPre.textContent = (meta.packages && meta.packages.length ? meta.packages.join("\n") : "（pi list 无输出）");
  body.append(pkgPre);
  const form = div("install-form");
  const inp = document.createElement("input");
  inp.className = "input"; inp.placeholder = "npm:@scope/pkg 或 git:github.com/user/repo";
  inp.value = sys.installSource || "";
  inp.addEventListener("input", () => { sys.installSource = inp.value; });
  const cb = document.createElement("input"); cb.type = "checkbox"; cb.checked = !!sys.installLocal;
  cb.addEventListener("change", () => { sys.installLocal = cb.checked; });
  const lbl = document.createElement("label"); lbl.className = "checkbox-row"; lbl.append(cb, document.createTextNode("仅本项目"));
  const bInst = h("button", "btn primary small", "安装"); bInst.type = "button";
  bInst.addEventListener("click", async () => {
    const src = (sys.installSource || "").trim();
    if (!src) { showToast("请填写安装源", "warn"); return; }
    bInst.disabled = true; showToast("正在安装…", "");
    try {
      const r = await post("/api/meta/install", { projectId: S.projectId, source: src, local: sys.installLocal });
      sys.output = r.output || (r.ok ? "安装成功" : "安装失败");
      showToast(r.ok ? "安装命令已完成" : "安装失败，详见输出", r.ok ? "ok" : "error");
      await loadSystem();
    } catch (e) { showToast(e.message, "error"); bInst.disabled = false; }
  });
  const bRem = h("button", "btn small", "移除"); bRem.type = "button";
  bRem.addEventListener("click", async () => {
    const src = (sys.installSource || "").trim();
    if (!src) { showToast("请填写要移除的安装源", "warn"); return; }
    try {
      const r = await post("/api/meta/remove", { projectId: S.projectId, source: src, local: sys.installLocal });
      sys.output = r.output || (r.ok ? "已移除" : "移除失败");
      showToast(r.ok ? "已移除" : "移除失败，详见输出", r.ok ? "ok" : "error");
      await loadSystem();
    } catch (e) { showToast(e.message, "error"); }
  });
  form.append(inp, lbl, bInst, bRem);
  body.append(form);
  if (sys.output) { const pre = document.createElement("pre"); pre.className = "output-pre"; pre.textContent = sys.output; body.append(pre); }

  sec("技能（" + (meta.skills || []).length + "）");
  if (meta.skills && meta.skills.length) {
    const skillsBox = document.createElement("details");
    const skSum = document.createElement("summary"); skSum.style.fontSize = "12px"; skSum.style.color = "var(--text-dim)";
    skSum.textContent = meta.skills.length > 12 ? "展开查看全部 " + meta.skills.length + " 个技能" : "技能列表";
    skillsBox.append(skSum);
    for (const s of meta.skills) skillsBox.append(sysItem(s.name, s.scope, s.description));
    body.append(skillsBox);
  } else body.append(h("div", "panel-empty", "未发现技能。"));

  sec("扩展（" + (meta.extensions || []).length + "）");
  if (!(meta.extensions || []).length) body.append(h("div", "panel-empty", "未发现自定义扩展（~/.pi/agent/extensions 或 .pi/extensions）。"));
  for (const e of meta.extensions || []) body.append(sysItem(e.name, e.scope));

  sec("提示模板（" + (meta.prompts || []).length + "）");
  if (!(meta.prompts || []).length) body.append(h("div", "panel-empty", "未发现提示模板。"));
  for (const p of meta.prompts || []) body.append(sysItem(p.name, p.scope));

  const auditHead = div("panel-section-title");
  auditHead.append(h("span", null, "审批审计日志（最近 " + (sys.audit || []).length + " 条）"));
  const ar = h("button", "btn tiny", "刷新"); ar.type = "button"; ar.addEventListener("click", loadSystem);
  auditHead.append(ar);
  body.append(auditHead);
  if (!(sys.audit || []).length) body.append(h("div", "panel-empty", "暂无审计记录（工具调用后会产生）。"));
  for (const a of (sys.audit || []).slice(0, 50)) {
    const row = div("audit-row");
    row.append(h("span", "a-time", fmtClock(a.ts)));
    const cls = a.decision === "allow" ? "green" : a.decision === "ask-allow" ? "amber" : (String(a.decision || "").includes("deny") || a.decision === "block") ? "red" : "";
    const mid = div("a-meta");
    mid.append(h("span", "a-tool", a.tool || "?"));
    mid.append(h("span", "badge " + cls, String(a.decision || "")));
    mid.append(h("span", "badge", a.mode || ""));
    if (a.planMode) mid.append(h("span", "badge cyan", "Plan"));
    row.append(mid);
    if (a.detail) {
      const det = div("a-detail");
      det.textContent = a.detail + (a.reason ? "  — " + a.reason : "");
      row.append(det);
    }
    body.append(row);
  }
}

/* ================= 面板总渲染 ================= */
function updatePanelScrim() {
  const scrim = $("#panel-scrim");
  if (scrim) scrim.classList.toggle("hidden", !(S.rightPanelOpen && window.innerWidth <= 900));
}
function renderPanel() {
  const rp = $("#right-panel");
  if (!rp) return;
  if(!S.isGit && S.panelTab==="changes")S.panelTab="files";
  rp.classList.toggle("collapsed", !S.rightPanelOpen);
  $("#btn-panel").setAttribute("aria-expanded",String(S.rightPanelOpen));
  rp.inert=!S.rightPanelOpen;
  updatePanelScrim();
  $$(".panel-tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === S.panelTab));
  if (!S.rightPanelOpen) return;
  const body = $("#panel-body");
  body.innerHTML = "";
  switch (S.panelTab) {
    case "files": renderFilesPanel(body); break;
    case "changes": renderChangesPanel(body); break;
    case "tree": renderTreePanel(body); break;
    case "system": renderSystemPanel(body); break;
    default: renderFilesPanel(body);
  }
}
function refreshPanelData() {
  if (!S.rightPanelOpen) return;
  if (S.panelTab === "files") { if (!S.files.loading) loadFiles(S.files.path || ""); }
  else if (S.panelTab === "changes") loadGitStatus(false);
  else if (S.panelTab === "tree") loadTree();
  else if (S.panelTab === "system") loadSystem();
}

/* ================= 终端 ================= */
function toggleTerminal(open) {
  S.terminal.open = open == null ? !S.terminal.open : !!open;
  const d = $("#terminal-drawer");
  if (!d) return;
  d.classList.toggle("hidden", !S.terminal.open);
  $("#btn-terminal").setAttribute("aria-expanded",String(S.terminal.open));
  if (S.terminal.open) {
    $("#terminal-cwd").textContent = (S.meta && S.meta.cwd) || "";
    renderTerminal();
    setTimeout(() => { try { $("#terminal-input").focus(); } catch {} }, 30);
  }
}
function renderTerminal() {
  const out = $("#terminal-output");
  if (!out) return;
  const nearBottom = out.scrollHeight - out.scrollTop - out.clientHeight < 70;
  out.innerHTML = "";
  for (const en of S.terminal.entries) {
    const wrap = div("term-entry");
    const cmd = div("term-cmd");
    cmd.append(h("span", "tc-prompt", "$"), document.createTextNode(" " + en.command));
    wrap.append(cmd);
    if (en.output) {
      const o = document.createElement("div"); o.className = "term-out"; o.textContent = en.output;
      wrap.append(o);
    }
    if (!en.running) {
      const ex = div("term-exit" + (en.error || en.exitCode ? " err" : ""));
      let t = en.error ? "错误：" + en.error : "exit " + (en.exitCode == null ? "?" : en.exitCode);
      if (en.cancelled) t += " · 已中止";
      if (en.truncated) t += " · 输出已截断";
      ex.textContent = t;
      wrap.append(ex);
    }
    out.append(wrap);
  }
  if (nearBottom) out.scrollTop = out.scrollHeight;
  const running = S.terminal.entries.some((e) => e.running);
  const runBtn = $("#btn-term-run"), abortBtn = $("#btn-term-abort");
  if (runBtn) runBtn.disabled = running;
  if (abortBtn) abortBtn.disabled = !running;
}
async function runTerminalCommand() {
  const input = $("#terminal-input");
  if (!input) return;
  const cmd = input.value.trim();
  if (!cmd) return;
  if (!S.activeThreadId) { showToast("没有打开的会话", "warn"); return; }
  input.value = "";
  S.terminal.history.push(cmd);
  S.terminal.histIdx = S.terminal.history.length;
  try {
    const r = await post("/api/thread/bash", { thread: S.activeThreadId, command: cmd });
    if (!r.ok && r.error) showToast(r.error, "error");
  } catch (e) {
    showToast(e.message, "error");
    const en = S.terminal.entries.find((x) => x.running && x.command === cmd);
    if (en) { en.running = false; en.error = e.message; renderTerminal(); }
  }
}

/* ================= 弹窗（表单 / 确认 / 审批） ================= */
let modalKind = null;       // "modal"（普通表单/确认框） | "dialog"（审批弹窗） | null
let activeDialogKey = null; // 当前屏幕上的审批弹窗 threadId:id
let closeModalFn = null;    // 当前弹窗的取消/关闭动作（供 Escape 调用，不穿透到底层）
let dialogSnoozed = false;  // 用户点了「稍后处理」：仅收起弹窗不作答，从侧栏待审批总览继续处理
function showModal(build, wide = false, onDismiss = null) {
  const root = $("#modal-root");
  root.innerHTML = "";
  const previousFocus=document.activeElement;
  const overlay = div("modal-overlay");
  const modal = div("modal" + (wide ? " wide" : ""));
  S.modalOpen = true;
  modalKind = "modal";
  activeDialogKey = null;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    window.piExit?.(overlay);
    root.innerHTML = "";
    previousFocus?.focus({preventScroll:true});
    S.modalOpen = false;
    modalKind = null;
    closeModalFn = null;
    renderDialogs();
  };
  const dismiss = () => {
    if (closed) return;
    if (onDismiss) onDismiss();
    close();
  };
  closeModalFn = dismiss;
  modal.setAttribute("role","dialog"); modal.setAttribute("aria-modal","true");
  build(modal, close);
  overlay.append(modal);
  overlay.addEventListener("mousedown", (e) => { if (e.target === overlay) dismiss(); });
  root.append(overlay);
}
function openFormModal(opts) {
  showModal((modal, close) => {
    modal.append(h("div", "modal-title", opts.title || ""));
    const inputs = {};
    for (const f of opts.fields || []) {
      const wrap = div("modal-field");
      let input;
      if (f.type === "textarea") {
        wrap.append(h("label", null, f.label || ""));
        input = document.createElement("textarea");
        input.className = "textarea"; input.value = f.value || ""; input.placeholder = f.placeholder || "";
      } else if (f.type === "checkbox") {
        wrap.style.flexDirection = "row"; wrap.style.alignItems = "center";
        input = document.createElement("input"); input.type = "checkbox"; input.checked = !!f.value;
        const lab = document.createElement("label"); lab.textContent = f.label || "";
        wrap.append(input, lab);
      } else if (f.type === "select") {
        wrap.append(h("label", null, f.label || ""));
        input = document.createElement("select"); input.className = "select";
        for (const o of f.options || []) {
          const op = document.createElement("option"); op.value = o.value; op.textContent = o.label;
          input.append(op);
        }
        input.value = f.value || "";
      } else {
        wrap.append(h("label", null, f.label || ""));
        input = document.createElement("input");
        input.className = "input"; input.value = f.value || ""; input.placeholder = f.placeholder || "";
      }
      inputs[f.key] = input;
      wrap.append(input);
      modal.append(wrap);
    }
    const actions = div("modal-actions");
    const cancel = h("button", "btn", "取消"); cancel.type = "button"; cancel.addEventListener("click", close);
    const okBtn = h("button", "btn primary", opts.submitLabel || "确定"); okBtn.type = "button";
    let submitting = false;
    const submit = async () => {
      if (submitting) return;
      submitting = true; okBtn.disabled = true;
      const vals = {};
      for (const f of opts.fields || []) {
        const inp = inputs[f.key];
        vals[f.key] = f.type === "checkbox" ? inp.checked : inp.value;
      }
      try {
        await opts.onSubmit(vals);
        submitting = false;
        close();
      } catch (e) {
        submitting = false; okBtn.disabled = false;
        showToast(e.message || String(e), "error");
      }
    };
    okBtn.addEventListener("click", submit);
    actions.append(cancel, okBtn);
    modal.append(actions);
    for (const f of opts.fields || []) {
      const inp = inputs[f.key];
      if (f.type !== "textarea" && f.type !== "checkbox" && f.type !== "select") {
        inp.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); submit(); } });
      }
    }
    setTimeout(() => {
      for (const f of opts.fields || []) {
        const inp = inputs[f.key];
        if (f.type !== "checkbox" && f.type !== "textarea" && f.type !== "select") { try { inp.focus(); } catch {} break; }
      }
    }, 30);
  });
}
function confirmModal(title, message, opts = {}) {
  return new Promise((resolve) => {
    showModal((modal, close) => {
      modal.append(h("div", "modal-title", title || ""));
      if (message) modal.append(h("div", "modal-message", message));
      const actions = div("modal-actions");
      const cancel = h("button", "btn", "取消"); cancel.type = "button";
      cancel.addEventListener("click", () => { resolve(false); close(); });
      const okBtn = h("button", "btn " + (opts.danger ? "danger" : "primary"), opts.okLabel || "确认"); okBtn.type = "button";
      okBtn.addEventListener("click", () => { resolve(true); close(); });
      actions.append(cancel, okBtn);
      modal.append(actions);
    }, false, () => resolve(false)); // 点遮罩或 Escape 关闭也 resolve(false)，不遗留悬挂 Promise
  });
}
const dialogKey = (threadId, id) => String(threadId || "") + ":" + String(id || "");
const dialogTimers = new Map();
function clearDialogTimer(threadId, id) {
  const k = dialogKey(threadId, id);
  const t = dialogTimers.get(k);
  if (t) clearTimeout(t);
  dialogTimers.delete(k);
}
function armDialogTimer(ev) {
  clearDialogTimer(ev.threadId, ev.id);
  let ms = 0;
  if (Number.isFinite(Number(ev.expiresAt)) && Number(ev.expiresAt) > 0) ms = Number(ev.expiresAt) - Date.now() + 1500;
  else if (Number.isFinite(Number(ev.timeout)) && Number(ev.timeout) > 0) ms = Number(ev.timeout) + 1500;
  if (ms <= 0) return;
  const key = dialogKey(ev.threadId, ev.id);
  dialogTimers.set(key, setTimeout(() => {
    dialogTimers.delete(key);
    removeDialog(ev.threadId, ev.id);
  }, Math.max(500, ms)));
}
function closeDialogDomIfActive(key) {
  if (modalKind !== "dialog" || activeDialogKey !== key) return;
  $("#modal-root").innerHTML = "";
  S.modalOpen = false;
  modalKind = null;
  activeDialogKey = null;
  closeModalFn = null;
}
function removeDialog(threadId, id) {
  const key = dialogKey(threadId, id);
  S.dialogs = S.dialogs.filter((d) => !(d.threadId === threadId && d.id === id));
  clearDialogTimer(threadId, id);
  closeDialogDomIfActive(key);
  if (!S.dialogs.length) dialogSnoozed = false;
  renderDialogs();
  renderSidebar();
}
function syncDialogsFromServer(list) {
  for (const t of dialogTimers.values()) clearTimeout(t);
  dialogTimers.clear();
  S.dialogs = (Array.isArray(list) ? list : []).slice();
  for (const d of S.dialogs) armDialogTimer(d);
  if (modalKind === "dialog" && activeDialogKey && !S.dialogs.some((d) => dialogKey(d.threadId, d.id) === activeDialogKey)) {
    closeDialogDomIfActive(activeDialogKey);
  }
  renderDialogs();
  renderSidebar();
}
async function handleApprovalFromList(d) {
  if (!d) return;
  dialogSnoozed = false;
  // 把选中的审批提到队首，并切到对应线程后弹出处理框
  S.dialogs = [d, ...S.dialogs.filter((x) => !(x.threadId === d.threadId && x.id === d.id))];
  if (S.activeThreadId !== d.threadId) {
    try { await switchThread(d.threadId); } catch { /* 线程可能已关闭，仍展示弹窗 */ }
  }
  if (S.modalOpen && modalKind === "modal" && closeModalFn) closeModalFn();
  renderDialogs();
  closeSidebarMobile();
}
function enqueueDialog(ev) {
  if (!ev || !ev.id) return;
  // SSE hello 重发或重连补发时按 id 去重，不重复弹窗也不重复弹 toast
  if (S.dialogs.some((d) => d.threadId === ev.threadId && d.id === ev.id)) { renderDialogs(); return; }
  S.dialogs.push(ev);
  // A background task must never take focus from a draft or a source preview.
  const background=document.getElementById("app").inert || ev.threadId!==S.activeThreadId || ($("#input").matches(":focus") && !!$("#input").value)
    || !!document.querySelector(".lib-preview-overlay:not(.hidden),.lib-confirm-overlay:not(.hidden)");
  if(modalKind!=="dialog")dialogSnoozed=background;
  armDialogTimer(ev);
  const t = S.threads.find((x) => x.id === ev.threadId);
  const title = (t && t.title) || ev.threadId;
  showToast("会话「"+title+"」请求审批"+(background?"，可从侧栏的「待审批」处理":""),"warn");
  renderDialogs();
  renderSidebar();
}
function renderDialogs() {
  // 普通表单/确认弹窗打开时不抢占；待其关闭（close 内会调 renderDialogs）后再展示审批队列
  if (S.modalOpen && modalKind !== "dialog") return;
  const ev = S.dialogs[0];
  if (!ev) {
    if (modalKind === "dialog") closeDialogDomIfActive(activeDialogKey);
    return;
  }
  // 用户点了「稍后处理」：保持弹窗收起，待审批项留在侧栏总览中
  if (dialogSnoozed) return;
  // 当前已显示的审批仍在队列里就保持不动，避免重绘清空输入或打断用户点击
  if (modalKind === "dialog" && activeDialogKey && S.dialogs.some((d) => dialogKey(d.threadId, d.id) === activeDialogKey)) return;

  const root = $("#modal-root");
  const overlay = div("modal-overlay");
  const modal = div("modal");
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  S.modalOpen = true;
  modalKind = "dialog";
  activeDialogKey = dialogKey(ev.threadId, ev.id);
  let submitting = false;
  const finish = async (payload) => {
    if (submitting) return;
    submitting = true;
    for (const btn of Array.from(modal.querySelectorAll("button"))) btn.disabled = true;
    try {
      const r = await post("/api/thread/extension-ui-response", Object.assign({ thread: ev.threadId, id: ev.id }, payload));
      // 成功后按 threadId+id 精确移除（不用 shift()，避免双击误吞下一个并行弹窗）
      S.dialogs = S.dialogs.filter((d) => !(d.threadId === ev.threadId && d.id === ev.id));
      clearDialogTimer(ev.threadId, ev.id);
      root.innerHTML = "";
      S.modalOpen = false;
      modalKind = null;
      activeDialogKey = null;
      closeModalFn = null;
      if (!S.dialogs.length) dialogSnoozed = false;
      if (r && r.gone && r.error) showToast(r.error, "warn");
      renderDialogs();
      renderSidebar();
    } catch (e) {
      // 提交失败保留弹窗与队列项供用户重试，不丢审批
      showToast("审批提交失败：" + (e.message || "未知错误") + "，请重试", "error");
      submitting = false;
      for (const btn of Array.from(modal.querySelectorAll("button"))) btn.disabled = false;
    }
  };
  const threadObj = S.threads.find((x) => x.id === ev.threadId);
  const threadLabel = (threadObj && threadObj.title) || ev.threadId;
  const otherThread = ev.threadId && ev.threadId !== S.activeThreadId;
  const tagBase = ev.method === "select" || ev.method === "confirm" ? "🔐 需要审批确认" : "🔐 扩展请求输入";
  modal.append(h("div", "modal-approval-tag", tagBase + " · " + truncate(threadLabel, 24) + (otherThread ? "（非当前线程 " + ev.threadId + "）" : "")));
  modal.append(h("div", "modal-title", ev.title || "请确认"));
  if (ev.method === "confirm" && ev.message) modal.append(h("div", "modal-message", ev.message));
  const actions = div("modal-actions");
  let cancelBtn = null;
  if (ev.method === "select") {
    const opts = div("modal-options");
    for (const o of ev.options || []) {
      const b = h("button", "btn" + (o === "允许一次" || o === "Yes" || o === "Allow" ? " primary" : ""), o);
      b.type = "button";
      b.addEventListener("click", () => finish({ value: o }));
      opts.append(b);
    }
    modal.append(opts);
    cancelBtn = h("button", "btn ghost small", "取消（按拒绝处理）"); cancelBtn.type = "button";
    cancelBtn.addEventListener("click", () => finish({ cancelled: true }));
    actions.append(cancelBtn);
  } else if (ev.method === "confirm") {
    cancelBtn = h("button", "btn", "取消"); cancelBtn.type = "button";
    cancelBtn.addEventListener("click", () => finish({ confirmed: false }));
    const yes = h("button", "btn primary", "确认"); yes.type = "button";
    yes.addEventListener("click", () => finish({ confirmed: true }));
    actions.append(cancelBtn, yes);
  } else {
    const isEditor = ev.method === "editor";
    const field = isEditor ? document.createElement("textarea") : document.createElement("input");
    field.className = isEditor ? "textarea" : "input";
    if (ev.placeholder) field.placeholder = ev.placeholder;
    if (isEditor) field.rows = 8;
    field.value = ev.prefill || "";
    modal.append(field);
    cancelBtn = h("button", "btn", "取消"); cancelBtn.type = "button";
    cancelBtn.addEventListener("click", () => finish({ cancelled: true }));
    const ok = h("button", "btn primary", "确定"); ok.type = "button";
    ok.addEventListener("click", () => finish({ value: field.value }));
    actions.append(cancelBtn, ok);
    setTimeout(() => { try { field.focus(); } catch {} }, 30);
  }
  closeModalFn = () => { if (!submitting) snoozeBtn.click(); };
  const snoozeBtn = h("button", "btn ghost small", "稍后处理");
  snoozeBtn.type = "button";
  snoozeBtn.title = "仅收起弹窗，不作答；可稍后从左侧「待审批」继续处理";
  snoozeBtn.addEventListener("click", () => {
    dialogSnoozed = true;
    closeDialogDomIfActive(activeDialogKey);
    renderSidebar();
    showToast("已收起审批弹窗，可在左侧「待审批」中继续处理", "ok");
  });
  actions.append(snoozeBtn);
  modal.append(actions);
  overlay.append(modal);
  root.innerHTML = "";
  root.append(overlay);
  if (ev.method !== "input" && ev.method !== "editor") {
    setTimeout(() => { try { const b = snoozeBtn; if (b) b.focus(); } catch {} }, 20);
  }
}

/* ================= 线程 / 项目操作 ================= */
function applyOverview(ov) {
  S.projects = ov.projects || [];
  S.project = ov.project || null;
  S.projectId = (ov.project && ov.project.id) || S.projectId;
  S.settings = Object.assign({}, S.settings, ov.settings || {});
  S.threads = ov.threads || [];
  S.sessions = ov.sessions || [];
  S.worktrees = ov.worktrees || [];
  S.isGit = !!(ov.git && ov.git.isGit);
  S.gitBranch = (ov.git && ov.git.branch) || null;
}
async function refreshOverview() {
  if (!S.projectId) return;
  try {
    const project=S.projectId;
    const ov = await getJson("/api/overview?projectId=" + encodeURIComponent(project));
    if(project!==S.projectId)return;
    applyOverview(ov);
    const live = S.threads.find((t) => t.id === S.activeThreadId);
    if (live && S.meta) { S.meta = Object.assign({}, S.meta, live); }
    renderSidebar(); renderTopbar(); renderPlanUI();
  } catch {}
}
let overviewTimer = null;
function refreshOverviewDebounced() {
  clearTimeout(overviewTimer);
  overviewTimer = setTimeout(() => { refreshOverview(); }, 350);
}
const drafts = new Map();
const terminalEntriesByThread = new Map();
function resetThreadView() {
  activeBootLoad = null;
  dirtyMessages.clear();
  S.messages = []; S.tools = new Map(); S.assistantStream = null;
  S.meta = null; S.stateInfo = null; S.stats = null;
  S.models = []; S.thinkingLevels = []; S.commands = [];
  S.streaming = false; S.planMode = false; S.plan = null; S.restate = null;
  S.images = []; S.terminal.entries = terminalEntriesByThread.get(S.activeThreadId) || [];
  S.autoScroll = true;
  $("#jump-end").classList.add("hidden");
  const qh = $("#queue-hint"); if (qh) qh.classList.add("hidden");
}
async function loadBootstrapForThread(id) {
  const load = { queue: [] };
  activeBootLoad = load;
  try {
    const b = await getJson("/api/thread/bootstrap?thread=" + encodeURIComponent(id));
    if (activeBootLoad !== load) return null; // 已被更新的切换/重载取代，丢弃过期响应
    activeBootLoad = null;
    return { b, queue: load.queue }; // 同步赋值后返回，期间无 await，队列完整不漏事件
  } finally {
    if (activeBootLoad === load) activeBootLoad = null;
  }
}
function applyBootstrap(b, queuedEvents = []) {
  S.meta = b.meta; S.stateInfo = b.state; S.stats = b.stats;
  S.models = b.models || []; S.thinkingLevels = b.thinkingLevels || []; S.commands = b.commands || [];
  S.planMode = !!b.planMode;
  S.streaming = !!(b.state && typeof b.state.isStreaming === "boolean" ? b.state.isStreaming : (b.meta && b.meta.streaming));
  S.settings.approvalMode = b.approvalMode || S.settings.approvalMode;
  if (typeof b.restateConfirm === "boolean") S.settings.restateConfirm = b.restateConfirm;
  ingestMessages(b.messages || [], S.streaming);
  S.plan = derivePlanFromMessages();
  // 重放拉取 bootstrap 期间到达的流式/工具事件，保证切换到运行中线程时不断流、不丢消息
  if (Array.isArray(queuedEvents) && queuedEvents.length) {
    bulkReplaying = true;
    try { for (const ev of queuedEvents) applyActiveThreadEvent(ev); }
    finally { bulkReplaying = false; }
    S.plan = derivePlanFromMessages();
  }
  renderTopbar(); renderMessages(); renderPlanUI(); renderComposer(); renderSidebar(); renderAttachments();
  renderPanel(); renderTerminal();
  setStatusText(S.streaming ? "pi 正在工作…" : "就绪");
  scrollToBottom();
}
async function switchThread(id) {
  projectsView?.close();
  if (!id) return;
  const prevThreadId = S.activeThreadId;
  if (prevThreadId && prevThreadId !== id) {
    const draft = S.restate?.rawMessage || $("#input").value;
    if (draft || S.images.length || S.restate?.images?.length) drafts.set(prevThreadId, {text:draft, images:S.restate?.images || S.images});
    else drafts.delete(prevThreadId);
  }
  if (prevThreadId && prevThreadId !== id && S.terminal.entries.length) terminalEntriesByThread.set(prevThreadId, S.terminal.entries);
  if (S.restate) abandonPendingRestate();
  S.activeThreadId = id;
  if (S.projectId) localStorage.setItem("piweb.thread." + S.projectId, id);
  const keep = id===prevThreadId ? S.images : null;
  resetThreadView();
  if (keep) S.images = keep;
  else {
    const saved = drafts.get(id);
    $("#input").value = saved?.text || "";
    S.images = saved?.images || [];
    closeAutocomplete(); autoGrow();
  }
  renderAttachments();
  S.files = { path: "", entries: [], loading: false, file: null, fileLoading: false };
  S.git = { loading: false, status: null, selected: null, diff: null, loadingDiff: false, message: "", all: S.git.all, output: "", comments: {}, commentOpen: null };
  S.tree = { loading: false, data: null };
  const pending=h("div","empty-state pending-session","正在打开会话…");
  pending.setAttribute("role","status");
  $("#messages").replaceChildren(pending);
  renderPanel(); renderTerminal();
  renderSidebar(); renderTopbar(); renderPlanUI(); renderComposer();
  setStatusText("正在加载会话…");
  try {
    const loaded = await loadBootstrapForThread(id);
    if (!loaded || S.activeThreadId !== id) return;
    applyBootstrap(loaded.b, loaded.queue);
  } catch (e) {
    if(S.activeThreadId!==id)return;
    pending.textContent="会话加载失败";
    const retry=h("button","btn","重试");retry.onclick=()=>switchThread(id);pending.append(retry);
    console.error("[pi-web] 加载线程失败", e);
    showToast("加载线程失败：" + e.message, "error");
    setStatusText("加载失败");
  }
  refreshPanelData();
}
async function reloadActiveThread(keepPanel = true) {
  const tid = S.activeThreadId;
  if (!tid) return;
  try {
    const loaded = await loadBootstrapForThread(tid);
    if (!loaded || S.activeThreadId !== tid) return;
    applyBootstrap(loaded.b, loaded.queue);
    if (!keepPanel) refreshPanelData();
  } catch (e) { showToast(e.message, "error"); }
}
async function refreshActiveStatus() {
  if (!S.activeThreadId) return;
  try {
    const thread=S.activeThreadId;
    const d = await getJson("/api/thread/status?thread=" + encodeURIComponent(thread));
    if(thread!==S.activeThreadId)return;
    S.meta = d.meta || S.meta;
    S.stateInfo = d.state || S.stateInfo;
    S.stats = d.stats || S.stats;
    S.thinkingLevels = d.thinkingLevels || S.thinkingLevels;
    S.planMode = !!d.planMode;
    if (d.state) S.streaming = !!d.state.isStreaming;
    renderTopbar(); renderPlanUI(); renderComposer(); renderSidebar();
  } catch {}
}
async function activateProject(pid) {
  if (!pid) return;
  S.projectId = pid;
  localStorage.setItem("piweb.project", pid);
  closeSidebarMobile();
  setStatusText("正在加载项目…");
  try {
    const ov = await getJson("/api/overview?projectId=" + encodeURIComponent(pid));
    if(pid!==S.projectId)return;
    applyOverview(ov);
    let threadId = null;
    const linked = new URLSearchParams(location.hash.slice(1)).get("thread");
    const saved = linked || localStorage.getItem("piweb.thread." + pid);
    if (linked) history.replaceState(null, "", location.pathname + location.search);
    if (saved && S.threads.some((t) => t.id === saved)) threadId = saved;
    if (!threadId) {
      const live = S.threads.find((t) => t.id === S.activeThreadId) || S.threads[0];
      if (live) threadId = live.id;
    }
    if (!threadId && S.sessions[0]) {
      try {
        const r = await post("/api/threads/open", { projectId: pid, sessionPath: S.sessions[0].path });
        threadId = r.thread.id;
      } catch { threadId = null; }
    }
    if (!threadId) {
      const r = await newWorker(pid, "local");
      threadId = r.thread.id;
    }
    await switchThread(threadId);
    await refreshOverview();
  } catch (e) {
    console.error("[pi-web] 加载项目失败", e);
    showToast("加载项目失败：" + e.message, "error");
    setStatusText("就绪");
  }
}
async function ensureActiveThread() {
  if (S.activeThreadId && S.threads.some((t) => t.id === S.activeThreadId)) return;
  if (S.threads[0]) { await switchThread(S.threads[0].id); return; }
  if (S.sessions[0]) {
    try {
      const r = await post("/api/threads/open", { projectId: S.projectId, sessionPath: S.sessions[0].path });
      await refreshOverview();
      await switchThread(r.thread.id);
      return;
    } catch {}
  }
  try {
    const r = await newWorker(S.projectId, "local");
    await refreshOverview();
    await switchThread(r.thread.id);
  } catch (e) { showToast(e.message, "error"); }
}
async function openSession(s) {
  if (s.threadId && S.threads.some((t) => t.id === s.threadId)) { switchThread(s.threadId); closeSidebarMobile(); return; }
  try {
    setStatusText("正在打开会话…");
    const r = await post("/api/threads/open", { projectId: S.projectId, sessionPath: s.path });
    await refreshOverview();
    await switchThread(r.thread.id);
    closeSidebarMobile();
  } catch (e) { showToast(e.message, "error"); setStatusText("就绪"); }
}
async function createThread(mode) {
  if (!S.projectId || S.creating) return;
  S.creating=true;
  const trigger=$(mode==="worktree"?"#btn-new-worktree":"#btn-new-thread");
  trigger.disabled=true;trigger.setAttribute("aria-busy","true");
  try {
    setStatusText(mode === "worktree" ? "正在创建 Worktree…" : "正在打开新会话…");
    const r = await newWorker(S.projectId, mode);
    await refreshOverview();
    await switchThread(r.thread.id);
    closeSidebarMobile();
    if (mode === "worktree") showToast("已创建 Worktree 线程：" + (r.thread.branch || ""), "ok");
    $("#input").focus();
  } catch (e) { showToast(e.message, "error"); setStatusText("就绪"); }
  finally { S.creating=false;trigger.disabled=false;trigger.removeAttribute("aria-busy"); }
}
async function closeThread(id) {
  if (!id) return;
  const running = S.threads.find(t=>t.id===id)?.streaming;
  const ok = await confirmModal(running ? "停止任务并关闭会话？" : "关闭会话？", (running ? "正在执行的任务会中止。" : "") + "已保存的会话记录和项目文件会保留。未发送的草稿会丢失。", {okLabel:running?"停止并关闭":"关闭会话", danger:!!running});
  if (!ok) return;
  if (localStorage.getItem("piweb.flowDoc")==="1" && window.__piPlusLibrary?.beforeCloseThread) {
    try {
      const r = await window.__piPlusLibrary.beforeCloseThread(id);
      if (!r || !r.proceed) return;
    } catch (e) { showToast(e.message || "整理项目流程文档失败", "error"); return; }
  }
  try {
    const wasActive = id === S.activeThreadId;
    await post("/api/threads/close", { threadId: id });
    drafts.delete(id);
    if (wasActive && S.activeThreadId===id) S.activeThreadId = null;
    await refreshOverview();
    renderSidebar(); renderTopbar(); renderMessages(); renderComposer(); renderPanel();
    if(wasActive&&!S.activeThreadId){
      if(S.threads.length)await switchThread(S.threads[0].id);
      else{resetThreadView();$("#input").value="";autoGrow();renderAll();}
    }
  } catch (e) { showToast(e.message, "error"); }
}
async function removeWorktree(wt) {
  const ok = await confirmModal("移除 Worktree", "将删除 Worktree 目录 " + wt.path + " 和分支 " + wt.branch + "（其中未提交的修改会丢失）。继续吗？", { danger: true, okLabel: "移除" });
  if (!ok) return;
  try {
    await post("/api/threads/worktree/remove", { projectId: S.projectId, worktreePath: wt.path });
    showToast("Worktree 已移除", "ok");
    await refreshOverview();
    if (S.activeThreadId && !S.threads.some((t) => t.id === S.activeThreadId)) {
      S.activeThreadId = null;
      renderSidebar(); renderTopbar(); renderMessages(); renderComposer();
      await ensureActiveThread();
    }
    if (S.panelTab === "changes") loadGitStatus(false);
  } catch (e) { showToast(e.message, "error"); }
}
function renameModal() {
  if (!S.activeThreadId) return;
  openFormModal({
    title: "重命名会话",
    fields: [{ key: "name", label: "会话名称", value: (S.meta && S.meta.title) || "", placeholder: "输入新名称" }],
    submitLabel: "保存",
    onSubmit: async (v) => {
      const name = String(v.name || "").trim();
      if (!name) throw new Error("名称不能为空");
      const r = await post("/api/thread/rename", { thread: S.activeThreadId, name });
      if (!r.ok) throw new Error(r.error || "重命名失败");
      S.meta = Object.assign({}, S.meta, r.meta || {}, { title: (r.meta && r.meta.title) || name });
      renderTopbar(); renderSidebar(); refreshOverviewDebounced();
      showToast("已重命名", "ok");
    },
  });
}
async function togglePlan() {
  if (!S.activeThreadId) return;
  const next = !S.planMode;
  try {
    const r = await post("/api/thread/plan", { thread: S.activeThreadId, enabled: next });
    if (!r.ok) { showToast(r.error || "切换失败", "error"); return; }
    S.planMode = !!r.planMode;
    renderPlanUI(); renderTopbar(); renderSidebar();
    showToast(S.planMode ? "Plan 模式已开启（只读探索）" : "Plan 模式已关闭", S.planMode ? "warn" : "ok");
  } catch (e) { showToast(e.message, "error"); }
}
async function changeApproval() {
  const val = $("#approval-select").value;
  if (val==="auto" && !window.confirm("允许当前项目直接执行命令和修改文件？仅对可信项目开启完全访问。")) { renderTopbar(); return; }
  try {
    const r = await post("/api/settings", { approvalMode: val, projectId: S.projectId || undefined });
    S.settings.approvalMode = r.approvalMode;
    showToast((S.projectId ? "当前项目审批模式：" : "全局审批模式：") + approvalLabel(r.approvalMode), "ok");
  } catch (e) { showToast(e.message, "error"); renderTopbar(); }
}
async function changeModel() {
  if (!S.activeThreadId) return;
  const val = $("#model-select").value;
  if (!val) return;
  const idx = val.indexOf("::");
  const provider = val.slice(0, idx), modelId = val.slice(idx + 2);
  try {
    const r = await post("/api/thread/model", { thread: S.activeThreadId, provider, modelId });
    if (!r.ok) { showToast(r.error || "切换模型失败", "error"); renderTopbar(); return; }
    await refreshActiveStatus();
    showToast("已切换模型", "ok");
  } catch (e) { showToast(e.message, "error"); renderTopbar(); }
}
async function changeThinking() {
  if (!S.activeThreadId) return;
  const level = $("#thinking-select").value;
  if (!level) return;
  try {
    const r = await post("/api/thread/thinking", { thread: S.activeThreadId, level });
    if (!r.ok) { showToast(r.error || "切换思考强度失败", "error"); renderTopbar(); return; }
    await refreshActiveStatus();
    showToast("思考强度：" + $("#thinking-select").selectedOptions[0]?.textContent, "ok");
  } catch (e) { showToast(e.message, "error"); renderTopbar(); }
}

/* ================= SSE ================= */
let es = null;
let helloSkipped = false;
function connectSSE() {
  es = new EventSource("/api/events");
  es.onopen = () => { S.connected = true; renderTopbar(); renderSidebar(); };
  es.onerror = () => {
    S.connected = false; renderTopbar(); renderSidebar();
    setStatusText("连接中断，正在重连…");
  };
  es.onmessage = (e) => {
    let ev; try { ev = JSON.parse(e.data); } catch { return; }
    try { handleEvent(ev); } catch (err) { console.error("handleEvent error", err); }
  };
}
function handleHello(ev) {
  S.connected = true;
  // 首次连接或重连时，以服务端未决弹窗列表为准恢复/校准审批弹窗（刷新页面不再丢审批）
  if (Array.isArray(ev.pendingDialogs)) syncDialogsFromServer(ev.pendingDialogs);
  renderTopbar(); renderSidebar();
  if (!S.bootstrapped) return;
  if (!helloSkipped) { helloSkipped = true; return; }
  refreshOverview();
  if (S.activeThreadId && S.threads.some((t) => t.id === S.activeThreadId)) reloadActiveThread(true);
  else if (S.projectId) activateProject(S.projectId);
  refreshPanelData();
}
function updateThreadMeta(meta) {
  if (!meta) return;
  const idx = S.threads.findIndex((t) => t.id === meta.id);
  if (idx >= 0) S.threads[idx] = Object.assign({}, S.threads[idx], meta);
  else if (meta.projectId === S.projectId) S.threads.push(meta);
}
const qaThreads=new Set();
function updateBadge(id){
  const t=S.threads.find(t=>t.id===id);
  const item=$$("#thread-list .session-item").find(el=>el.dataset.thread===id);
  if(t&&item)paintActivity(item,t,S.dialogs.some(d=>d.threadId===id),qaThreads.has(id));
}
document.addEventListener("pi-qa",e=>{
  const {id,running}=e.detail;
  if(running)qaThreads.add(id);else qaThreads.delete(id);
  updateBadge(id);
});
function handleEvent(ev) {
  if(ev.activity!==undefined){
    const t=S.threads.find(t=>t.id===ev.threadId);
    if(t){t.activity=ev.activity;updateBadge(t.id);}
  }
  switch (ev.type) {
    case "hello": handleHello(ev); return;
    case "qa_activity":
      if(ev.running)qaThreads.add(ev.threadId);else qaThreads.delete(ev.threadId);
      updateBadge(ev.threadId);return;
    case "settings":
      // 设置支持按项目覆盖：重取当前项目生效值，避免全局广播直接覆盖当前项目的覆盖设置
      refreshOverview().then(() => {
        if (!S.settings.restateConfirm && S.restate) abandonPendingRestate();
        renderTopbar(); renderComposer();
      }).catch(() => {});
      return;
    case "thread_added":
      if (ev.thread && ev.thread.projectId === S.projectId) {
        if (!S.threads.some((t) => t.id === ev.thread.id)) S.threads.push(ev.thread);
        renderSidebar();
      }
      return;
    case "thread_removed":
      qaThreads.delete(ev.threadId);
      S.threads = S.threads.filter((t) => t.id !== ev.threadId);
      terminalEntriesByThread.delete(ev.threadId);
      for (const d of S.dialogs.slice()) if (d.threadId === ev.threadId) removeDialog(ev.threadId, d.id);
      if (ev.threadId === S.activeThreadId) {
        S.activeThreadId = null; S.streaming = false; S.restate = null;
        if(ev.reason==="closed")showToast("已关闭会话","ok");
        else showToast("会话进程已退出",ev.reason==="evicted"?"warn":"error");
        renderTopbar(); renderComposer(); renderMessages(); renderPlanUI();
      }
      renderSidebar();
      return;
    case "thread_meta":
      updateThreadMeta(ev.meta);
      if (ev.threadId === S.activeThreadId && ev.meta) {
        const prevFile = S.meta && S.meta.sessionFile;
        S.meta = Object.assign({}, S.meta || {}, ev.meta);
        S.streaming = !!ev.meta.streaming;
        renderTopbar();
        if (prevFile !== ev.meta.sessionFile) refreshOverviewDebounced();
      }
      renderSidebar();
      return;
    case "plan_state": {
      const t = S.threads.find((x) => x.id === ev.threadId);
      if (t) t.planMode = !!ev.planMode;
      if (ev.threadId === S.activeThreadId) { S.planMode = !!ev.planMode; renderPlanUI(); renderTopbar(); }
      renderSidebar();
      return;
    }
    case "extension_ui_request": enqueueDialog(ev); return;
    case "extension_ui_expired": removeDialog(ev.threadId, ev.id); return;
    case "pi_notify":
      showToast(ev.message || "", ev.notifyType === "error" ? "error" : ev.notifyType === "warning" ? "warn" : "ok");
      return;
    case "pi_log": showToast(ev.text || "pi 输出异常", "error"); return;
    case "thread_exit": showToast("pi 进程已退出" + (ev.stderr ? "：" + String(ev.stderr).slice(-200) : ""), "error"); return;
    case "extension_error": showToast("扩展错误：" + (ev.error || ev.message || "未知"), "error"); return;
    default: break;
  }
  if (ev.threadId && ev.threadId !== S.activeThreadId) {
    if (ev.type === "agent_start" || ev.type === "agent_settled") {
      const t = S.threads.find((x) => x.id === ev.threadId);
      if (t) { t.streaming = ev.type === "agent_start"; renderSidebar(); }
      if (ev.type === "agent_settled") refreshOverviewDebounced();
    }
    return;
  }
  if (activeBootLoad && BOOT_QUEUED_TYPES.has(ev.type)) { activeBootLoad.queue.push(ev); return; }
  applyActiveThreadEvent(ev);
}
function applyActiveThreadEvent(ev) {
  switch (ev.type) {
    case "agent_start":
      S.streaming = true; setStatusText("pi 正在工作…"); updateComposer(); renderTopbar();
      { const t = S.threads.find((x) => x.id === ev.threadId); if (t) { t.streaming = true; renderSidebar(); } }
      break;
    case "agent_settled":
      S.streaming = false; S.assistantStream = null;
      if (S.messages.length) { const lastA = [...S.messages].reverse().find((x) => x.role === "assistant" && x._streaming); if (lastA) { lastA._streaming = false; scheduleRefresh(lastA); } }
      setStatusText("就绪"); updateComposer(); renderTopbar();
      { const t = S.threads.find((x) => x.id === ev.threadId); if (t) { t.streaming = false; renderSidebar(); } }
      if (!bulkReplaying) refreshActiveStatus();
      refreshOverviewDebounced();
      if (S.panelTab === "changes" && S.rightPanelOpen) loadGitStatus(true);
      if (S.panelTab === "tree" && S.rightPanelOpen) loadTree();
      break;
    case "message_start": onMessageStart(ev.message); break;
    case "message_update": onMessageUpdate(ev); break;
    case "message_end": onMessageEnd(ev.message); refreshNextStep?.(); break;
    case "tool_execution_start": onToolStart(ev); break;
    case "tool_execution_update": onToolUpdate(ev); break;
    case "tool_execution_end": onToolEnd(ev); break;
    case "queue_update": renderQueueHint(ev); break;
    case "compaction_start": setStatusText("正在压缩上下文…"); break;
    case "compaction_end": setStatusText(S.streaming ? "pi 正在工作…" : "就绪"); break;
    case "auto_retry_start": setStatusText("请求出错，正在自动重试…"); break;
    case "auto_retry_end": setStatusText(S.streaming ? "pi 正在工作…" : "就绪"); break;
    case "thinking_level_changed": refreshActiveStatus(); break;
    case "session_info_changed": refreshOverviewDebounced(); break;
    case "term_start":
      S.terminal.entries.push({ reqId: ev.reqId, command: ev.command || "", output: "", running: true, exitCode: null });
      renderTerminal();
      break;
    case "bash_execution_update": {
      const en = S.terminal.entries.find((x) => x.reqId === ev.id);
      if (en) { en.output += ev.delta || ""; renderTerminal(); }
      break;
    }
    case "term_end": {
      let en = S.terminal.entries.find((x) => x.reqId === ev.reqId);
      if (!en) { en = { reqId: ev.reqId, command: "", output: "" }; S.terminal.entries.push(en); }
      en.running = false;
      en.exitCode = ev.exitCode == null ? null : ev.exitCode;
      en.cancelled = !!ev.cancelled;
      en.truncated = !!ev.truncated;
      en.error = ev.error || null;
      if (ev.output) en.output = ev.output;
      renderTerminal();
      break;
    }
    default: break;
  }
}

/* ================= 启动 & 事件绑定 ================= */
function renderAll() {
  renderSidebar(); renderTopbar(); renderPlanUI(); renderMessages(); renderComposer(); renderPanel(); renderTerminal();
}
function bindEvents() {
  $("#btn-new-thread").addEventListener("click", () => createThread("local"));
  $("#btn-new-worktree").addEventListener("click", () => createThread("worktree"));
  $("#project-select").addEventListener("change", (e) => { activateProject(e.target.value); });
  projectsView=projectPage({S,getJson,post,activateProject,refreshOverview,closeSidebarMobile});
  $("#session-search").addEventListener("input", (e) => { S.sidebarSearch = e.target.value; renderSidebar(); });
  $("#btn-refresh-sessions").addEventListener("click", () => refreshOverview());
  const toggleSide = () => {
    if (window.innerWidth > 900) document.body.classList.toggle("compact");
    else {
      $("#sidebar").classList.toggle("open");
      $("#sidebar-scrim").classList.toggle("show");
    }
  };
  $("#btn-toggle-sidebar").onclick = $("#collapse").onclick = toggleSide;
  window.applyPiAppearance();
  window.piMemory=setupMemory({S,getJson,post,showToast,showModal,closeSidebarMobile});
  refreshNextStep=bindNextStep(S,extractText);
  $("#btn-blocks").onclick=()=>{
    if(S.modalOpen)return;
    showModal((modal,close)=>openBlocks({modal,close,S,getJson,post,showToast,insertAtCursor}),true);
  };
  const openCenter=(initialId)=>{
    if(S.modalOpen)return;
    closeSidebarMobile();
    showModal((modal,close)=>deliveryCenter({modal,close,S,getJson,post,showToast,renderMarkdown,
      startDocument:args=>window.__piPlusLibrary.startDocument(args),initialId}),true);
  };
  $("#btn-deliveries").onclick=()=>openCenter();
  window.addEventListener("open-delivery",e=>openCenter(e.detail));
  $("#btn-statistics").onclick = () => {
    if (S.modalOpen) return;
    closeSidebarMobile();
    showModal((modal,close) => statistics(modal,close,getJson),true);
  };
  $("#preferences").onclick = openSettingsModal;
  $("#theme").onclick = () => {
    localStorage.setItem("piweb.theme",document.body.classList.contains("dark")?"light":"dark");
    window.applyPiAppearance();
  };
  if (!navigator.platform.includes("Mac")) $("#preferences kbd").textContent="Ctrl ,";
  document.addEventListener("keydown", e => {
    if ((e.metaKey || e.ctrlKey) && e.code==="Comma" && !e.repeat && !e.isComposing) {
      e.preventDefault(); openSettingsModal();
    }
  });
  document.addEventListener("keydown", e => {
    if (!document.querySelector("#library-panel:not(.hidden),.lib-preview-overlay:not(.hidden),.lib-confirm-overlay:not(.hidden)") && !e.isComposing && e.altKey && e.code === "KeyN" && !e.repeat && !$("#modal-root").childElementCount) {
      e.preventDefault();
      $("#btn-new-thread").click();
    }
  });
  for (const b of $$(".suggestions button")) b.onclick = () => {
    if(!b.dataset.prompt){ $("#btn-library")?.click();return; }
    insertAtCursor(b.dataset.prompt);
    $("#input").focus();
    autoGrow();
  };
  $("#sidebar-scrim").addEventListener("click", closeSidebarMobile);

  $("#btn-rename").addEventListener("click", renameModal);
  $("#model-select").addEventListener("change", changeModel);
  $("#thinking-select").addEventListener("change", changeThinking);
  $("#btn-plan").addEventListener("click", togglePlan);
  $("#approval-select").addEventListener("change", changeApproval);
  $("#btn-panel").addEventListener("click", () => {
    S.rightPanelOpen = !S.rightPanelOpen;

    renderPanel();
    if (S.rightPanelOpen) refreshPanelData();
  });
  $("#btn-close-panel").addEventListener("click", () => { S.rightPanelOpen = false; renderPanel(); });
  $(".panel-tabs").addEventListener("click", (e) => {
    const b = e.target.closest(".panel-tab");
    if (!b) return;
    S.panelTab = b.dataset.tab;

    renderPanel();
    refreshPanelData();
  });
  $("#btn-terminal").addEventListener("click", () => toggleTerminal());
  $("#btn-term-close").addEventListener("click", () => toggleTerminal(false));
  $("#btn-term-clear").addEventListener("click", () => { S.terminal.entries = []; renderTerminal(); });
  $("#btn-term-run").addEventListener("click", runTerminalCommand);
  $("#btn-term-abort").addEventListener("click", async () => {
    if (!S.activeThreadId) return;
    try { await post("/api/thread/bash/abort", { thread: S.activeThreadId }); } catch (e) { showToast(e.message, "error"); }
  });
  $("#terminal-input").addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    const input = e.target;
    if (e.key === "Enter") { e.preventDefault(); runTerminalCommand(); return; }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      if (!S.terminal.history.length) return;
      if (S.terminal.histIdx > 0) S.terminal.histIdx--;
      input.value = S.terminal.history[S.terminal.histIdx] || "";
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (S.terminal.histIdx < S.terminal.history.length - 1) { S.terminal.histIdx++; input.value = S.terminal.history[S.terminal.histIdx] || ""; }
      else { S.terminal.histIdx = S.terminal.history.length; input.value = ""; }
    }
  });

  const moreBtn = $("#btn-more"), moreMenu = $("#more-menu");
  const syncMore=()=>moreBtn.setAttribute("aria-expanded",String(!moreMenu.classList.contains("hidden")));
  syncMore();
  new MutationObserver(syncMore).observe(moreMenu,{attributes:true,attributeFilter:["class"]});
  moreBtn.addEventListener("click", (e) => { e.stopPropagation(); moreMenu.classList.toggle("hidden"); });
  moreMenu.addEventListener("click", async (e) => {
    const b = e.target.closest("button[data-action]");
    if (!b) return;
    moreMenu.classList.add("hidden");
    const action = b.dataset.action;
    if (action === "rename") renameModal();
    else if (action === "compact") compactThread();
    else if (action === "export") exportThread();
    else if (action === "clone") doClone();
    else if (action === "toggle-restate") toggleRestate();
    else if (action === "open-settings") openSettingsModal();
    else if (action === "close-thread") { if (S.activeThreadId) closeThread(S.activeThreadId); }
  });
  document.addEventListener("click", (e) => {
    if (!moreMenu.classList.contains("hidden") && !e.target.closest(".menu-wrap")) moreMenu.classList.add("hidden");
  });

  const input = $("#input");
  input.addEventListener("input", () => { autoGrow(); refreshAutocomplete(); });
  input.addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (S.ac.open && S.ac.items.length) {
      if (e.key === "ArrowDown") { e.preventDefault(); S.ac.index = (S.ac.index + 1) % S.ac.items.length; renderAutocomplete(); return; }
      if (e.key === "ArrowUp") { e.preventDefault(); S.ac.index = (S.ac.index - 1 + S.ac.items.length) % S.ac.items.length; renderAutocomplete(); return; }
      if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); selectAc(); return; }
      if (e.key === "Escape") { e.preventDefault(); closeAutocomplete(); return; }
    }
    if (e.key === "Enter" && !e.shiftKey && (localStorage.getItem("piweb.sendKey") !== "mod" || e.metaKey || e.ctrlKey)) { e.preventDefault(); sendPrompt(); return; }
    if (e.key === "Escape") {
      if (S.ac.open) { closeAutocomplete(); e.stopPropagation(); }
    }
  });
  input.addEventListener("paste", async (e) => {
    const items = (e.clipboardData && e.clipboardData.items) || [];
    const files = [];
    for (const it of items) {
      if (it.kind === "file" && String(it.type || "").startsWith("image/")) {
        const f = it.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length) {
      e.preventDefault();
      for (const f of files) await addImageFile(f);
    }
  });
  $("#btn-attach").addEventListener("click", () => $("#file-input").click());
  $("#file-input").addEventListener("change", async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = "";
    for (const f of files) await addImageFile(f);
  });
  $("#btn-send").addEventListener("click", sendPrompt);
  $("#btn-stop").addEventListener("click", stopRun);

  $("#jump-end").onclick = () => { scrollToBottom(); S.autoScroll = true; $("#jump-end").classList.add("hidden"); };
  $("#messages").addEventListener("scroll", () => {
    const el = $("#messages");
    S.autoScroll = el.scrollHeight - el.scrollTop - el.clientHeight < 90;
    $("#jump-end").classList.toggle("hidden", S.autoScroll);
  });
  // 代码块复制按钮（renderCodeBlock 生成 innerHTML，统一事件委托）
  $("#messages").addEventListener("click", (e) => {
    const b = e.target.closest && e.target.closest(".code-copy");
    if (!b) return;
    e.preventDefault();
    let code = "";
    try { code = decodeURIComponent(b.dataset.copyCode || ""); } catch { code = b.dataset.copyCode || ""; }
    copyText(code).then((ok) => {
      if (!ok) return;
      b.textContent = "已复制";
      setTimeout(() => { b.textContent = "复制"; }, 1200);
    });
  });
  // 窄屏右侧面板遮罩：点面板外关闭
  $("#panel-scrim")?.addEventListener("click", () => {
    S.rightPanelOpen = false;

    renderPanel();
  });
  // 从宽屏缩到窄屏时自动收起右侧面板，避免遮挡主聊天
  const narrowMq = window.matchMedia("(max-width: 900px)");
  const onNarrowChange = (e) => {
    if (e.matches && S.rightPanelOpen) { S.rightPanelOpen = false; renderPanel(); }
    else updatePanelScrim();
  };
  if (narrowMq.addEventListener) narrowMq.addEventListener("change", onNarrowChange);
  else if (narrowMq.addListener) narrowMq.addListener(onNarrowChange);
  document.addEventListener("keydown", (e) => {
    if (!S.modalOpen && e.ctrlKey && !e.metaKey && !e.altKey && (e.key === "\`" || e.code === "Backquote")) {
      e.preventDefault();
      toggleTerminal();
    }
    if (e.key === "Escape") {
      if(e.isComposing || e.defaultPrevented)return;
      if (!moreMenu.classList.contains("hidden")) { moreMenu.classList.add("hidden"); moreBtn.focus(); return; }
      if (S.modalOpen) {
        // 有弹窗时 Escape 只作用于弹窗本身（审批=稍后处理，普通确认框=取消并 resolve(false)），不穿透到底层复述卡片
        if (closeModalFn) { e.preventDefault(); closeModalFn(); }
        return;
      }
      if (e.defaultPrevented || e.target.closest?.("#library-panel")) return;
      if ($("#sidebar").classList.contains("open")) { closeSidebarMobile(); return; }
      if (S.rightPanelOpen && window.innerWidth<=900) { $("#btn-close-panel").click(); return; }
      if (!$("#terminal-drawer").classList.contains("hidden") && e.target.closest("#terminal-drawer")) { toggleTerminal(false); return; }
      if (S.restate) editRestate();
    }
  });
}
/* ================= 设置面板 ================= */
function openSettingsModal() {
  if (document.querySelector("#library-panel:not(.hidden),.lib-preview-overlay:not(.hidden),.lib-confirm-overlay:not(.hidden)"))return;
  if (S.modalOpen) {
    if (document.querySelector("#modal-root .preferences")) closeModalFn?.();
    return;
  }
  closeSidebarMobile();
  showModal((modal, close) => settingsPage({modal, close, S, getJson, post, refreshOverview, renderPanel, refreshPanelData, copyText, showToast, setWrap}), true);
}
function setWrap(enabled) {
  S.codeWrap = enabled;
  localStorage.setItem("piweb.codeWrap",enabled ? "1" : "0");
  for(const el of $$(".code-block,.file-content.with-lines")) el.classList.toggle("wrap",enabled);
}
async function newWorker(projectId, mode) {
  const result = await post("/api/threads", { projectId, mode });
  const model = localStorage.getItem("piweb.newModel");
  if (model) {
    const [provider,...parts] = model.split("::");
    try {
      const res = await post("/api/thread/model", { thread: result.thread.id, provider, modelId:parts.join("::") });
      if (!res.ok) throw new Error(res.error);
    } catch { showToast("首选模型不可用，已保留 pi 默认模型", "warn"); }
  }
  return result;
}
async function boot() {
  bindEvents();
  connectSSE();
  try {
    const saved = localStorage.getItem("piweb.project") || "";
    const ov = await getJson("/api/overview" + (saved ? "?projectId=" + encodeURIComponent(saved) : ""));
    applyOverview(ov);
    const narrow = window.innerWidth <= 900;
    S.rightPanelOpen = !narrow && localStorage.getItem("piweb.panelOpen") === "1";
    S.panelTab = localStorage.getItem("piweb.panelTab") || "files";
    S.codeWrap = localStorage.getItem("piweb.codeWrap") === "1";
    if (S.project && S.project.id) await activateProject(S.project.id);
    S.bootstrapped = true;
    renderAll();
    if (S.panelTab !== "files") refreshPanelData();
  } catch (e) {
    console.error("[pi-web] 初始化失败", e);
    showToast("初始化失败：" + e.message, "error");
    setStatusText("初始化失败");
  }
}
window.__PIWEB__ = {
  state: S,
  get activeThreadId() { return S.activeThreadId; },
  clearComposer() {
    const input = $("#input");
    if (input) { input.value = ""; autoGrow(); }
    S.images = [];
    renderAttachments();
    closeAutocomplete();
    input?.focus();
  },
  restoreComposerText(text) {
    const input = $("#input");
    if (input && !input.value) { input.value = text; autoGrow(); input.focus(); }
  },
  updateComposer,
  showToast,
  scrollToBottom,
  renderMarkdown: (text) => renderMarkdown(text),
  renderMessages: () => renderMessages(),
};
boot();
