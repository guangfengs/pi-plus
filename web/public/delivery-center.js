/**
 * Pi Plus 任务与成果中心（独立前端模块，只依赖注入的参数与固定接口）。
 * 导出 deliveryCenter({ modal, close, S, getJson, post, showToast, renderMarkdown, startDocument, initialId })
 * 所有不可信文本都通过 DOM API / textContent 写入；正文预览只使用注入的 renderMarkdown 并再次白名单清理。
 */

const STATUS_LABELS = {
  running: "运行中",
  review: "待验收",
  done: "已验收",
  failed: "失败",
  stopped: "已停止",
  withdrawn: "已撤回",
};

const POLL_MS = 2000;

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = String(text);
  return node;
}

function errText(e) {
  if (e && e.message) return String(e.message);
  if (e == null) return "未知错误";
  return String(e);
}

function fmtTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const now = new Date();
  const opts = { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false };
  if (d.getFullYear() !== now.getFullYear()) opts.year = "numeric";
  try {
    return d.toLocaleString("zh-CN", opts);
  } catch {
    return d.toLocaleString();
  }
}

function fmtBytes(n) {
  const b = Number(n);
  if (!Number.isFinite(b) || b < 0) return "—";
  if (b < 1024) return Math.round(b) + " B";
  const kb = b / 1024;
  if (kb < 1024) return (kb < 10 ? kb.toFixed(1) : String(Math.round(kb))) + " KB";
  return (kb / 1024).toFixed(1) + " MB";
}

function normalizeId(v) {
  if (v == null) return null;
  if (typeof v === "object") {
    const id = v.id;
    return id == null || String(id) === "" ? null : String(id);
  }
  const s = String(v);
  return s === "" ? null : s;
}

export function deliveryCenter({ modal, close, S, getJson, post, showToast, renderMarkdown, startDocument, initialId }) {
  modal.classList.add("delivery-center");
  modal.setAttribute("aria-label", "任务与成果");

  const projectId = String((S && S.projectId) || (S && S.project && S.project.id) || "");
  const projectName =
    (S && S.project && S.project.name) ||
    (S && Array.isArray(S.projects) && (S.projects.find((p) => p && p.id === projectId) || {}).name) ||
    "";

  let closed = false;
  let pollTimer = null;
  let pollInFlight = false;
  let manualRefreshing = false;
  let observer = null;
  let everConnected = modal.isConnected;
  let root = null;
  let header = null;
  let body = null;
  let newBtn = null;
  let refreshBtn = null;
  let closeBtn = null;
  let confirmOpen = false;
  let confirmEl = null;
  let confirmResolve = null;
  let confirmKeyHandler = null;

  const state = {
    view: "list",
    tasks: [],
    loaded: false,
    loadingError: "",
    filter: "all",
    query: "",
    detailId: "",
    detail: null,
    detailLoading: false,
    detailError: "",
    busy: false,
    actionError: "",
    modifyError: "",
    modifyDraft: "",
    formError: "",
    draft: { goal: "", criteria: "", memories:[] },
  };

  const gone = () => closed || (everConnected && !modal.isConnected);
  const alive = () => !gone();

  function safeToast(text, type) {
    try {
      if (typeof showToast === "function") showToast(text, type || "");
    } catch { /* toast is optional */ }
  }

  /* ---------------- 通用小组件 ---------------- */

  function statusLabel(status) {
    return STATUS_LABELS[status] || "未知状态";
  }

  function statusPill(status) {
    const key = STATUS_LABELS[status] ? status : "unknown";
    const pill = el("span", "dc-st " + key);
    if (status === "running") {
      const spin = el("span", "dc-spin");
      spin.setAttribute("aria-hidden", "true");
      pill.append(spin);
    }
    pill.append(document.createTextNode(statusLabel(status)));
    return pill;
  }

  function taskTitle(t) {
    const title = String((t && t.title) || "").trim();
    if (title) return title;
    const goal = String((t && t.goal) || "").trim();
    if (!goal) return "未命名文稿";
    const first = goal.split(/\n/)[0].trim() || goal;
    return first.length > 48 ? first.slice(0, 48) + "…" : first;
  }

  function actionBtn(label, busyLabel, cls) {
    const b = el("button", "dc-btn " + (cls || ""), label);
    b.type = "button";
    b.dataset.dcAction = "1";
    b.dataset.dcLabel = label;
    b.dataset.dcBusyLabel = busyLabel || label;
    return b;
  }

  function normalBtn(label, cls) {
    const b = el("button", "dc-btn " + (cls || ""), label);
    b.type = "button";
    return b;
  }

  function backBtn(label) {
    const b = el("button", "dc-back", label || "← 全部任务");
    b.type = "button";
    b.dataset.dcBack = "";
    b.dataset.dcLock = "1";
    return b;
  }

  function fieldErrorBox(attr) {
    const box = el("div", "dc-alert error");
    box.setAttribute("role", "alert");
    if (attr) box.setAttribute(attr, "");
    box.hidden = true;
    return box;
  }

  /* ---------------- 确认弹层 ---------------- */

  function finishConfirm(result) {
    if (confirmKeyHandler) {
      try { window.removeEventListener("keydown", confirmKeyHandler, true); } catch { /* ignore */ }
      confirmKeyHandler = null;
    }
    if (confirmEl && confirmEl.parentNode) confirmEl.parentNode.removeChild(confirmEl);
    confirmEl = null;
    if (!confirmOpen) return;
    confirmOpen = false;
    const resolve = confirmResolve;
    confirmResolve = null;
    if (resolve) resolve(!!result);
  }

  function askConfirm({ title, message, okLabel, cancelLabel, danger }) {
    if (confirmOpen) return Promise.resolve(false);
    return new Promise((resolve) => {
      confirmOpen = true;
      confirmResolve = resolve;

      const mask = el("div", "dc-confirm-mask");
      mask.dataset.dcConfirm = "";
      const card = el("div", "dc-confirm-card");
      card.setAttribute("role", "alertdialog");
      card.setAttribute("aria-modal", "true");
      card.setAttribute("aria-label", title || "确认操作");

      const heading = el("strong", "dc-confirm-title", title || "确认操作");
      const msg = el("p", "dc-confirm-msg", message || "");
      const actions = el("div", "dc-confirm-actions");

      const cancel = normalBtn(cancelLabel || "取消", "dc-btn-ghost");
      cancel.dataset.dcConfirmCancel = "";
      const ok = normalBtn(okLabel || "确认", danger ? "dc-btn-danger" : "dc-btn-primary");
      ok.dataset.dcConfirmOk = "";

      cancel.addEventListener("click", () => finishConfirm(false));
      ok.addEventListener("click", () => finishConfirm(true));
      mask.addEventListener("mousedown", (e) => {
        if (e.target === mask) finishConfirm(false);
      });

      actions.append(cancel, ok);
      card.append(heading, msg, actions);
      mask.append(card);

      confirmEl = mask;
      modal.append(mask);

      confirmKeyHandler = (e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          if (typeof e.stopImmediatePropagation === "function") e.stopImmediatePropagation();
          finishConfirm(false);
        }
      };
      window.addEventListener("keydown", confirmKeyHandler, true);
      queueMicrotask(() => {
        try { (danger ? cancel : ok).focus(); } catch { /* ignore */ }
      });
    });
  }

  /* ---------------- 轮询与清理 ---------------- */

  function cleanup() {
    if (closed) return;
    closed = true;
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    if (observer) {
      try { observer.disconnect(); } catch { /* ignore */ }
      observer = null;
    }
    finishConfirm(false);
  }

  function needsPolling() {
    if (!projectId) return false;
    if (state.view === "detail" && (state.detailLoading || (state.detail && state.detail.status === "running"))) return true;
    return state.tasks.some((t) => t && t.status === "running");
  }

  function schedulePoll() {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    if (gone()) return;
    if (!needsPolling()) return;
    pollTimer = setTimeout(pollTick, POLL_MS);
  }

  async function pollTick() {
    pollTimer = null;
    if (gone()) return;
    if (pollInFlight) {
      schedulePoll();
      return;
    }
    if (!projectId) return;
    pollInFlight = true;
    try {
      const data = await getJson("/api/deliveries?projectId=" + encodeURIComponent(projectId));
      if (gone()) return;
      state.tasks = sortTasks(Array.isArray(data && data.tasks) ? data.tasks.slice() : []);
      state.loaded = true;
      state.loadingError = "";
      if (state.view === "list") updateListDynamic();

      if (state.view === "detail" && state.detailId) {
        const item = state.tasks.find((t) => t && t.id === state.detailId);
        const detailRunning = !!(state.detail && state.detail.status === "running");
        const changed = !state.detail || (item && (
          item.updatedAt !== state.detail.updatedAt ||
          item.version !== state.detail.version ||
          item.status !== state.detail.status
        ));
        if (detailRunning || (item && item.status === "running") || changed) {
          try {
            const dd = await getJson(
              "/api/delivery?projectId=" + encodeURIComponent(projectId) + "&id=" + encodeURIComponent(state.detailId)
            );
            if (gone()) return;
            const task = dd && dd.task;
            if (task && state.view === "detail" && state.detailId === String(task.id)) {
              const prev = state.detail;
              const significant = !prev ||
                prev.status !== task.status ||
                prev.version !== task.version ||
                prev.updatedAt !== task.updatedAt ||
                prev.text !== task.text ||
                prev.error !== task.error;
              state.detail = task;
              state.detailLoading = false;
              state.detailError = "";
              syncTask(task, true);
              if (significant && !state.busy && !confirmOpen) {
                const scroll = body ? body.scrollTop : 0;
                render();
                if (body) body.scrollTop = scroll;
              }
            }
          } catch { /* 轮询失败保持现状，下个周期再试 */ }
        }
      }
    } catch { /* 静默轮询失败不打扰 */ }
    finally {
      pollInFlight = false;
      if (!closed && modal.isConnected) schedulePoll();
    }
  }

  /* ---------------- 数据与视图切换 ---------------- */

  function sortTasks(list) {
    return list.slice().sort((a, b) => {
      const au = Date.parse(a && a.updatedAt) || 0;
      const bu = Date.parse(b && b.updatedAt) || 0;
      if (bu !== au) return bu - au;
      const ac = Date.parse(a && a.createdAt) || 0;
      const bc = Date.parse(b && b.createdAt) || 0;
      if (bc !== ac) return bc - ac;
      return String((a && a.id) || "") < String((b && b.id) || "") ? -1 : String((a && a.id) || "") > String((b && b.id) || "") ? 1 : 0;
    });
  }

  function syncTask(t, keepFull) {
    if (!t || !t.id) return;
    const idx = state.tasks.findIndex((x) => x && x.id === t.id);
    const base = Object.assign({}, idx >= 0 ? state.tasks[idx] : {}, t);
    delete base.text;
    if (idx >= 0) state.tasks[idx] = base;
    else state.tasks.push(base);
    state.tasks = sortTasks(state.tasks);
    if (keepFull && state.detail && state.detail.id === t.id) state.detail = t;
  }

  async function refreshList({ silent = false } = {}) {
    if (!projectId) {
      state.loaded = true;
      state.loadingError = "没有当前项目，请先打开一个项目。";
      if (state.view === "list") render();
      return false;
    }
    if (state.view === "list" && !state.loaded) render();
    try {
      const data = await getJson("/api/deliveries?projectId=" + encodeURIComponent(projectId));
      if (gone()) return false;
      state.tasks = sortTasks(Array.isArray(data && data.tasks) ? data.tasks.slice() : []);
      const wasLoaded = state.loaded;
      state.loaded = true;
      state.loadingError = "";
      if (state.view === "list") {
        if (!wasLoaded || !body.querySelector("[data-dc-results]")) render();
        else updateListDynamic();
      }
      schedulePoll();
      return true;
    } catch (e) {
      if (gone()) return false;
      const msg = errText(e);
      if (!state.loaded) {
        state.loaded = true;
        state.loadingError = msg;
        if (state.view === "list") render();
      } else if (!silent) {
        safeToast("读取任务失败：" + msg, "error");
      }
      schedulePoll();
      return false;
    }
  }

  async function loadDetail(id, { soft = false } = {}) {
    if (!projectId) {
      state.detailLoading = false;
      state.detailError = "没有当前项目，请先打开一个项目。";
      if (state.view === "detail") render();
      return;
    }
    if (!soft) {
      state.detailLoading = true;
      state.detailError = "";
    }
    try {
      const data = await getJson(
        "/api/delivery?projectId=" + encodeURIComponent(projectId) + "&id=" + encodeURIComponent(id)
      );
      if (gone()) return;
      if (state.view !== "detail" || state.detailId !== String(id)) return;
      const task = data && data.task;
      if (!task) throw new Error("任务数据为空");
      const changed = !state.detail ||
        state.detail.status !== task.status ||
        state.detail.version !== task.version ||
        state.detail.updatedAt !== task.updatedAt ||
        state.detail.text !== task.text;
      state.detail = task;
      state.detailLoading = false;
      state.detailError = "";
      syncTask(task, true);
      if (!soft || changed) {
        if (!soft) {
          render();
        } else {
          const scroll = body ? body.scrollTop : 0;
          render();
          if (body) body.scrollTop = scroll;
        }
      }
      schedulePoll();
    } catch (e) {
      if (gone()) return;
      if (state.view !== "detail" || state.detailId !== String(id)) return;
      state.detailLoading = false;
      if (soft && state.detail) {
        safeToast("刷新失败：" + errText(e), "error");
        schedulePoll();
        return;
      }
      state.detailError = errText(e);
      render();
    }
  }

  function openNew() {
    if (state.busy) return;
    finishConfirm(false);
    state.view = "new";
    state.formError = "";
    state.actionError = "";
    render();
    if (body) body.scrollTop = 0;
    queueMicrotask(() => {
      const input = body && body.querySelector("[data-dc-goal]");
      if (input) { try { input.focus(); } catch { /* ignore */ } }
    });
  }

  function goList() {
    if (state.busy) return;
    finishConfirm(false);
    state.view = "list";
    state.detail = null;
    state.detailId = "";
    state.detailError = "";
    state.detailLoading = false;
    state.actionError = "";
    state.modifyError = "";
    state.modifyDraft = "";
    render();
    if (body) body.scrollTop = 0;
    refreshList({ silent: true });
  }

  function openDetail(id) {
    const sid = String(id);
    finishConfirm(false);
    state.view = "detail";
    state.detailId = sid;
    state.detail = null;
    state.detailLoading = true;
    state.detailError = "";
    state.actionError = "";
    state.modifyError = "";
    state.modifyDraft = "";
    state.busy = false;
    render();
    if (body) body.scrollTop = 0;
    return loadDetail(sid);
  }

  function goLibrary() {
    cleanup();
    try { close(); } catch { /* ignore */ }
    queueMicrotask(() => {
      const btn = document.querySelector("#btn-library");
      if (btn && typeof btn.click === "function") btn.click();
      else safeToast("请从侧栏打开「查资料」重新选择并确认。", "warn");
    });
  }

  /* ---------------- 预览安全与复制/下载 ---------------- */

  function renderPreview(container, text) {
    let html = "";
    try {
      html = String(renderMarkdown(String(text == null ? "" : text)) || "");
    } catch {
      html = "";
    }
    if (!html) {
      container.textContent = "（正文为空）";
      return;
    }
    const tpl = document.createElement("template");
    tpl.innerHTML = html;
    const dropTags = new Set([
      "SCRIPT", "STYLE", "IFRAME", "FRAME", "OBJECT", "EMBED", "LINK", "META", "BASE",
      "FORM", "INPUT", "TEXTAREA", "SELECT", "OPTION", "SVG", "MATH", "AUDIO", "VIDEO",
      "SOURCE", "CANVAS", "TEMPLATE", "NOSCRIPT",
    ]);
    const walk = (parent) => {
      for (const node of Array.from(parent.childNodes)) {
        if (node.nodeType === 3) continue;
        if (node.nodeType !== 1) { node.remove(); continue; }
        const tag = node.tagName.toUpperCase();
        if (dropTags.has(tag)) { node.remove(); continue; }
        if (tag === "BUTTON") {
          const isCodeCopy = node.classList.contains("code-copy") && node.hasAttribute("data-copy-code");
          if (!isCodeCopy) { node.remove(); continue; }
        }
        for (const attr of Array.from(node.attributes)) {
          const name = attr.name.toLowerCase();
          if (name.startsWith("on") || name === "style" || name === "srcdoc" || name === "formaction") {
            node.removeAttribute(attr.name);
            continue;
          }
          if (name === "href" || name === "src" || name === "xlink:href" || name === "action") {
            const val = attr.value.trim();
            if (!/^(https?:\/\/|#)/i.test(val)) node.removeAttribute(attr.name);
          }
        }
        if (tag === "A" && node.getAttribute("href")) {
          node.setAttribute("target", "_blank");
          node.setAttribute("rel", "noopener noreferrer");
        }
        if (tag === "BUTTON") {
          node.setAttribute("type", "button");
          node.className = "code-copy";
          node.textContent = "复制";
        }
        walk(node);
      }
    };
    walk(tpl.content);
    container.replaceChildren(tpl.content);
  }

  async function copyText(text, okMsg) {
    const str = String(text == null ? "" : text);
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(str);
      } else {
        const ta = document.createElement("textarea");
        ta.value = str;
        ta.setAttribute("readonly", "");
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand("copy");
        ta.remove();
        if (!ok) throw new Error("浏览器不支持复制");
      }
      safeToast(okMsg || "已复制", "ok");
      return true;
    } catch (e) {
      safeToast("复制失败：" + errText(e), "error");
      return false;
    }
  }

  async function downloadMarkdown(t,word=false) {
    const text = String((t && t.text) == null ? "" : t.text);
    const rawTitle = taskTitle(t);
    const safe = rawTitle.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").replace(/\s+/g, " ").trim().slice(0, 60) || "文稿";
    const version = Number(t && t.version) || 0;
    const name = safe + "-v" + version + (word?".docx":".md");
    try {
      let blob;
      if(word){
        const {data}=await post("/api/delivery/word",{projectId,id:t.id,version});
        blob=new Blob([Uint8Array.from(atob(data),c=>c.charCodeAt(0))],{type:"application/vnd.openxmlformats-officedocument.wordprocessingml.document"});
      }else blob=new Blob([text], { type: "text/markdown;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      a.style.display = "none";
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => { try { URL.revokeObjectURL(url); } catch { /* ignore */ } }, 1500);
      safeToast(word?"已导出 Word":"已开始下载 Markdown", "ok");
    } catch (e) {
      safeToast("下载失败：" + errText(e), "error");
    }
  }

  function onPreviewClick(e) {
    const target = e.target && e.target.closest ? e.target.closest(".code-copy") : null;
    if (!target) return;
    e.preventDefault();
    const raw = target.getAttribute("data-copy-code") || "";
    let code = raw;
    try { code = decodeURIComponent(raw); } catch { /* 保留原值 */ }
    copyText(code, "已复制代码");
  }

  /* ---------------- 操作 ---------------- */

  function hasResult(t) {
    return Number(t && t.version) > 0;
  }

  function retryBlockedBySource(t) {
    return !hasResult(t) && !!(t && t.source && String(t.source).trim());
  }

  function setFormError(msg) {
    state.formError = msg || "";
    const box = body && body.querySelector("[data-dc-form-error]");
    if (box) {
      box.textContent = state.formError;
      box.hidden = !state.formError;
    }
  }

  function hideFormError() {
    if (!state.formError) return;
    setFormError("");
  }

  async function submitNew() {
    if (state.busy) return;
    const goalEl = body && body.querySelector("[data-dc-goal]");
    const critEl = body && body.querySelector("[data-dc-criteria]");
    const goal = String(goalEl ? goalEl.value : state.draft.goal).trim();
    const criteria = String(critEl ? critEl.value : state.draft.criteria).trim();
    if (!goal) {
      setFormError("请先写下任务目标。");
      if (goalEl) goalEl.focus();
      return;
    }
    if (goal.length > 4000) {
      setFormError("任务目标最多 4000 字，请精简一下。");
      if (goalEl) goalEl.focus();
      return;
    }
    if (criteria.length > 500) {
      setFormError("具体要求最多 500 字，请精简一下。");
      if (critEl) critEl.focus();
      return;
    }
    setFormError("");
    state.busy = true;
    updateBusyUI();
    try {
      const rawId = await startDocument({ message: goal, criteria, id: "", version: 0, memories:state.draft.memories });
      if (!alive()) return;
      const newId = normalizeId(rawId);
      state.busy = false;
      if (newId == null) {
        updateBusyUI();
        safeToast("已取消创建", "");
        return;
      }
      state.draft.memories=[];
      state.draft.goal = "";
      state.draft.criteria = "";
      updateBusyUI();
      safeToast("正在生成文稿", "ok");
      await refreshList({ silent: true });
      if (!alive()) return;
      await openDetail(newId);
    } catch (e) {
      state.busy = false;
      if (!alive()) return;
      updateBusyUI();
      const msg = errText(e);
      setFormError("创建失败：" + msg);
      const g = body.querySelector("[data-dc-goal]");
      if (g) g.focus();
      safeToast("创建失败：" + msg, "error");
    }
  }

  function submitModify() {
    if (state.busy || !state.detail) return;
    const t = state.detail;
    const ta = body && body.querySelector("[data-dc-modify-input]");
    const msg = String(ta ? ta.value : state.modifyDraft || "").trim();
    const showModErr = (text) => {
      state.modifyError = text || "";
      const eb = body && body.querySelector("[data-dc-modify-error]");
      if (eb) {
        eb.textContent = state.modifyError;
        eb.hidden = !state.modifyError;
      }
    };
    if (!msg) {
      showModErr("请先写下这次想怎么修改。");
      if (ta) ta.focus();
      return;
    }
    if (msg.length > 4000) {
      showModErr("修改要求最多 4000 字，请精简一下。");
      if (ta) ta.focus();
      return;
    }
    if (ta) state.modifyDraft = ta.value;
    showModErr("");
    runStartDocument(
      { message: msg, criteria: t.criteria || "", id: t.id, version: t.version },
      { okMsg: "已提交修改，正在生成新版本", kind: "modify" }
    );
  }

  async function runStartDocument(opts, meta) {
    const info = meta || {};
    if (state.busy) return false;
    state.busy = true;
    if (info.kind === "modify") {
      state.modifyError = "";
      const eb = body && body.querySelector("[data-dc-modify-error]");
      if (eb) { eb.hidden = true; eb.textContent = ""; }
    } else {
      state.actionError = "";
      const ae = body && body.querySelector("[data-dc-action-error]");
      if (ae) ae.remove();
    }
    updateBusyUI();
    try {
      const rawId = await startDocument(opts);
      if (!alive()) return false;
      const newId = normalizeId(rawId);
      state.busy = false;
      if (newId == null) {
        updateBusyUI();
        safeToast("已取消", "");
        return false;
      }
      if (info.kind === "modify") state.modifyDraft = "";
      updateBusyUI();

      await refreshList({ silent: true });
      if (!alive()) return true;
      await openDetail(newId);
      return true;
    } catch (e) {
      state.busy = false;
      if (!alive()) return false;
      const msg = errText(e);
      if (info.kind === "modify") state.modifyError = msg;
      else state.actionError = msg;
      rerenderKeepScroll();
      if (info.kind === "modify") {
        const ta = body && body.querySelector("[data-dc-modify-input]");
        if (ta) { try { ta.focus({ preventScroll: true }); } catch { /* ignore */ } }
      }
      safeToast("操作失败：" + msg, "error");
      return false;
    }
  }

  async function runAction(action, extra, okMsg) {
    if (state.busy || !state.detail) return;
    const t = state.detail;
    state.busy = true;
    state.actionError = "";
    updateBusyUI();
    try {
      const payload = { projectId, id: t.id, action, expectedVersion: t.version };
      if (extra && typeof extra === "object") Object.assign(payload, extra);
      const r = await post("/api/delivery/action", payload);
      if (!alive()) return;
      state.busy = false;
      const task = r && r.task;
      if (task && typeof task.text === "string") {
        state.detail = task;
        state.detailLoading = false;
        syncTask(task, true);

        render();
      } else {
        if (task) syncTask(task, false);
        await loadDetail(t.id, { soft: true });
        if (!alive()) return;

      }
      schedulePoll();
    } catch (e) {
      state.busy = false;
      if (!alive()) return;
      const msg = errText(e);
      state.actionError = msg;
      rerenderKeepScroll();
      safeToast("操作失败：" + msg, "error");
      schedulePoll();
    }
  }

  function confirmUndo() {
    const t = state.detail;
    if (!t || state.busy) return;
    const versions = Array.isArray(t.versions) ? t.versions.slice().sort((a, b) => a.version - b.version) : [];
    const idx = versions.findIndex((v) => v.version === t.version);
    const isDone = t.status === "done";
    const title = isDone ? "撤回验收？" : "撤回文稿？";
    let msg;
    if (idx > 0) {
      const prev = versions[idx].previous ?? versions[idx - 1].version;
      msg = "撤回后会回到第 " + prev + " 版，状态变为「待验收」。当前第 " + t.version + " 版不会删除，仍保留在历史版本中。";
    } else if (idx === 0) {
      msg = "撤回后任务会标记为「已撤回」，第 " + t.version + " 版仍保留在历史版本中，不会被删除。";
    } else {
      msg = "撤回后任务会回到上一可用版本，所有历史版本都不会删除。";
    }
    if (isDone) msg = "验收状态将被取消。" + msg;
    askConfirm({ title, message: msg, okLabel: "确认撤回", danger: true }).then((ok) => {
      if (ok && alive() && state.detail && !state.busy) runAction("undo", {}, "已撤回");
    });
  }

  function confirmRestore(version) {
    const t = state.detail;
    if (!t || state.busy) return;
    const n = Number(version);
    if (!Number.isInteger(n) || n <= 0) return;
    const same = n === t.version;
    const msg = same
      ? "将把第 " + n + " 版恢复为「待验收」。所有历史版本都会保留，不会删除。"
      : "将把当前版本切换为第 " + n + " 版并回到「待验收」。当前第 " + t.version + " 版和其他历史版本都会保留，不会删除。";
    askConfirm({ title: "恢复第 " + n + " 版？", message: msg, okLabel: "确认恢复", danger: false }).then((ok) => {
      if (ok && alive() && state.detail && !state.busy) runAction("restore", { version: n }, "已恢复到第 " + n + " 版");
    });
  }

  async function manualRefresh() {
    if (manualRefreshing || state.busy) return;
    manualRefreshing = true;
    refreshBtn.disabled = true;
    refreshBtn.classList.add("dc-spinning-icon");
    try {
      const ok = await refreshList({ silent: true });
      if (alive() && state.view === "detail" && state.detailId) {
        await loadDetail(state.detailId, { soft: true });
      }
      if (!ok && alive()) safeToast("读取失败，请稍后重试", "error");
    } finally {
      manualRefreshing = false;
      if (refreshBtn) {
        refreshBtn.disabled = !!state.busy;
        refreshBtn.classList.remove("dc-spinning-icon");
      }
    }
  }

  /* ---------------- 列表视图 ---------------- */

  function filterCounts() {
    const c = { all: state.tasks.length, running: 0, review: 0, done: 0, problem: 0 };
    for (const t of state.tasks) {
      if (!t) continue;
      if (t.status === "running") c.running++;
      else if (t.status === "review") c.review++;
      else if (t.status === "done") c.done++;
      if (t.status === "failed" || t.status === "stopped" || t.status === "withdrawn") c.problem++;
    }
    return c;
  }

  function updateFilterButtons() {
    if (!body) return;
    const counts = filterCounts();
    for (const b of body.querySelectorAll("[data-dc-filter]")) {
      const key = b.dataset.dcFilter;
      b.setAttribute("aria-pressed", key === state.filter ? "true" : "false");
      const count = b.querySelector(".dc-filter-count");
      if (count) count.textContent = String(counts[key] || 0);
    }
  }

  function emptyOnboarding() {
    const box = el("div", "dc-empty");
    box.dataset.dcEmpty = "onboarding";
    box.append(
      el("div", "dc-empty-ico", "稿"),
      el("h3", null, "还没有文稿任务"),
      el("p", null, "写下你想完成的目标和要求，生成后的文稿会保存在这里。你可以验收、继续修改或恢复历史版本。"),
      el("p", "dc-empty-tip", "已经在「查资料」选了片段？发送后在核对页点「生成文稿」也能创建任务。")
    );
    const cta = normalBtn("新建文稿任务", "dc-btn-primary");
    cta.dataset.dcNew = "empty";
    cta.addEventListener("click", openNew);
    box.append(cta);
    return box;
  }

  function errorState(title, message, retry, retryLabel) {
    const box = el("div", "dc-empty dc-error-state");
    box.dataset.dcEmpty = "error";
    box.append(el("div", "dc-empty-ico", "!"), el("h3", null, title), el("p", null, message || "请稍后重试。"));
    if (retry) {
      const b = normalBtn(retryLabel || "重试", "dc-btn-primary");
      b.dataset.dcRetryLoad = "";
      b.addEventListener("click", retry);
      box.append(b);
    }
    return box;
  }

  function taskCard(t) {
    const card = el("button", "dc-card");
    card.type = "button";
    card.dataset.dcTask = String(t.id);
    const titleText = taskTitle(t);
    card.setAttribute("aria-label", "打开任务：" + titleText);
    card.addEventListener("click", () => openDetail(t.id));

    const top = el("div", "dc-card-top");
    top.append(statusPill(t.status));
    const title = el("span", "dc-card-title", titleText);
    title.title = titleText;
    top.append(title);
    if (Number(t.version) > 0) top.append(el("span", "dc-vchip", "第 " + Number(t.version) + " 版"));
    card.append(top);

    if (t.goal && t.goal!==t.title) card.append(el("p", "dc-card-goal", t.goal));

    const meta = el("div", "dc-card-meta");
    meta.append(el("span", null, "更新于 " + fmtTime(t.updatedAt)));
    if (t.source) {
      const src = el("span", "dc-card-source", "来源：" + t.source);
      src.title = "来源：" + t.source;
      meta.append(src);
    }
    card.append(meta);
    if (t.error && (t.status === "failed" || t.status === "stopped")) {
      card.append(el("div", "dc-card-err", (t.status === "failed" ? "失败原因：" : "停止说明：") + t.error));
    }
    return card;
  }

  function renderListResults() {
    const box = body && body.querySelector("[data-dc-results]");
    if (!box) return;
    const q = state.query.trim().toLowerCase();
    const list = state.tasks.filter((t) => {
      if (!t) return false;
      if (state.filter === "running" && t.status !== "running") return false;
      if (state.filter === "review" && t.status !== "review") return false;
      if (state.filter === "done" && t.status !== "done") return false;
      if (state.filter === "problem" && !["failed", "stopped", "withdrawn"].includes(t.status)) return false;
      if (!q) return true;
      const hay = [t.title, t.goal, t.criteria, t.source, t.model].filter(Boolean).join("\n").toLowerCase();
      return hay.includes(q);
    });
    box.replaceChildren();
    if (!state.tasks.length) {
      box.append(emptyOnboarding());
      return;
    }
    if (!list.length) {
      const empty = el("div", "dc-empty");
      empty.dataset.dcEmpty = "no-match";
      empty.append(
        el("div", "dc-empty-ico", "⌕"),
        el("h3", null, "没有符合条件的任务"),
        el("p", null, q ? "换个关键词，或清除筛选后再看看。" : "这个分类下暂时没有任务。")
      );
      const clear = normalBtn("清除筛选", "");
      clear.dataset.dcClear = "";
      clear.addEventListener("click", () => {
        state.filter = "all";
        state.query = "";
        const inp = body.querySelector("[data-dc-search]");
        if (inp) inp.value = "";
        updateFilterButtons();
        renderListResults();
      });
      empty.append(clear);
      box.append(empty);
      return;
    }
    const listEl = el("div", "dc-list");
    for (const t of list) listEl.append(taskCard(t));
    box.append(listEl);
  }

  function updateListDynamic() {
    if (state.view !== "list" || !body) return;
    if (!body.querySelector("[data-dc-results]")) { render(); return; }
    updateFilterButtons();
    renderListResults();
  }

  function renderList() {
    if (!body) return;
    const view = el("section", "dc-view dc-list-view");
    view.dataset.dcListView = "";
    if (!projectId) {
      view.append(errorState("没有打开的项目", "请先在左侧选择一个项目，再查看任务与成果。", null));
      body.replaceChildren(view);
      return;
    }
    if (!state.loaded) {
      const loading = el("div", "dc-loading");
      const spin = el("span", "dc-spin dc-spin-lg");
      spin.setAttribute("aria-hidden", "true");
      loading.append(spin, el("span", null, "正在读取任务…"));
      view.append(loading);
      body.replaceChildren(view);
      return;
    }
    if (state.loadingError && state.tasks.length === 0) {
      view.append(errorState("读取任务失败", state.loadingError, () => {
        state.loaded = false;
        state.loadingError = "";
        render();
        refreshList();
      }, "重试"));
      body.replaceChildren(view);
      return;
    }

    const toolbar = el("div", "dc-toolbar");
    const row = el("div", "dc-toolbar-row");
    const filters = el("div", "dc-filters");
    filters.setAttribute("role", "group");
    filters.setAttribute("aria-label", "筛选任务");
    const defs = [["all", "全部任务"], ["running", "运行中"], ["review", "待验收"], ["done", "已验收"], ["problem", "有问题"]];
    for (const [key, label] of defs) {
      const b = el("button", "dc-filter");
      b.type = "button";
      b.dataset.dcFilter = key;
      b.append(el("span", null, label), el("span", "dc-filter-count", "0"));
      b.addEventListener("click", () => {
        if (state.filter === key) return;
        state.filter = key;
        updateFilterButtons();
        renderListResults();
      });
      filters.append(b);
    }
    const searchWrap = el("div", "dc-search-wrap");
    const input = document.createElement("input");
    input.type = "search";
    input.className = "dc-search";
    input.placeholder = "搜索标题、目标或来源";
    input.setAttribute("aria-label", "搜索任务");
    input.dataset.dcSearch = "";
    input.value = state.query;
    input.addEventListener("input", () => {
      state.query = input.value;
      renderListResults();
    });
    searchWrap.append(input);
    row.append(filters, searchWrap);
    toolbar.append(row, el("p", "dc-hint-line", "点开任意任务，查看文稿、验收、撤回或继续修改。"));

    const results = el("div", "dc-results");
    results.dataset.dcResults = "";
    view.append(toolbar, results);
    body.replaceChildren(view);
    updateFilterButtons();
    renderListResults();
  }

  /* ---------------- 新建视图 ---------------- */

  function renderNew() {
    const view = el("section", "dc-view dc-new-view");
    view.dataset.dcNewView = "";
    const back = backBtn("← 返回全部任务");
    back.addEventListener("click", () => { if (!state.busy) goList(); });
    view.append(back);

    const head = el("div");
    head.append(
      el("h2", "dc-page-title", "新建文稿任务"),
      el("p", "dc-page-desc", "用平常的话写下你要完成什么。生成后会出现在列表里，由你检查内容后再决定是否验收。")
    );
    view.append(head);

    const form = el("form", "dc-form");
    form.dataset.dcForm = "";
    form.noValidate = true;
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      submitNew();
    });

    const goalField = el("div", "dc-field");
    const goalHead = el("div", "dc-field-head");
    const goalLabel = el("label", "dc-label");
    goalLabel.setAttribute("for", "dc-goal-input");
    goalLabel.append(document.createTextNode("任务目标"), el("span", "dc-req", "*"));
    const goalCount = el("span", "dc-count");
    goalCount.dataset.dcGoalCount = "";
    goalHead.append(goalLabel, goalCount);
    const goalInput = document.createElement("textarea");
    goalInput.id = "dc-goal-input";
    goalInput.className = "dc-textarea";
    goalInput.rows = 5;
    goalInput.maxLength = 4000;
    goalInput.required = true;
    goalInput.dataset.dcGoal = "";
    goalInput.placeholder = "例如：根据这次查到的资料，写一篇 800 字左右的说明稿，讲清楚……";
    goalInput.value = state.draft.goal;
    const syncGoalCount = () => {
      const len = goalInput.value.length;
      goalCount.textContent = len + " / 4000";
      goalCount.classList.toggle("over", len > 4000);
    };
    goalInput.addEventListener("input", () => {
      state.draft.goal = goalInput.value;
      syncGoalCount();
      hideFormError();
    });
    syncGoalCount();
    goalField.append(goalHead, goalInput);

    const critField = el("div", "dc-field");
    const critHead = el("div", "dc-field-head");
    const critLabel = el("label", "dc-label");
    critLabel.setAttribute("for", "dc-criteria-input");
    critLabel.append(document.createTextNode("具体要求（可选）"));
    const critCount = el("span", "dc-count");
    critCount.dataset.dcCriteriaCount = "";
    critHead.append(critLabel, critCount);
    const critInput = document.createElement("textarea");
    critInput.id = "dc-criteria-input";
    critInput.className = "dc-textarea";
    critInput.rows = 3;
    critInput.maxLength = 500;
    critInput.dataset.dcCriteria = "";
    critInput.placeholder = "例如：语气口语化，分三点写，少用专业术语";
    critInput.value = state.draft.criteria;
    const syncCritCount = () => {
      const len = critInput.value.length;
      critCount.textContent = len + " / 500";
      critCount.classList.toggle("over", len > 500);
    };
    critInput.addEventListener("input", () => {
      state.draft.criteria = critInput.value;
      syncCritCount();
      hideFormError();
    });
    syncCritCount();
    critField.append(critHead, critInput);

    const errorBox = fieldErrorBox("data-dc-form-error");
    errorBox.hidden = !state.formError;
    errorBox.textContent = state.formError || "";

    const note = el("div", "dc-note");
    note.append(
      el("span", null, "需要笔记时，先选资料范围，再发送并在核对页点「生成文稿」。")
    );

    const actions = el("div", "dc-form-actions");
    const cancel = normalBtn("取消", "dc-btn-ghost");
    cancel.dataset.dcLock = "1";
    cancel.addEventListener("click", () => { if (!state.busy) goList(); });
    const submit = actionBtn("开始生成", "正在准备…", "dc-btn-primary");
    submit.type = "submit";
    submit.dataset.dcSubmit = "";
    const choose=normalBtn("去选资料","dc-btn-ghost");
    choose.dataset.dcLock="1";
    choose.onclick=()=>{
      if(state.draft.memories.length){
        if(window.piMemory.chosen().length)return setFormError("会话里已有本次记忆，请先处理原选择");
      }
      const draft=document.querySelector("#input");
      const question=[goalInput.value.trim(),critInput.value.trim()].filter(Boolean).join("\n");
      if(question.length>4000)return setFormError("带资料的任务目标和要求合计最多 4000 字");
      if(draft.value.trim()&&draft.value.trim()!==question)return setFormError("输入框里已有草稿，请先处理草稿，以免被覆盖");
      if(question){
        draft.value=question;
        draft.dispatchEvent(new Event("input",{bubbles:true}));
      }
      if(state.draft.memories.length)window.piMemory.use(state.draft.memories);
      goLibrary();
    };
    actions.append(cancel,choose,submit);

    form.append(goalField,critField);
    window.piMemory?.picker(form,state.draft);
    form.append(errorBox,note,actions);
    view.append(form);
    body.replaceChildren(view);
  }

  /* ---------------- 详情视图 ---------------- */

  function infoItem(label, value, wide, muted) {
    const item = el("div", "dc-info-item" + (wide ? " wide" : ""));
    item.append(el("span", "dc-info-label", label));
    item.append(el("p", "dc-info-val" + (muted ? " muted" : ""), value));
    return item;
  }

  function retryButton(t) {
    const retry = actionBtn("重试生成", "正在重试…", "dc-btn-primary");
    retry.dataset.dcRetry = "";
    retry.addEventListener("click", () => {
      runStartDocument(
        { message: t.instruction || t.goal || "", criteria: t.criteria || "", id: t.id, version: t.version },
        { okMsg: "已重新开始生成", kind: "retry" }
      );
    });
    return retry;
  }

  function renderDetail() {
    const view = el("section", "dc-view dc-detail-view");
    view.dataset.dcDetail = "";

    const nav = el("div", "dc-detail-nav");
    const back = backBtn("← 全部任务");
    back.addEventListener("click", () => { if (!state.busy) goList(); });
    nav.append(back);
    view.append(nav);

    if (state.detailLoading && !state.detail) {
      const loading = el("div", "dc-loading");
      const spin = el("span", "dc-spin dc-spin-lg");
      spin.setAttribute("aria-hidden", "true");
      loading.append(spin, el("span", null, "正在读取任务详情…"));
      view.append(loading);
      body.replaceChildren(view);
      return;
    }

    if (state.detailError && !state.detail) {
      const box = errorState("无法读取任务详情", state.detailError, null);
      const retryLoad = normalBtn("重试", "dc-btn-primary");
      retryLoad.dataset.dcDetailRetry = "";
      retryLoad.addEventListener("click", () => {
        if (!state.detailId) return;
        state.detailLoading = true;
        state.detailError = "";
        render();
        loadDetail(state.detailId);
      });
      box.append(retryLoad);
      view.append(box);
      body.replaceChildren(view);
      return;
    }

    const t = state.detail;
    if (!t) {
      view.append(errorState("任务不存在", "没有找到这条任务，可能已被移除。", null));
      body.replaceChildren(view);
      return;
    }

    const status = t.status;
    const version = Number(t.version) || 0;

    if (state.actionError) {
      const alert = el("div", "dc-alert error", state.actionError);
      alert.dataset.dcActionError = "";
      alert.setAttribute("role", "alert");
      view.append(alert);
    }

    const head = el("div", "dc-detail-head");
    head.append(el("h2", "dc-detail-title", taskTitle(t)));
    const badges = el("div", "dc-detail-badges");
    const pill = statusPill(status);
    pill.dataset.dcStatus = status || "";
    badges.append(pill);
    const vchip = el("span", "dc-vchip", version > 0 ? "第 " + version + " 版" : "尚无成果");
    vchip.dataset.dcVersion = String(version);
    badges.append(vchip);
    badges.append(el("span", "dc-updated", "更新于 " + fmtTime(t.updatedAt)));
    head.append(badges);
    if(t.model)badges.append(el("span","dc-updated",t.model));
    view.append(head);

    const info = el("div", "dc-info");
    info.append(
      ...(t.goal && t.goal!==taskTitle(t)?[infoItem("目标", t.goal, true)]:[]),
      infoItem("要求", t.criteria ? String(t.criteria) : "无额外要求", false, !t.criteria),
      infoItem("来源", t.source ? String(t.source) : "未指定来源", false, !t.source)
    );
    view.append(info);

    if (status === "running") {
      const note = el("div", "dc-notice running");
      const spin = el("span", "dc-spin dc-spin-lg");
      spin.setAttribute("aria-hidden", "true");
      const nb = el("div", "dc-notice-body");
      nb.append(
        el("strong", null, "正在生成文稿…"),
        el("p", null, "关闭面板后，任务仍会继续。")
      );
      const stop = actionBtn("停止生成", "停止中…", "dc-btn-danger");
      stop.dataset.dcStop = "";
      stop.addEventListener("click", () => runAction("stop", {}, "已停止生成"));
      note.append(spin, nb, stop);
      view.append(note);
    } else if (status === "failed" || status === "stopped") {
      const isFailed = status === "failed";
      const note = el("div", "dc-notice " + (isFailed ? "error" : "muted"));
      const nb = el("div", "dc-notice-body");
      nb.append(el("strong", null, isFailed ? "生成失败" : "任务已停止"));
      let detailText;
      if (t.error) detailText = (isFailed ? "失败原因：" : "停止说明：") + t.error;
      else detailText = isFailed ? "模型没有返回成果，可以直接重试。" : "任务在完成前被停止，可以直接重试。";
      nb.append(el("p", null, detailText));
      note.append(nb);
      const blocked = retryBlockedBySource(t);
      const hasGoal = !!(t.goal && String(t.goal).trim());
      if (!blocked && hasGoal) {
        note.append(retryButton(t));
        view.append(note);
      } else if (!blocked && !hasGoal) {
        nb.append(el("p", null, "原任务没有保存目标，无法直接重试。"));
        view.append(note);
      } else {
        view.append(note);
        const guard = el("div", "dc-notice warn dc-guard");
        const gb = el("div", "dc-notice-body");
        gb.append(
          el("strong", null, "需要重新从查资料选择并确认"),
          el("p", null, "这个任务使用了查资料的内容，但还没有保存过成果，不能直接重试。请回到「查资料」重新选择片段并确认来源，再点「生成文稿」创建。")
        );
        const lib = actionBtn("去查资料重新选择", "正在打开…", "dc-btn-primary");
        lib.dataset.dcLibrary = "";
        lib.addEventListener("click", goLibrary);
        guard.append(gb, lib);
        view.append(guard);
      }
    } else if (status === "withdrawn") {
      const note = el("div", "dc-notice warn");
      const nb = el("div", "dc-notice-body");
      nb.append(
        el("strong", null, "这个任务已撤回"),
        el("p", null, "当前版本不再作为验收结果。可以在下方历史版本中恢复到任意一版，所有版本都会保留，不会被删除。")
      );
      note.append(nb);
      view.append(note);
    } else if (status === "review" || status === "done") {
      const verified = el("div", "dc-verified");
      verified.dataset.dcVerified = "";
      const mark = el("span", "dc-verified-mark", "✓");
      mark.setAttribute("aria-hidden", "true");
      const vt = el("div", "dc-verified-text");
      const bodyText=t.text.split("\n\n---\n\n本次参考资料")[0];
      const length=Array.from(bodyText.replace(/\s/g,"")).length;
      const blanks=(bodyText.match(/TODO|待填写|待补充|\{\{[^}]+\}\}/gi)||[]).length;
      vt.append(el("strong", null, "文件校验通过 · 正文 "+length+" 字符"));
      if(blanks)vt.append(el("p","dc-alert","发现 "+blanks+" 处可能未填写的内容，请核对。"));
      vt.append(el("p", null, status === "review"
        ? "请核对正文和来源，符合要求后再验收。"
        : "已完成验收。如需调整，可在下方继续修改生成新版本，旧版本会保留。"));
      verified.append(mark, vt);
      view.append(verified);

      const bar = el("div", "dc-actionbar");
      if (status === "review") {
        const accept = actionBtn("验收通过", "验收中…", "dc-btn-primary");
        accept.dataset.dcAccept = "";
        accept.addEventListener("click", () => runAction("accept", {}, "已验收通过"));
        bar.append(accept);
      }
      if(status==="done"&&t.criteria){
        const reuse=normalBtn("沿用这套要求","dc-btn-primary");
        reuse.dataset.dcReuse="";
        reuse.onclick=()=>{
          if(state.draft.criteria&&state.draft.criteria!==t.criteria&&!confirm("用这套要求替换新文稿草稿里的要求？"))return;
          state.draft.criteria=t.criteria;
          openNew();
        };
        bar.append(reuse);
        const remember=normalBtn("存为工作经验","dc-btn-sm");
        remember.dataset.dcRemember="";
        remember.onclick=()=>{
          const text=t.criteria;
          close();
          queueMicrotask(()=>window.piMemory.open({kind:"experience",text,lesson:t.instruction!==t.goal?t.instruction:null}));
        };
        bar.append(remember);
      }
      const undo = actionBtn("撤回", "撤回中…", "dc-btn-danger-ghost");
      undo.dataset.dcUndo = "";
      undo.addEventListener("click", confirmUndo);
      bar.append(undo);
      view.append(bar);
    }

    if (hasResult(t)) {
      const sec = el("section", "dc-body-preview");
      const secHead = el("div", "dc-sec-head");
      secHead.append(el("h3", "dc-sec-title", "文稿正文"), el("span", "dc-sec-sub", "第 " + version + " 版"));
      const secActions = el("div", "dc-sec-actions");
      const copyBtn = normalBtn("复制", "dc-btn-sm");
      copyBtn.dataset.dcCopy = "";
      copyBtn.addEventListener("click", () => copyText(t.text == null ? "" : t.text, "已复制正文"));
      const downloadBtn = normalBtn("下载 Markdown", "dc-btn-sm");
      downloadBtn.dataset.dcDownload = "";
      downloadBtn.addEventListener("click", () => downloadMarkdown(t));
      secActions.append(copyBtn, downloadBtn);
      if(t.word){
        const wordBtn=normalBtn("下载 Word","dc-btn-sm");
        wordBtn.dataset.dcWord="";
        wordBtn.onclick=async()=>{wordBtn.disabled=true;try{await downloadMarkdown(t,true)}finally{wordBtn.disabled=false}};
        secActions.append(wordBtn);
      }
      secHead.append(secActions);
      const preview = el("div", "dc-preview md");
      preview.dataset.dcPreview = "";
      renderPreview(preview, t.text == null ? "" : t.text);
      preview.addEventListener("click", onPreviewClick);
      sec.append(secHead, preview);
      view.append(sec);
    } else if (status !== "running" && status !== "failed" && status !== "stopped" && status !== "withdrawn") {
      // 理论上不会出现：review/done 却没有成果版本
    }

    if ((status === "review" || status === "done") && version > 0) {
      const panel = el("section", "dc-panel dc-modify");
      panel.dataset.dcModifyForm = "";
      panel.append(el("h3", "dc-panel-title", "继续修改"));
      panel.append(el("p", "dc-panel-desc",
        "只发送当前第 " + version + " 版文稿和这次修改要求给当前会话模型，不会重新读取笔记。每次修改都会保存为新版本，旧版本不会删除。"));
      const fieldHead = el("div", "dc-field-head");
      const lab = el("label", "dc-label", "修改要求");
      lab.setAttribute("for", "dc-modify-input");
      const count = el("span", "dc-count");
      count.dataset.dcModifyCount = "";
      fieldHead.append(lab, count);
      const ta = document.createElement("textarea");
      ta.id = "dc-modify-input";
      ta.className = "dc-textarea";
      ta.rows = 3;
      ta.maxLength = 4000;
      ta.dataset.dcModifyInput = "";
      ta.placeholder = "例如：把结论放在最前面，第二部分再精简一些。";
      ta.value = state.modifyDraft || "";
      const syncCount = () => {
        const len = ta.value.length;
        count.textContent = len + " / 4000";
        count.classList.toggle("over", len > 4000);
      };
      ta.addEventListener("input", () => {
        state.modifyDraft = ta.value;
        syncCount();
        if (state.modifyError) {
          state.modifyError = "";
          const eb = panel.querySelector("[data-dc-modify-error]");
          if (eb) { eb.hidden = true; eb.textContent = ""; }
        }
      });
      syncCount();
      const mErr = fieldErrorBox("data-dc-modify-error");
      mErr.hidden = !state.modifyError;
      mErr.textContent = state.modifyError || "";
      const foot = el("div", "dc-form-actions");
      const submit = actionBtn("生成新版本", "正在提交…", "dc-btn-primary");
      submit.dataset.dcModifySubmit = "";
      submit.addEventListener("click", submitModify);
      foot.append(submit);
      panel.append(fieldHead, ta, mErr, foot);
      view.append(panel);
    }

    if (Array.isArray(t.versions) && t.versions.length) {
      const panel = el("section", "dc-panel dc-history");
      panel.dataset.dcHistory = "";
      panel.append(el("h3", "dc-panel-title", "历史版本"));
      panel.append(el("p", "dc-panel-desc", "撤回或恢复后，历史版本仍会保留。"));
      const listEl = el("div", "dc-history-list");
      const sorted = t.versions.slice().sort((a, b) => b.version - a.version);
      for (const v of sorted) {
        const row = el("div", "dc-hist-row");
        const main = el("div", "dc-hist-main");
        const htitle = el("div", "dc-hist-title");
        htitle.append(el("span", null, "第 " + v.version + " 版"));
        if (v.version === version) htitle.append(el("span", "dc-current-tag", "当前"));
        main.append(htitle, el("div", "dc-hist-meta", fmtTime(v.createdAt) + " · " + fmtBytes(v.bytes)));
        row.append(main);
        const canRestore = status !== "running" && (v.version !== version || ["withdrawn","failed","stopped"].includes(status));
        if (canRestore) {
          const rb = actionBtn("恢复到此版本", "恢复中…", "dc-btn-sm");
          rb.dataset.dcRestore = String(v.version);
          rb.addEventListener("click", () => confirmRestore(v.version));
          row.append(rb);
        }
        listEl.append(row);
      }
      panel.append(listEl);
      view.append(panel);
    }

    body.replaceChildren(view);
  }

  /* ---------------- 壳与总渲染 ---------------- */

  function updateBusyUI() {
    if (!body) return;
    for (const b of body.querySelectorAll("button[data-dc-action]")) {
      b.disabled = !!state.busy;
      b.textContent = state.busy ? (b.dataset.dcBusyLabel || b.dataset.dcLabel || "") : (b.dataset.dcLabel || "");
    }
    for (const n of body.querySelectorAll("[data-dc-lock]")) {
      n.disabled = !!state.busy;
    }
    for (const ta of body.querySelectorAll("textarea.dc-textarea")) {
      ta.disabled = !!state.busy;
    }
    for (const inp of body.querySelectorAll("input.dc-search")) {
      inp.disabled = !!state.busy;
    }
    if (refreshBtn) refreshBtn.disabled = !!state.busy || manualRefreshing;
  }

  function render() {
    if (!body) return;
    if (newBtn) newBtn.hidden = state.view !== "list";
    if (state.view === "list") renderList();
    else if (state.view === "new") renderNew();
    else renderDetail();
    updateBusyUI();
  }

  function rerenderKeepScroll() {
    const scroll = body ? body.scrollTop : 0;
    render();
    if (body) body.scrollTop = scroll;
  }

  function buildShell() {
    root = el("div", "dc-root");
    header = el("header", "dc-head");
    const headMain = el("div", "dc-head-main");
    const mark = el("span", "dc-mark", "稿");
    mark.setAttribute("aria-hidden", "true");
    const titles = el("div", "dc-head-titles");
    const title = el("strong", "dc-head-title", "任务与成果");
    const sub = el("span", "dc-head-sub", "当前项目" + (projectName ? " · " + projectName : (projectId ? "" : " · 未选择")));
    sub.dataset.dcProject = projectId;
    titles.append(title, sub);
    headMain.append(mark, titles);

    const actions = el("div", "dc-head-actions");
    newBtn = el("button", "dc-btn dc-btn-primary dc-btn-new", "＋ 新建文稿任务");
    newBtn.type = "button";
    newBtn.dataset.dcNew = "header";
    newBtn.addEventListener("click", () => {
      if (state.view !== "new" && !state.busy) openNew();
    });
    refreshBtn = el("button", "dc-icon-btn", "↻");
    refreshBtn.type = "button";
    refreshBtn.dataset.dcRefresh = "";
    refreshBtn.title = "刷新";
    refreshBtn.setAttribute("aria-label", "刷新任务");
    refreshBtn.addEventListener("click", manualRefresh);
    closeBtn = el("button", "dc-icon-btn dc-icon-close", "×");
    closeBtn.type = "button";
    closeBtn.dataset.dcClose = "";
    closeBtn.title = "关闭";
    closeBtn.setAttribute("aria-label", "关闭任务与成果");
    closeBtn.addEventListener("click", () => {
      cleanup();
      try { close(); } catch { /* ignore */ }
    });
    actions.append(newBtn, refreshBtn, closeBtn);
    header.append(headMain, actions);

    body = el("main", "dc-body");
    root.append(header, body);
    modal.replaceChildren(root);
  }

  /* ---------------- 初始化 ---------------- */

  buildShell();
  try {
    observer = new MutationObserver(() => {
      if (modal.isConnected) {
        everConnected = true;
        return;
      }
      if (everConnected) cleanup();
    });
    observer.observe(document.body, { childList: true, subtree: true });
  } catch { /* MutationObserver 不可用时依靠轮询内的连接检查 */ }

  const initId = initialId != null && String(initialId) !== "" ? String(initialId) : "";
  if (initId) {
    state.view = "detail";
    state.detailId = initId;
    state.detailLoading = true;
    render();
    loadDetail(initId);
  } else {
    render();
    refreshList();
  }
}
