/**
 * Pi Plus 个人资料库 · 第一/二轮前端独立模块
 * 第一轮：连接、检索、原文预览；第二轮：会话级资料参考、受限问答、来源、历史、确认、手选。
 * 仅调用 /api/library/*；问答通过服务端独立 PI_BIN -p 子进程完成，本模块不触碰普通线程消息。
 */
const API = "/api/library/";
const DEFAULT_PLACEHOLDER = "描述你的任务，@ 引用文件，/ 使用命令";
const state = {
  open: false, libraries: [], selectedId: null, busy: false,
  status: null,
  query: "", results: null, searching: false, searchError: null,
  files: null, filesLoading: false, showFiles: false, pickHint: false,
  preview: null,
  confirmRemove: null,
  threadId: null, sessionLoaded: false, sessionLoading: false,
  session: { activeLibraryId: null, library: null, runningId: null, remembered: null },
  history: [], runningEntryId: null,
  projHist: { open: false, loading: false, projectId: null, entries: [], error: null, confirmClear: false, clearing: false },
  manual: [], noHit: null, range: null,
  folders: [], foldersFor: null, foldersLoading: false, folderError: null, folderPick: "",
  confirm: null,
  restate: null,
  flowDoc: null,
  sendBusy: false,
  pollBusy: false,
};

function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; });
}
function fmtTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("zh-CN", { hour12: false });
}
function $(sel, root) { return (root || document).querySelector(sel); }
function webState() { return window.__PIWEB__ ? window.__PIWEB__.state : null; }
function currentThreadId() { return window.__PIWEB__ && window.__PIWEB__.activeThreadId ? window.__PIWEB__.activeThreadId : null; }
function currentProjectId() { const s = webState(); return s && s.projectId ? s.projectId : null; }
function toast(text, kind) {
  if (window.__PIWEB__ && window.__PIWEB__.showToast) window.__PIWEB__.showToast(text, kind || "");
  else { state.status = { kind: kind === "error" ? "err" : kind || "", text: text }; renderPanel(); }
}

async function api(path, opts) {
  opts = opts || {};
  const method = opts.method || "GET";
  const headers = { "x-pi-library-request": "1" };
  if (method === "POST") headers["Content-Type"] = "application/json";
  let res;
  try {
    res = await fetch(API + path, { method: method, headers: headers, body: method === "POST" ? JSON.stringify(opts.body || {}) : undefined, ...(opts.signal ? { signal: opts.signal } : {}) });
  } catch (e) {
    if (e && e.name === "AbortError") throw Object.assign(new Error("已取消"), { code: "ABORTED" });
    throw Object.assign(new Error("本机服务无法连接"), { code: "NETWORK" });
  }
  let data = null;
  try { data = await res.json(); } catch (e) {}
  if (!res.ok || !data || (data.ok === false && !data.library)) {
    const err = new Error((data && data.error) || ("请求失败（" + res.status + "）"));
    err.code = data && data.code; err.status = res.status; err.data = data;
    throw err;
  }
  return data;
}

/* ================= 基础 DOM ================= */
function ensureDom() {
  const tools = document.querySelector("#composer .tools");
  if (!tools) return false;
  if (!document.getElementById("btn-library")) {
    const btn = document.createElement("button");
    btn.id = "btn-library";
    btn.setAttribute("aria-label","个人资料库");
    btn.setAttribute("aria-controls","library-panel");
    btn.setAttribute("aria-expanded","false");
    btn.type = "button";
    btn.className = "lib-tool-btn";
    btn.title = "查资料 · 本机搜索，按需引用";
    btn.innerHTML = '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M4 5q0-1 1-1h5q2 0 2 2v14q0-2-2-2H5q-1 0-1-1zM20 5q0-1-1-1h-5q-2 0-2 2v14q0-2 2-2h5q1 0 1-1z"/></svg><span>查资料</span>';
    btn.addEventListener("click", function (e) { e.stopPropagation(); togglePanel(); });
    tools.insertBefore(btn, tools.firstChild);
  }
  const wrap = document.getElementById("composer-wrap");
  if (wrap && !document.getElementById("library-ref-bar")) {
    const bar = document.createElement("div");
    bar.id = "library-ref-bar";
    bar.className = "lib-ref-bar hidden";
    wrap.insertBefore(bar, wrap.firstChild);
  }
  if (!document.getElementById("library-panel")) {
    const panel = document.createElement("div");
    panel.id = "library-panel";
    panel.className = "lib-panel hidden";
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", "个人资料库");
    panel.addEventListener("click", onPanelClick);
    panel.addEventListener("input",e=>{
      if(e.target.id!=="lib-query")return;
      state.query=e.target.value;state.limit=40;searchVersion++;
      clearTimeout(debounceSearch);
      if(!e.isComposing)debounceSearch=setTimeout(doSearch,180);
    });
    panel.addEventListener("keydown",e=>{
      if(e.key==="Enter"&&!e.isComposing&&e.target.id==="lib-query"){e.preventDefault();clearTimeout(debounceSearch);doSearch();}
    });
    const scrim=document.createElement("div");
    scrim.id="lookup-scrim";scrim.className="hidden";
    scrim.onclick=closePanel;
    document.body.append(scrim,panel);
  }
  if (!document.getElementById("library-preview")) {
    const pv = document.createElement("div");
    pv.id = "library-preview";
    pv.className = "lib-preview-overlay hidden";
    pv.addEventListener("click", function (e) {
      if (e.target === pv) closePreview();
      const act = e.target.closest && e.target.closest("[data-pv-close]");
      if (act) closePreview();
    });
    document.body.appendChild(pv);
  }
  if (!document.getElementById("library-confirm")) {
    const cf = document.createElement("div");
    cf.id = "library-confirm";
    cf.className = "lib-confirm-overlay hidden";
    cf.addEventListener("click", function (e) {
      if (e.target === cf) { state.confirmRemove = null; renderConfirm(); }
      const act = e.target.closest && e.target.closest("[data-cf]");
      if (!act) return;
      if (act.dataset.cf === "cancel") { state.confirmRemove = null; renderConfirm(); }
      if (act.dataset.cf === "confirm") doRemove();
    });
    document.body.appendChild(cf);
  }
  if (!document.getElementById("library-confirm-send")) {
    const sm = document.createElement("div");
    sm.id = "library-confirm-send";
    sm.className = "lib-preview-overlay hidden";
    sm.addEventListener("click", function (e) {
      if (e.target === sm && !state.confirm?.busy) closeSendConfirm(true);
      const act = e.target.closest && e.target.closest("[data-send-act]");
      if (!act) return;
      if (act.dataset.sendAct === "cancel") closeSendConfirm(true);
      if (act.dataset.sendAct === "confirm") confirmSend();
      if (act.dataset.sendAct === "document") confirmSend(true);
      if (act.dataset.sendAct === "reprepare") { const q = state.confirm && state.confirm.pending && state.confirm.pending.query; const man = state.confirm && state.confirm.pending && state.confirm.pending.manualFileIds; closeSendConfirm(); if (q) runReferenceQuestion(q, { manualFileIds: man || [], forceConfirm: true }); }
    });
    sm.addEventListener("change", function (e) {
      if (!state.confirm) return;
      if (e.target && e.target.dataset && e.target.dataset.candId) {
        const id = e.target.dataset.candId;
        if (e.target.checked) state.confirm.selected.add(id); else state.confirm.selected.delete(id);
        const pos=sm.querySelector(".lib-cands").scrollTop;
        renderSendConfirm();
        sm.querySelector(".lib-cands").scrollTop=pos;
        [...sm.querySelectorAll("[data-cand-id]")].find(n=>n.dataset.candId===id)?.focus({preventScroll:true});
      }
    });
    document.body.appendChild(sm);
  }
  if (!document.getElementById("library-restate")) {
    const rs = document.createElement("div");
    rs.id = "library-restate";
    rs.className = "lib-confirm-overlay hidden";
    rs.addEventListener("click", function (e) {
      if (e.target === rs) { cancelRestate(); return; }
      const act = e.target.closest && e.target.closest("[data-rs-act]");
      if (!act) return;
      if (act.dataset.rsAct === "edit") cancelRestate();
      if (act.dataset.rsAct === "confirm") confirmRestate();
    });
    document.body.appendChild(rs);
  }
  if (!document.getElementById("library-history")) {
    const hs = document.createElement("div");
    hs.id = "library-history";
    hs.className = "lib-preview-overlay hidden";
    hs.addEventListener("click", function (e) {
      if (e.target === hs) closeHistoryModal();
      const act = e.target.closest && e.target.closest("[data-hist-close]");
      if (act) closeHistoryModal();
      const pa = e.target.closest && e.target.closest("[data-projh-act]");
      if (!pa) return;
      if (pa.dataset.projhAct === "clear") { state.projHist.confirmClear = true; renderHistoryModal(); }
      if (pa.dataset.projhAct === "cancel-clear") { state.projHist.confirmClear = false; renderHistoryModal(); }
      if (pa.dataset.projhAct === "confirm-clear") doClearProjectHistory();
    });
    document.body.appendChild(hs);
  }
  if (!document.getElementById("library-flowdoc")) {
    const fd = document.createElement("div");
    fd.id = "library-flowdoc";
    fd.className = "lib-preview-overlay hidden";
    fd.addEventListener("click", function (e) {
      const act = e.target.closest && e.target.closest("[data-fd-act]");
      if (!act) return;
      const a = act.dataset.fdAct;
      if (a === "cancel") cancelFlowDoc();
      else if (a === "skip") { if (state.flowDoc && !state.flowDoc.busy) finishFlowDoc({ proceed: true, saved: false }); }
      else if (a === "save") saveFlowDoc();
      else if (a === "retry") retryFlowDoc();
    });
    fd.addEventListener("change", function (e) {
      if (e.target && e.target.id === "lib-flowdoc-lib") changeFlowDocLibrary(e.target.value);
    });
    document.body.appendChild(fd);
  }
  return true;
}

function selectedLib() { return state.libraries.find(function (l) { return l.id === state.selectedId; }) || null; }

/* ================= 本次资料范围（整库 / 库内笔记本，按线程隔离） ================= */
function rangeLabel(r) {
  if (!r) return "";
  if (r.kind === "folder") return "笔记本 · " + (r.folderRel || r.rel || "");
  return "整库 · " + (r.libraryName || r.name || "已选资料库");
}
function rangeKey(r) {
  if (!r) return "";
  return String(r.libraryId || "") + "|" + String(r.kind || "") + "|" + (r.kind === "folder" ? String(r.folderId || "") : "");
}
function rangePayload(r) {
  if (!r || !r.libraryId) return null;
  if (r.kind === "folder") return { kind: "folder", folderId: r.folderId, libraryId: r.libraryId };
  return { kind: "library", libraryId: r.libraryId };
}
function clearRange() {
  const thread = state.threadId || currentThreadId();
  state.range = null;
  if (thread) rangeByThread.delete(thread);
  if (state.noHit && state.noHit.scope) state.noHit = null;
  renderRefBar();
  if (state.open) renderPanel();
}
function useRange(libId, kind, folder) {
  const lib = state.libraries.find(function (l) { return l.id === libId; });
  if (!lib) { toast("资料库不存在或已断开", "warn"); return; }
  if (lib.available === false) { toast("资料库目录不可用，请先在管理中刷新", "warn"); return; }
  const thread = currentThreadId();
  if (kind === "folder" && !folder) { toast("请先选择一个笔记本", "warn"); return; }
  // 整库/笔记本自动检索与手选单篇多篇互斥，切换入口时清掉另一种选择
  state.manual = [];
  if (thread) selectedByThread.delete(thread);
  state.range = kind === "folder"
    ? { libraryId: libId, kind: "folder", folderId: folder.id, folderRel: folder.rel, libraryName: lib.name }
    : { libraryId: libId, kind: "library", libraryName: lib.name };
  if (thread) rangeByThread.set(thread, state.range);
  state.status = null;
  closePanel();
  renderRefBar();
  const input = document.getElementById("input");
  if (input) input.focus();
}
let foldersSeq = 0;
async function loadFolders(libId) {
  const seq = ++foldersSeq;
  if (!libId) {
    state.folders = []; state.foldersFor = null; state.foldersLoading = false; state.folderError = null;
    return;
  }
  state.foldersFor = libId; state.foldersLoading = true; state.folderError = null;
  renderPanel();
  try {
    const data = await api("folders?id=" + encodeURIComponent(libId));
    if (seq !== foldersSeq || state.foldersFor !== libId) return;
    state.folders = data.folders || [];
    state.foldersLoading = false;
    if (state.folderPick && !state.folders.some(function (f) { return f.id === state.folderPick; })) state.folderPick = "";
  } catch (e) {
    if (seq !== foldersSeq || state.foldersFor !== libId) return;
    state.folders = []; state.foldersLoading = false; state.folderError = e.message || "读取笔记本列表失败";
  }
  renderPanel();
}

function togglePanel() {
  state.open = !state.open;
  const panel = document.getElementById("library-panel");
  panel.classList.toggle("hidden", !state.open);
  document.getElementById("lookup-scrim").classList.toggle("hidden",!state.open);
  document.getElementById("app").inert=state.open;
  const btn = document.getElementById("btn-library");
  if (btn) {btn.classList.toggle("active", state.open);btn.setAttribute("aria-expanded",String(state.open));}
  if (state.open) {
    state.manage=false;state.status=null;
    syncThreadIfNeeded();renderPanel();
    loadLibraries().then(()=>{if(!state.open)return;document.getElementById("lib-query")?.focus();doSearch()});
  }
}
function closePanel() {
  if(!state.open)return;
  state.open = false;
  document.getElementById("lookup-scrim").classList.add("hidden");
  document.getElementById("app").inert=false;
  document.getElementById("btn-library")?.focus({preventScroll:true});
  const p = document.getElementById("library-panel"); if (p) p.classList.add("hidden");
  const b = document.getElementById("btn-library"); if (b) {b.classList.remove("active");b.setAttribute("aria-expanded","false");}
}

async function loadLibraries() {
  try {
    const data = await api("list");
    state.libraries = data.libraries || [];
    if(!selectedLib())state.selectedId=state.libraries[0]?.id||null;
    renderPanel(); renderRefBar(); renderChat();
    if(state.open && state.selectedId && state.foldersFor!==state.selectedId) loadFolders(state.selectedId);
  } catch (e) { setStatus("err", e.message); }
}
function setStatus(kind, text) { state.status = text ? { kind: kind, text: text } : null; renderPanel(); }

function skippedText(lib) {
  if (!lib.skipped || !lib.skipped.total) return "";
  const parts = Object.entries(lib.skipped.byReason || {}).map(function (p) { return p[0] + " " + p[1]; });
  return "跳过 " + lib.skipped.total + " 项（" + parts.join("、") + "）";
}

/* ================= 资料面板 ================= */
let searchVersion=0, debounceSearch;
function renderPanel(){
  const panel=document.getElementById("library-panel");
  if(!panel||!state.open)return;
  const focus=panel.querySelector("#lib-query:focus");
  const caret=focus?.selectionStart;
  const scroll=panel.querySelector(".lib-body")?.scrollTop||0;
  const sel=selectedLib(), libs=state.libraries;
  const action=(key,label,cls="")=>'<button class="lib-btn small '+cls+'" data-act="'+key+'" data-id="'+esc(sel?.id||"")+'" '+(state.busy?"disabled":"")+'>'+label+'</button>';
  const close='<button class="lib-close" data-act="close" aria-label="关闭查找">✕</button>';
  const status=state.status?'<div role="status" class="lib-status '+state.status.kind+'">'+esc(state.status.text)+'</div>':"";
  const header='<div class="lib-head"><strong>查资料</strong><span class="lookup-local">仅在本机查找</span>'+close+'</div>';
  const connect=action("connect",state.busy?"请选择文件夹…":"连接文件夹",sel?"":"primary");
  const history=action("project-history","查看本项目历史问答","ghost");
  if(!sel){
    panel.innerHTML=header+status+'<div class="lookup-empty"><b>从你的笔记中查找</b><p>选择 Obsidian 笔记库或普通文件夹。<br>支持 Markdown 和 TXT，查阅时不会发给模型。</p>'+connect+'</div>'+history;
    return;
  }
  const options=libs.map(l=>'<option value="'+esc(l.id)+'" '+(l.id===sel.id?"selected":"")+'>'+esc(l.name)+'</option>').join("");
  const scope=libs.length===1?'<b>'+esc(sel.name)+'</b>':'<select id="lib-scope" class="select" aria-label="查找范围">'+options+'</select>';
  const meta='<div class="lookup-scope">'+scope+'<span>'+sel.fileCount+' 篇</span>'+action("manage",state.manage?"返回查找":"管理","ghost")+'</div>';
  if(state.manage){
    panel.innerHTML=header+meta+status+'<div class="lib-body"><div class="lookup-settings"><b>'+esc(sel.dir)+'</b><p>上次更新 '+fmtTime(sel.lastUpdatedAt)+'　'+esc(skippedText(sel))+'</p><p>索引保存在本机，断开后清除。历史可单独清除。</p>'+action("refresh","刷新索引")+action("disconnect","断开","ghost danger")+'</div>'+connect+'</div>'+history;
    return;
  }
  const activeRange = state.range && state.range.libraryId === sel.id ? state.range : null;
  const foldersReady = state.foldersFor === sel.id;
  const folderList = foldersReady ? state.folders : [];
  const folderLoadingNow = !foldersReady || state.foldersLoading;
  const rangeDisabled = sel.available === false || state.busy;
  let rangeHtml = '<div class="lib-range-entry" id="lib-range-entry">';
  rangeHtml += '<div class="lib-range-row"><button type="button" id="lib-use-library" class="lib-btn small'+(activeRange&&activeRange.kind==="library"?" use-active":"")+'" data-act="use-library" data-id="'+esc(sel.id)+'"'+(rangeDisabled?" disabled":"")+'>本次使用整个资料库</button><span class="lib-range-hint">只找相关段落，发送前预览</span></div>';
  rangeHtml += '<div class="lib-range-row"><select id="lib-notebook" class="lib-range-select" aria-label="选择库内笔记本（含子目录）"'+(rangeDisabled||folderLoadingNow||!folderList.length?" disabled":"")+'>';
  if (folderLoadingNow) rangeHtml += '<option value="">正在读取笔记本…</option>';
  else if (!folderList.length) rangeHtml += '<option value="">这个资料库没有子文件夹</option>';
  else {
    rangeHtml += '<option value="">选择笔记本（含子目录）</option>';
    for (const f of folderList) {
      const indent = "　".repeat(Math.max(0, (f.depth || 1) - 1));
      rangeHtml += '<option value="'+esc(f.id)+'"'+(state.folderPick===f.id?" selected":"")+'>'+esc(indent + f.rel + "（" + f.fileCount + " 篇）")+'</option>';
    }
  }
  rangeHtml += '</select><button type="button" id="lib-use-folder" class="lib-btn small'+(activeRange&&activeRange.kind==="folder"&&activeRange.folderId===state.folderPick?" use-active":"")+'" data-act="use-folder" data-id="'+esc(sel.id)+'"'+(rangeDisabled||folderLoadingNow||!state.folderPick?" disabled":"")+'>用这个笔记本</button></div>';
  if (state.folderError && foldersReady) rangeHtml += '<div class="lib-range-note">'+esc(state.folderError)+'</div>';
  if (activeRange) rangeHtml += '<div class="lib-range-active"><span class="lib-range-chip-inline" title="'+esc(rangeLabel(activeRange))+'">本次范围：'+esc(rangeLabel(activeRange))+'</span><button class="lib-btn small ghost" type="button" data-act="clear-range">移除</button></div>';
  rangeHtml += '</div>';
  const query='<input id="lib-query" aria-label="查找笔记" type="search" placeholder="搜索标题、文件名或正文" autocomplete="off" value="'+esc(state.query)+'">';
  const files=state.results?.results||state.files||[];
  let content="";
  if(sel.available===false)content="文件夹不可用，请在管理中刷新索引。";
  else if(state.searching||state.filesLoading)content="正在本机查找…";
  else if(state.searchError)content=state.searchError;
  else if(!files.length)content=state.query?"没有找到匹配的笔记，试试其他关键词。":"未找到可读取的笔记。";
  const selected=state.manual;
  const picks=selected.map(m=>'<button class="lookup-chip" data-act="pick" data-id="'+esc(m.libraryId)+'" data-file="'+esc(m.fileId)+'" data-rel="'+esc(m.rel)+'" title="取消选择 '+esc(m.rel)+'">'+esc(m.rel.split("/").pop())+' ×</button>').join("");
  const rows=files.slice(0,state.limit||40).map(f=>{
    const picked=selected.some(m=>m.libraryId===sel.id&&m.fileId===f.fileId);
    const attrs=' data-id="'+esc(sel.id)+'" data-file="'+esc(f.fileId)+'"';
    return '<div class="lookup-row'+(picked?' picked':'')+'"><button class="lookup-text" data-act="open"'+attrs+' data-line="'+(f.line||1)+'"><b>'+esc(f.title||f.name||f.rel.split("/").pop())+'</b><small>'+esc(f.rel)+'</small>'+(f.snippet?'<span>'+esc(f.snippet)+'</span>':'')+'</button><button class="lookup-pick" aria-pressed="'+picked+'" aria-label="'+(picked?"取消选择 ":"加入本次提问 ")+esc(f.rel)+'" data-act="pick"'+attrs+' data-rel="'+esc(f.rel)+'">'+(picked?"✓ 已选":"＋ 选用")+'</button></div>';
  }).join("");
  const hasPicked=selected.length||!!activeRange;
  const foot=hasPicked?action("done",selected.length?("回到提问 · "+selected.length+" 篇"):"回到提问 · 已选范围","primary"):history;
  panel.innerHTML=header+meta+rangeHtml+query+status+'<div class="lib-body">'+(content?'<div class="lib-empty">'+esc(content)+'</div>':rows+(files.length>(state.limit||40)?action("more","显示更多"):""))+'</div>'+(picks?'<div class="lookup-chips">'+picks+'</div>':'')+'<div class="lookup-footer"><span>'+(selected.length?"发送前还会核对具体片段":(activeRange?"已选本次范围，发送前还会核对具体片段":"点标题看原文，选用只对下一条有效"))+'</span>'+foot+'</div>';
  panel.querySelector(".lib-body").scrollTop=scroll;
  if(focus){
    const input=panel.querySelector("#lib-query");input.focus({preventScroll:true});
    if(caret!=null)input.setSelectionRange(caret,caret);
  }
}

async function doConnect() {
  if (state.busy) return;
  state.busy = true;
  state.status = { kind: "", text: "请选择文件夹（取消不会保存）：" };
  renderPanel();
  try {
    const data = await api("connect", { method: "POST", body: {} });
    if (data.cancelled) { state.busy = false; setStatus("", "已取消选择，未添加资料库。"); return; }
    const lib = data.library;
    state.busy = false;
    state.selectedId = lib.id;
    state.results = null; state.query = ""; state.files = null; state.showFiles = false; state.searchError = null; state.pickHint = false;
    await loadLibraries();
    state.manage=false;state.status=null;await doSearch();
  } catch (e) { state.busy = false; setStatus("err", e.message || "连接失败"); }
}

async function doRefresh(id) {
  const lib = state.libraries.find(function (l) { return l.id === id; });
  if (!lib || state.busy) return;
  state.busy = true; renderPanel();
  try {
    const data = await api("refresh", { method: "POST", body: { id: id } });
    state.busy = false;
    if (data.library) { const idx = state.libraries.findIndex(function (l) { return l.id === id; }); if (idx >= 0) state.libraries[idx] = data.library; }
    if (data.ok === false) setStatus("warn", "「" + ((data.library && data.library.name) || lib.name) + "」" + (data.error || "目录不可用") + "。");
    else {
      const d = data.diff || {};
      const a = (d.added || []).length, m = (d.modified || []).length, x = (d.deleted || []).length;
      const skip = skippedText(data.library);
      setStatus(a + m + x ? "ok" : "", "已刷新「" + ((data.library && data.library.name) || lib.name) + "」：新增 " + a + " 篇、修改 " + m + " 篇、删除 " + x + " 篇。" + (skip ? "\n" + skip : ""));
      if (state.selectedId === id) { state.results = null; state.files = null; state.showFiles = false; }
      await refreshSessionAndHistory();
    }
    await loadLibraries();
    if(state.open && state.selectedId===id) loadFolders(id);
  } catch (e) { state.busy = false; setStatus("err", e.message || "刷新失败"); }
}

function askDisconnect(id) {
  const lib = state.libraries.find(function (l) { return l.id === id; });
  if (!lib) return;
  state.confirmRemove = lib; renderConfirm();
}
function renderConfirm() {
  const el = document.getElementById("library-confirm");
  const lib = state.confirmRemove;
  if (!el) return;
  if (!lib) { el.classList.add("hidden"); el.innerHTML = ""; return; }
  el.classList.remove("hidden");
  el.innerHTML = '<div class="lib-confirm" role="alertdialog" aria-label="断开确认">'
    + '<div class="lib-confirm-title">断开「' + esc(lib.name) + '」？</div>'
    + '<div class="lib-confirm-msg">断开后会停止所有会话对这个资料库的使用，并清除本机索引，不会删除原文件。\n已经问过的内容仍可能被模型记得，想彻底换话题可以新开会话。</div>'
    + '<div class="lib-confirm-actions"><button class="lib-btn ghost" data-cf="cancel">取消</button><button class="lib-btn danger" data-cf="confirm">断开</button></div></div>';
}
async function doRemove() {
  const lib = state.confirmRemove;
  if (!lib) return;
  state.confirmRemove = null; renderConfirm();
  try {
    await api("remove", { method: "POST", body: { id: lib.id } });
    if (state.selectedId === lib.id) { state.selectedId = null; state.results = null; state.files = null; state.showFiles = false; state.query = ""; state.pickHint = false; }
    state.manual = state.manual.filter(function (m) { return m.libraryId !== lib.id; });
    if(state.range?.libraryId===lib.id)state.range=null;
    for(const [id,range] of rangeByThread)if(range.libraryId===lib.id)rangeByThread.delete(id);
    for(const [id,notes] of selectedByThread)selectedByThread.set(id,notes.filter(n=>n.libraryId!==lib.id));
    renderRefBar();
    if (state.session && state.session.activeLibraryId === lib.id) {
      const pendingQ = state.confirm && state.confirm.pending ? state.confirm.pending.query : null;
      state.session = { activeLibraryId: null, library: null, runningId: null, remembered: null }; state.runningEntryId = null; state.noHit = null;
      closeSendConfirm(true);
      restoreQuestion(pendingQ);
    }
    state.manage=false;await loadLibraries();await doSearch();
    await refreshSessionAndHistory();
    setStatus("", "已断开「" + lib.name + "」并清除本机索引，原文件未删除。");
  } catch (e) { setStatus("err", e.message || "断开失败"); }
}

async function doSearch(){
  const id=state.selectedId,q=state.query.trim(),version=++searchVersion;
  if(!id||!state.open||state.manage)return;
  state.searching=true;state.searchError=null;state.results=null;state.files=null;
  const body=document.querySelector("#library-panel .lib-body");
  if(body){body.scrollTop=0;body.innerHTML='<div class="lib-empty">正在本机查找…</div>';}
  try{
    const data=await api((q?"search":"files")+"?id="+encodeURIComponent(id)+(q?"&q="+encodeURIComponent(q):""));
    if(version!==searchVersion||state.selectedId!==id)return;
    if(q)state.results=data;else state.files=data.files||[];
  }catch(e){if(version===searchVersion)state.searchError=e.message;}
  finally{if(version===searchVersion){state.searching=false;renderPanel()}}
}
function pickManual(libId,fileId,rel){
  const idx=state.manual.findIndex(m=>m.libraryId===libId&&m.fileId===fileId);
  if(idx>=0)state.manual.splice(idx,1);
  else{
    if(state.manual.some(m=>m.libraryId!==libId)){toast("请先移除已选笔记，每次只能引用一个资料库","warn");return;}
    if(state.manual.length>=3){toast("每次最多选 3 篇，请先移除一篇","warn");return;}
    // 手选单篇/多篇模式与整库/笔记本范围自动检索互斥
    if(state.range){ const thread=state.threadId||currentThreadId(); state.range=null; if(thread)rangeByThread.delete(thread); state.noHit=null; }
    state.manual.push({libraryId:libId,fileId,rel});
  }
  renderPanel();renderRefBar();
}
/* ================= 原文预览 ================= */
async function openPreview(libId, fileId, line, version) {
  const token=state.preview = { loading: true, error: null, data: null, line: Number(line) || 1 };
  renderPreview();
  try {
    const data = await api("file?id=" + encodeURIComponent(libId) + "&fileId=" + encodeURIComponent(fileId) + (version ? "&version=" + encodeURIComponent(version) : ""));
    if(state.preview!==token)return;
    state.preview = { libId,fileId,loading: false, error: null, data: data, line: Number(line) || 1 };
  } catch (e) { if(state.preview!==token)return; state.preview = { loading: false, error: e.message || "无法打开文件", data: null, line: 1 }; }
  renderPreview();
}
function closePreview() {
  state.preview = null;
  const el = document.getElementById("library-preview");
  if (el) { el.classList.add("hidden"); el.innerHTML = ""; }
}
function renderPreview() {
  const el = document.getElementById("library-preview");
  if (!el) return;
  const pv = state.preview;
  if (!pv) { el.classList.add("hidden"); el.innerHTML = ""; return; }
  el.classList.remove("hidden");
  if (pv.loading) { el.innerHTML = '<div class="lib-preview"><div class="lib-preview-title">正在读取原文…</div></div>'; return; }
  if (pv.error) {
    el.innerHTML = '<div class="lib-preview"><div class="lib-preview-head"><div class="lib-preview-title">无法打开原文</div><button class="lib-close" data-pv-close="1">✕</button></div>'
      + '<div class="lib-confirm-msg">' + esc(pv.error) + '</div>'
      + '<div class="lib-confirm-actions"><button class="lib-btn" data-pv-close="1">关闭</button></div></div>';
    return;
  }
  const d = pv.data, file = d.file, content = d.content, note = d.note;
  el.innerHTML = '<div class="lib-preview"><div class="lib-preview-head"><div class="lib-preview-title">' + esc(file.title || file.name) + (note || file.changed ? ' <span class="libqa-changed-badge">原文已变化</span>' : '') + '</div><button class="lib-close" data-pv-close="1" title="关闭">✕</button></div>'
    + '<div class="lib-preview-meta"><span class="lib-origin-tag">原记录 · 本地文件原件</span><span>' + esc(file.rel) + '</span><span>更新于 ' + fmtTime(file.updatedAt) + '</span><span>' + file.size + ' 字节</span></div>'
    + (note || file.changed ? '<div class="lib-status warn libqa-changed-warn">' + esc(note || "文件自上次刷新后已变更，建议刷新资料库") + '</div>' : "")
    + '<pre id="lib-preview-pre"></pre><div class="lib-confirm-actions"><button class="lib-btn" data-pv-close="1">关闭</button></div></div>';
  const pre = document.getElementById("lib-preview-pre");
  pre.textContent = content;
  if(state.open && !file.changed && !state.projHist.open){
    const pick=document.createElement("button");
    pick.className="lib-btn primary";
    pick.textContent=state.manual.some(m=>m.fileId===pv.fileId&&m.libraryId===pv.libId)?"取消选用":"用于本次提问";
    pick.onclick=()=>{pickManual(pv.libId,pv.fileId,file.rel);closePreview()};
    el.querySelector(".lib-confirm-actions").append(pick);
  }
  if (pv.line > 1) requestAnimationFrame(function () { try { const lh = parseFloat(getComputedStyle(pre).lineHeight) || 20; pre.scrollTop = Math.max(0, (pv.line - 1) * lh - 70); } catch (e) {} });
}

/* ================= 会话级资料参考 ================= */
async function setSessionActive(libraryId) {
  const thread = currentThreadId();
  if (!thread) throw new Error("没有活动会话");
  const data = await api("session", { method: "POST", body: { thread: thread, activeLibraryId: libraryId } });
  if (state.threadId !== thread || currentThreadId()!==thread) return data;
  state.session = { activeLibraryId: data.activeLibraryId || null, library: data.library || null, runningId: data.runningId || null, remembered: data.remembered || null };
  state.sessionLoaded = true;
  if (!data.activeLibraryId) { state.confirm = null; closeSendConfirm(); state.noHit = null; state.restate = null; renderRestateModal(); }
  if (data.activeLibraryId) state.selectedId = data.activeLibraryId;
  state.manual = state.manual.filter(function (m) { return m.libraryId === state.session.activeLibraryId; });
  renderAll();
  return data;
}
function resetThreadScoped() {
  state.session = { activeLibraryId: null, library: null, runningId: null, remembered: null };
  state.history = []; state.runningEntryId = null;
  state.manual = []; state.range = null; state.noHit = null; state.confirm = null; state.restate = null; state.sendBusy = false;
  state.query = ""; state.results = null; state.searchError = null;
  state.files = null; state.showFiles = false; state.pickHint = false;
  state.folders = []; state.foldersFor = null; state.foldersLoading = false; state.folderError = null; state.folderPick = "";
  closeSendConfirm();
  renderRestateModal();
  const col = document.getElementById("chat-col"); if (col) col.classList.remove("library-has-qa");
  if (state.projHist.projectId && state.projHist.projectId !== currentProjectId()) closeHistoryModal();
  const bar = document.getElementById("library-ref-bar"); if (bar) { bar.innerHTML = ""; bar.classList.add("hidden"); }
  document.querySelectorAll("#messages .libqa-chat").forEach(n=>n.remove());
}
async function refreshSessionAndHistory() {
  const thread = currentThreadId();
  if (!thread) return;
  state.sessionLoading = true;
  try {
    const res = await Promise.all([
      api("session?thread=" + encodeURIComponent(thread)),
      api("history?thread=" + encodeURIComponent(thread)),
    ]);
    if (currentThreadId() !== thread) return;
    const sess = res[0], hist = res[1];
    state.session = { activeLibraryId: sess.activeLibraryId || null, library: sess.library || null, runningId: sess.runningId || null, remembered: sess.remembered || null };
    state.history = hist.entries || [];
    const runningEntry = state.history.find(function (e) { return e.status === "running"; });
    state.runningEntryId = hist.runningId || (runningEntry && runningEntry.id) || null;
    state.sessionLoaded = true;
    if (!state.selectedId && state.session.activeLibraryId) state.selectedId = state.session.activeLibraryId;
    renderAll();
  } catch (e) { state.sessionLoaded = false; }
  finally { state.sessionLoading = false; }
}
const selectedByThread=new Map();
const rangeByThread=new Map();
let syncPromise = null;
async function syncThreadIfNeeded(force) {
  const tid = currentThreadId();
  if (!tid) {
    if (state.threadId !== null) { state.threadId = null; state.sessionLoaded = false; resetThreadScoped(); renderAll(); }
    return;
  }
  if (tid !== state.threadId || force || (!state.sessionLoaded && !state.sessionLoading)) {
    if (syncPromise) return syncPromise;
    if(tid!==state.threadId || force){
      if(state.threadId){
        selectedByThread.set(state.threadId,state.manual);
        if(state.range)rangeByThread.set(state.threadId,state.range);else rangeByThread.delete(state.threadId);
      }
      state.threadId=tid;resetThreadScoped();state.manual=selectedByThread.get(tid)||[];state.range=rangeByThread.get(tid)||null;
      if(state.manual.length)state.selectedId=state.manual[0].libraryId;
      else if(state.range)state.selectedId=state.range.libraryId;
      state.sessionLoaded=false;renderAll();
    }
    syncPromise = refreshSessionAndHistory().finally(function () { syncPromise = null; });
    return syncPromise;
  }
}
async function pollHistory() {
  const thread = currentThreadId();
  if (!thread || state.pollBusy || !state.sessionLoaded) return;
  if (!state.runningEntryId && !(state.session && state.session.runningId)) return;
  state.pollBusy = true;
  try {
    const data = await api("history?thread=" + encodeURIComponent(thread));
    if (currentThreadId() !== thread) return;
    state.history = data.entries || [];
    const still = state.history.find(function (e) { return e.id === state.runningEntryId; });
    if (!data.runningId || !still || still.status !== "running") { state.runningEntryId = null; if (state.session) state.session.runningId = null; }
    renderAll();
  } catch (e) {}
  finally { state.pollBusy = false; }
}

/* ================= 输入框资料标记 / 模式切换 ================= */
function renderRefBar(){
  ensureDom();
  const bar=document.getElementById("library-ref-bar"),input=document.getElementById("input");
  const notes=state.manual;
  const range=notes.length?null:state.range;
  const selected=notes.length>0||!!range;
  const running=!!state.runningEntryId;
  const preparing=!!state.threadId&&state.preparing===state.threadId;
  bar.classList.toggle("hidden",!selected&&!preparing);
  let chips=notes.map(m=>'<span class="lib-ref-chip" title="'+esc(m.rel)+'"><span>'+esc(m.rel.split("/").pop())+'</span><button class="lib-chip-x" data-ref-act="unmanual" data-file="'+esc(m.fileId)+'" aria-label="移除 '+esc(m.rel)+'">×</button></span>').join("");
  if(range)chips='<span class="lib-ref-chip lib-range-chip" title="'+esc(rangeLabel(range))+'"><span>'+esc(rangeLabel(range))+'</span><button class="lib-chip-x" data-ref-act="unrange" aria-label="移除本次资料范围">×</button></span>';
  bar.innerHTML=chips
    +(selected||preparing?'<span class="lib-bar-hint">'+(preparing?"本机提取中…":"仅本次 · 发送前核对")+'</span>':"");
  input.placeholder=selected?"想从所选资料中了解什么？":DEFAULT_PLACEHOLDER;
  const suggestions=document.querySelector(".suggestions");
  if(suggestions&&suggestions.dataset.mode!==(selected?"notes":"chat")){
    suggestions.dataset.mode=selected?"notes":"chat";
    const choices=selected?[["找原文","帮我找出所选笔记中关于这件事的原文和出处："],["找选题","从这些笔记里提炼三个可拍的视频选题并说明理由。"],["做复盘","根据所选笔记整理问题、解决过程和待核验事项。"]]:
      [["起草文案","帮我写一份简洁自然的文案，主题是："],["整理要点","帮我把下面的内容整理成要点，并列出待办事项："],["制定计划","请先帮我梳理需求，制定分步骤的实现计划。我的目标是："]];
    choices.forEach(([title,prompt],i)=>{const b=suggestions.children[i];b.lastChild.textContent=title;b.dataset.prompt=prompt});
  }
  document.dispatchEvent(new CustomEvent("pi-qa",{detail:{id:state.threadId,running}}));
  window.__PIWEB__?.updateComposer();
}
async function openProjectHistory() {
  const pid = currentProjectId();
  if (!pid) { toast("没有活动项目", "warn"); return; }
  state.projHist = { open: true, loading: true, projectId: pid, entries: [], error: null, confirmClear: false, clearing: false };
  renderHistoryModal();
  try {
    const data = await api("project-history?projectId=" + encodeURIComponent(pid));
    if (!state.projHist.open || state.projHist.projectId !== pid) return;
    state.projHist.entries = data.entries || [];
  } catch (e) { if (state.projHist.open) state.projHist.error = e.message || "读取历史失败"; }
  state.projHist.loading = false;
  renderHistoryModal();
}
function closeHistoryModal() {
  state.projHist.open = false;
  const el = document.getElementById("library-history");
  if (el) { el.classList.add("hidden"); el.innerHTML = ""; }
}
async function doClearProjectHistory() {
  const ph = state.projHist;
  if (!ph || !ph.projectId || ph.clearing) return;
  ph.clearing = true;
  renderHistoryModal();
  try {
    await api("project-history/clear", { method: "POST", body: { projectId: ph.projectId } });
    ph.clearing = false; ph.confirmClear = false; ph.entries = [];
    await refreshSessionAndHistory();
    renderHistoryModal();
    toast("本项目的历史问答已清除", "ok");
  } catch (e) { ph.clearing = false; ph.error = e.message || "清除失败"; renderHistoryModal(); }
}
function renderHistoryModal() {
  const el = document.getElementById("library-history");
  if (!el) return;
  const ph = state.projHist;
  if (!ph.open) { el.classList.add("hidden"); el.innerHTML = ""; return; }
  el.classList.remove("hidden");
  const entries = ph.entries || [];
  let body;
  if (ph.loading) body = '<div class="lib-empty">正在读取本项目的历史问答…</div>';
  else if (ph.error) body = '<div class="lib-empty">' + esc(ph.error) + '</div>';
  else if (!entries.length) body = '<div class="lib-empty">本项目还没有资料问答记录。</div>';
  else body = '<div class="libqa-chat lib-history-chat">' + entries.map(function (e) { return renderEntryHtml(e, true); }).join("") + '</div>';
  const confirmHtml = ph.confirmClear
    ? '<div class="lib-status warn">确认清除本项目全部资料问答记录？只清除本机记录，不会改动普通会话或原文件。<div class="lib-confirm-actions"><button class="lib-btn small ghost" data-projh-act="cancel-clear" ' + (ph.clearing ? "disabled" : "") + '>取消</button><button class="lib-btn small danger" data-projh-act="confirm-clear" ' + (ph.clearing ? "disabled" : "") + '>' + (ph.clearing ? "正在清除…" : "确认清除") + '</button></div></div>'
    : "";
  el.innerHTML = '<div class="lib-preview lib-history-modal"><div class="lib-preview-head"><div><div class="lib-preview-title">本项目的历史问答</div><div class="lib-preview-meta">只显示当前项目的资料问答，重启后仍可在这里找回；不会进入普通会话，也不会发给模型。</div></div><button class="lib-close" data-hist-close="1" title="关闭">✕</button></div>'
    + confirmHtml
    + '<div class="lib-history-list">' + body + '</div>'
    + '<div class="lib-confirm-actions">'
    + (entries.length && !ph.confirmClear ? '<button class="lib-btn small ghost danger" data-projh-act="clear" ' + (ph.clearing ? "disabled" : "") + '>清除本项目记录</button>' : "")
    + '<button class="lib-btn" data-hist-close="1">关闭</button></div></div>';
}

/* ================= 当前聊天内的资料问答 ================= */
function renderMarkdownSafe(text) {
  if (window.__PIWEB__ && window.__PIWEB__.renderMarkdown) {
    try { return window.__PIWEB__.renderMarkdown(text); } catch (e) {}
  }
  return esc(text).replace(/\n/g, "<br>");
}
function renderEntryHtml(e, inModal) {
  const running = e.status === "running";
  const mats = Array.isArray(e.materials) ? e.materials : [];
  const libId = (e.library && e.library.id) || (mats[0] && mats[0].libraryId) || "";
  let h = '<div class="msg user libqa-q"><div class="user-bubble"><div class="user-text">' + esc(e.question) + '</div></div></div>';
  h += '<div class="msg assistant libqa-a status-' + esc(e.status) + '" data-qa-id="' + esc(e.id) + '">'
    + '<div class="avatar assistant-avatar">π</div><div class="assistant-body">';
  if (running) {
    h += '<div class="md libqa-thinking">正在思考… <button class="libqa-link-btn" data-qa-act="stop" data-id="' + esc(e.id) + '">停止</button></div>';
  } else {
    if (e.answer) h += '<div class="md libqa-answer">' + renderMarkdownSafe(e.answer) + '</div>';
    if (e.status === "stopped") h += '<div class="libqa-note">已停止' + (e.answer ? "，以上为已生成的部分。" : "。") + '</div>';
    if (e.status === "error") h += '<div class="error-box libqa-error">' + esc(e.error || "这次回答没有完成，请重试") + '</div>';
  }
  if (mats.length) {
    h += '<div class="libqa-sources-line"><span class="libqa-sources-label">来源：</span>';
    mats.forEach(function (m, i) {
      h += (i ? '<span class="libqa-src-sep"> · </span>' : '')
        + '<button class="libqa-source-link" data-qa-act="open" data-lib="' + esc(libId) + '" data-file="' + esc(m.fileId) + '" data-line="' + (m.startLine || 1) + '" data-version="' + esc(m.version || "") + '" title="' + esc(m.rel + " 第 " + (m.startLine || 1) + "-" + (m.endLine || m.startLine || 1) + " 行") + '">'
        + esc(m.rel) + '<span class="libqa-src-lines">（第 ' + (m.startLine || 1) + '-' + (m.endLine || m.startLine || 1) + ' 行）</span></button>';
    });
    h += '</div>';
  } else if (e.noMaterial) {
    h += '<div class="libqa-sources-line libqa-nomaterial">未参考资料</div>';
  }
  if(e.deliveryId){
    h+='<div class="libqa-actions"><button class="libqa-link-btn" data-qa-act="delivery" data-id="'+esc(e.deliveryId)+'">查看任务与成果 →</button></div>';
  }else if (!running) {
    h += '<div class="libqa-actions"><button class="libqa-link-btn" data-qa-act="retry" data-id="' + esc(e.id) + '">重试</button></div>';
  }
  h += '</div></div>';
  return h;
}
function renderChat() {
  const holder = document.getElementById("messages");
  if (!holder) return;
  const col = document.getElementById("chat-col");
  if(state.threadId!==currentThreadId())return;
  const entries=state.history||[], noHit=state.noHit;
  const old=new Map([...holder.querySelectorAll(":scope > .libqa-chat")].map(n=>[n.dataset.entry,n]));
  const follow=holder.scrollHeight-holder.scrollTop-holder.clientHeight<90;
  col?.classList.toggle("library-has-qa",!!(entries.length||noHit));
  if(!entries.length&&!noHit){
    old.forEach(n=>n.remove());
    if(!holder.firstElementChild)window.__PIWEB__?.renderMessages();
    return;
  }
  holder.querySelectorAll(".empty-state, .welcome").forEach(n=>n.remove());
  const messages=webState()?.messages||[];
  function insert(id,time,html){
    const block=old.get(id)||document.createElement("div");
    old.delete(id);
    if(!block.dataset.entry){
      block.className="libqa-chat";block.dataset.entry=id;
      block.addEventListener("click",onChatClick);
    }
    if(block._html!==html){block.innerHTML=html;block._html=html;}
    if(!block.isConnected){
      const later=messages.find(m=>m._el?.parentNode===holder && (Number(m.timestamp)||Date.parse(m.timestamp))>time);
      holder.insertBefore(block,later?._el||null);
    }
  }
  for(const entry of entries)insert(entry.id,Date.parse(entry.createdAt),renderEntryHtml(entry,false));
  let html="";
  if (noHit) {
    const terms = (noHit.terms || []).slice(0, 5).join("、");
    html += '<div class="msg user libqa-q"><div class="user-bubble"><div class="user-text">' + esc(noHit.question) + '</div></div></div>'
      + '<div class="msg assistant libqa-a nohit"><div class="avatar assistant-avatar">π</div><div class="assistant-body">'
      + '<div class="md">' + (noHit.scope ? '在本次所选范围内' : '') + '没找到相关笔记' + (terms ? '（检索词：' + esc(terms) + '）' : "") + '。可以换个关键词、手动选择文件，或不带资料继续。</div>'
      + '<div class="libqa-nohit-actions"><button class="libqa-link-btn" data-nohit-act="rekeyword">换关键词</button><span class="libqa-src-sep"> · </span><button class="libqa-link-btn" data-nohit-act="manual">手选文件</button><span class="libqa-src-sep"> · </span><button class="libqa-link-btn" data-nohit-act="nomaterial">不带资料继续</button><span class="libqa-src-sep"> · </span><button class="libqa-link-btn" data-nohit-act="close">关闭</button></div>'
      + '</div></div>';
  }
  if(noHit)insert("no-hit",Infinity,html);
  old.forEach(n=>n.remove());
  if(follow)holder.scrollTop=holder.scrollHeight;
}
function onChatClick(e) {
  const actEl = e.target.closest && e.target.closest("[data-qa-act],[data-nohit-act]");
  if (!actEl) return;
  if(actEl.dataset.qaAct==="delivery")return openDelivery(actEl.dataset.id);
  if (actEl.dataset.qaAct === "open") return openPreview(actEl.dataset.lib, actEl.dataset.file, actEl.dataset.line, actEl.dataset.version);
  if (actEl.dataset.qaAct === "stop") return stopQA(actEl.dataset.id);
  if (actEl.dataset.qaAct === "retry") return retryEntry(actEl.dataset.id);
  const na = actEl.dataset.nohitAct;
  if (na === "rekeyword") { restoreQuestion(state.noHit && state.noHit.question); const input = document.getElementById("input"); if (input) { input.focus(); if (input.select) input.select(); } }
  else if (na === "manual") {
    state.pickHint = true;
    if (!state.open) togglePanel(); else renderPanel();
    if (state.session && state.session.activeLibraryId) {
      state.selectedId = state.session.activeLibraryId;
      doSearch();
    }
  } else if (na === "nomaterial") continueWithoutMaterial();
  else if (na === "close") { state.noHit = null; renderChat(); }
}
function onDocClick(e) {
  const refEl = e.target.closest && e.target.closest("[data-ref-act]");
  if (refEl) {
    const act = refEl.dataset.refAct;

    if (act === "history") return openProjectHistory();
    if (act === "unrange") return clearRange();
    if (act === "unmanual") { state.manual = state.manual.filter(function (m) { return m.fileId !== refEl.dataset.file; }); renderRefBar(); if (state.open) renderPanel(); return; }
  }
  const qaEl = e.target.closest && e.target.closest("#library-history [data-qa-act]");
  if (qaEl) {
    if(qaEl.dataset.qaAct==="delivery"){closeHistoryModal();return openDelivery(qaEl.dataset.id)}
    if (qaEl.dataset.qaAct === "open") return openPreview(qaEl.dataset.lib, qaEl.dataset.file, qaEl.dataset.line, qaEl.dataset.version);
    if (qaEl.dataset.qaAct === "stop") return stopQA(qaEl.dataset.id);
    if (qaEl.dataset.qaAct === "retry") return retryEntry(qaEl.dataset.id);
  }
}

/* ================= 问答请求：确认 / 发送 / 停止 / 重试 ================= */
function closeSendConfirm(restoreText) {
  const q = state.confirm && state.confirm.pending ? state.confirm.pending.query : null;
  state.confirm = null;
  const el = document.getElementById("library-confirm-send");
  if (el) { el.classList.add("hidden"); el.innerHTML = ""; }
  if (restoreText) restoreQuestion(q);
}
function renderSendConfirm() {
  const el = document.getElementById("library-confirm-send");
  if (!el) return;
  const c = state.confirm;
  if (!c) { el.classList.add("hidden"); el.innerHTML = ""; return; }
  el.classList.remove("hidden");
  const p = c.pending, r = p.recipient || {}, selectedCount = c.selected.size;
  const candHtml = (p.candidates || []).map(function (cand) {
    const checked = c.selected.has(cand.id);
    return '<label class="lib-cand' + (checked ? " checked" : "") + '"><div class="lib-cand-head"><input type="checkbox" data-cand-id="' + esc(cand.id) + '" ' + (checked ? "checked" : "") + ' />'
      + '<span class="lib-cand-title">' + esc(cand.title || cand.name) + '</span><span class="lib-cand-meta">' + esc(cand.rel) + ' · 第 ' + cand.startLine + '-' + cand.endLine + ' 行' + (cand.manual ? " · 手选" : "") + '</span></div>'
      + '<pre class="lib-cand-text">' + esc(cand.text) + '</pre></label>';
  }).join("");
  const changedErr = c.errorCode === "RECIPIENT_CHANGED" || c.errorCode === "FRAGMENT_CHANGED" || c.errorCode === "LIBRARY_CHANGED" || c.errorCode === "REQUEST_EXPIRED" || c.errorCode === "SESSION_CHANGED";
  const sc = p.scope;
  const scopeLine = sc ? '<div class="lib-recipient lib-range-receipt">本次范围：<b>' + esc(sc.kind === "folder" ? ("笔记本 · " + (sc.rel || "")) : ("整个资料库 · " + ((p.library && p.library.name) || ""))) + '</b>（只从该范围检索，未命中不会扩大）</div>' : "";
  el.innerHTML = '<div class="lib-send-modal" role="dialog" aria-label="发送资料前确认">'
    + '<div class="lib-preview-head"><div><div class="lib-preview-title">核对本次引用</div><div class="lib-preview-meta">只用这一次。取消勾选可排除不需要的片段。</div></div></div>'
    + '<div class="lib-recipient">接收方：<b>' + esc(r.provider || "") + '</b> / <b>' + esc(r.name || r.model || "") + '</b>' + (r.model && r.model !== r.name ? '（' + esc(r.model) + '）' : "") + '</div>'
    + scopeLine
    + (p.selectedMemory?.length?'<details class="lib-recipient" open><summary>本次记忆 · '+p.selectedMemory.length+' 条（取消可调整）</summary><div style="max-height:64px;overflow:auto;overflow-wrap:anywhere">'+p.selectedMemory.map(m=>esc(m.text)).join("<br>")+'</div></details>':"")
    + '<div class="lib-confirm-msg">只发送下方勾选的必要片段（共 ' + selectedCount + ' 段，不会整库发送）。笔记会作为参考资料交给模型，请勿包含敏感机密。</div>'
    + '<div class="lib-cands">' + candHtml + '</div>'
    + (c.error ? '<div class="lib-status err">' + esc(c.error) + '</div>' : "")
    + '<div class="lib-confirm-actions"><button class="lib-btn" data-send-act="cancel" ' + (c.busy ? "disabled" : "") + '>取消</button>'
    + (changedErr ? '<button class="lib-btn" data-send-act="reprepare" ' + (c.busy ? "disabled" : "") + '>重新检索并确认</button>' : "")
    + (selectedCount?'<button class="lib-btn" data-send-act="document" title="将勾选的片段交给文稿助手，结果独立保存，可撤回" '+(c.busy?'disabled':'')+'>生成文稿</button>':"")
    + '<button class="lib-btn primary" data-send-act="confirm" ' + (c.busy ? "disabled" : "") + '>' + (c.busy ? "正在发送…" : (selectedCount ? "确认发送（" + selectedCount + " 段）" : "不带资料继续")) + '</button></div></div>';
}
async function confirmSend(delivery=false) {
  const c = state.confirm;
  if (!c || c.busy) return;
  const p = c.pending, ids = Array.from(c.selected), noMaterial = ids.length === 0;
  c.busy = true; c.error = null; c.errorCode = null; renderSendConfirm();
  try {
    await askNow(p, ids, { delivery, confirmed: true, remember: false, noMaterial: noMaterial });
    closeSendConfirm();
  } catch (e) {
    const ce = state.confirm || c;
    ce.busy = false; ce.error = e.message || "发送失败"; ce.errorCode = e.code || null;
    renderSendConfirm();
  }
}
/* ---- 复述确认（B 组实验开关）：在 prepare 之后、ask 之前单独调用模型，不修改 prepare ---- */
function renderRestateModal() {
  const el = document.getElementById("library-restate");
  if (!el) return;
  const rs = state.restate;
  if (!rs) { el.classList.add("hidden"); el.innerHTML = ""; return; }
  el.classList.remove("hidden");
  const loading = rs.status === "loading";
  const q = rs.question || "";
  el.innerHTML = '<div class="lib-send-modal" role="dialog" aria-label="复述确认">'
    + '<div class="lib-preview-head"><div><div class="lib-preview-title">' + (loading ? "正在整理你的问题…" : "请确认我的理解") + '</div><div class="lib-preview-meta">' + (loading ? "先复述，确认后才会把问题发给模型" : "确认后才会把问题发给模型，也可以改一下原问题") + '</div></div></div>'
    + '<div class="lib-recipient">你的问题：<b>' + esc(q) + '</b></div>'
    + (loading
      ? '<div class="lib-confirm-msg">正在生成复述，请稍候…</div>'
      : '<pre class="lib-restate-text">' + esc(rs.text || "") + '</pre>')
    + '<div class="lib-confirm-actions">'
    + '<button class="lib-btn" data-rs-act="edit">' + (loading ? "取消" : "不对，改一下") + '</button>'
    + '<button class="lib-btn primary" data-rs-act="confirm" ' + (loading ? "disabled" : "") + '>' + (loading ? "请稍候…" : "对，执行") + '</button>'
    + '</div></div>';
}
function openRestateGate(ctx) {
  // prepare 命中用 query，未命中（noHit）用 question，两者统一取
  const question = (ctx.pending && (ctx.pending.query || ctx.pending.question)) || "";
  const ac = new AbortController();
  const rs = { thread: ctx.thread, pending: ctx.pending, question: question, fragmentIds: ctx.fragmentIds, opts: ctx.opts, status: "loading", text: "", restateToken: "", ac: ac };
  state.restate = rs;
  renderRestateModal();
  return (async function () {
    try {
      const data = await api("restate", { method: "POST", body: { thread: rs.thread, message: rs.question }, signal: ac.signal });
      if (state.restate !== rs) return;
      rs.status = "ready"; rs.text = data.restatement || ""; rs.restateToken = data.restateToken || "";
      renderRestateModal();
    } catch (e) {
      if (state.restate !== rs) return;
      state.restate = null; renderRestateModal();
      restoreQuestion(rs.question);
      if (!e || e.code !== "ABORTED") toast(e.message || "生成复述失败", "error");
    }
  })();
}
function cancelRestate() {
  const rs = state.restate;
  if (!rs) return;
  try { rs.ac && rs.ac.abort(); } catch (e) {}
  state.restate = null; renderRestateModal();
  restoreQuestion(rs.question);
  const input = document.getElementById("input");
  if (input) { input.focus(); if (input.select) input.select(); }
}
async function confirmRestate() {
  const rs = state.restate;
  if (!rs || rs.status !== "ready") return;
  state.restate = null; renderRestateModal();
  try {
    await askNow(rs.pending, rs.fragmentIds, Object.assign({}, rs.opts, { restateToken: rs.restateToken }));
  } catch (e) {
    if (e.code === "RECIPIENT_CHANGED" || e.code === "FRAGMENT_CHANGED" || e.code === "LIBRARY_CHANGED" || e.code === "REQUEST_EXPIRED" || e.code === "SESSION_CHANGED") { toast(e.message + "，请重新发送问题", "warn"); restoreQuestion(rs.question); return; }
    toast(e.message || "发送失败", "error");
    restoreQuestion(rs.question);
  }
}
function openDelivery(id){
  window.dispatchEvent(new CustomEvent("open-delivery",{detail:id}));
}
async function startDocument({message,criteria,id,version,memories=[]}){
  const thread=currentThreadId();
  if(!thread)throw Error("请先打开一个会话");
  if(state.sendBusy||state.restate||state.confirm)throw Error("请先处理上一次请求");
  const prepared=await api("prepare",{method:"POST",body:{thread,message,document:{criteria,id,version},memories:memories.map(({id,revision})=>({id,revision}))}});
  if(thread!==currentThreadId())throw Error("会话已切换，请重新提交");
  const r=prepared.recipient;
  const extras=memories.length?"\n本次选用的记忆\n"+memories.map(x=>x.text).join("\n")+"\n":"";
  const details=version?"将发送第 "+version+" 版全文和修改要求，不会重新读取笔记。":(memories.length?"将发送任务要求和所选记忆，不附带聊天、文件或知识库。":"仅发送任务要求，不附带聊天、文件或知识库。");
  if(!confirm("交给 "+r.provider+" / "+r.id+" 生成文稿？\n"+details+extras+"文稿和版本历史保存在本机。"))return null;
  const body={thread,requestId:prepared.requestId,confirmed:true,noMaterial:true};
  if(webState()?.settings?.restateConfirm){
    const result=await api("restate",{method:"POST",body:{thread,message:prepared.query}});
    if(!confirm("请确认任务理解\n"+result.restatement))return null;
    body.restateToken=result.restateToken;
  }
  if(thread!==currentThreadId())throw Error("会话已切换，请重新提交");
  const data=await api("ask",{method:"POST",body});
  if(thread===currentThreadId()){await refreshSessionAndHistory();pollHistory()}
  return data.entry.deliveryId;
}

async function askNow(pending, fragmentIds, opts) {
  opts = opts || {};
  const thread = currentThreadId();
  if (!thread) throw new Error("没有活动会话");
  if (state.sendBusy) throw new Error("资料问答正在发送中，请稍候");
  if(pending.selectedMemory?.length&&JSON.stringify(pending.selectedMemory.map(({id,revision})=>({id,revision})))!==JSON.stringify(window.piMemory.refs()))throw Error("记忆已变化，请重新发送");
  const ws = webState();
  if (ws && ws.settings && ws.settings.restateConfirm && !opts.restateToken) {
    return openRestateGate({ thread: thread, pending: pending, fragmentIds: fragmentIds || [], opts: opts });
  }
  state.sendBusy = true;
  try {
    const body = { thread: thread, requestId: pending.requestId, fragmentIds: fragmentIds || [], confirmed: !!opts.confirmed, remember: false, noMaterial: !!opts.noMaterial };
    if (opts.delivery) body.delivery=true;
    if (opts.restateToken) body.restateToken = opts.restateToken;
    let data;
    try {
      data = await api("ask", { method: "POST", body: body });
    } catch (e) {
      // 前端设置状态滞后或服务端强制开启复述时，收到 409 RESTATE_REQUIRED 自动转入复述确认门禁而不是卡死
      if (e && e.code === "RESTATE_REQUIRED") {
        return openRestateGate({ thread: thread, pending: pending, fragmentIds: fragmentIds || [], opts: opts });
      }
      throw e;
    }
    if(pending.selectedMemory?.length)window.piMemory?.sent(thread,pending.selectedMemory);
    if (currentThreadId() !== thread) {
      selectedByThread.delete(thread);rangeByThread.delete(thread);
      return data;
    }
    state.manual=[];selectedByThread.delete(thread);
    state.range=null;rangeByThread.delete(thread);
    state.noHit = null; state.runningEntryId = data.entry.id;
    if (state.session) state.session.runningId = data.entry.id;
    state.history.push(data.entry);
    renderAll(); pollHistory();
    if(data.entry.deliveryId)toast("已创建文稿任务，可在「任务与成果」查看","ok");
    return data;
  } finally { state.sendBusy = false; }
}
async function stopQA(entryId) {
  const thread = currentThreadId();
  if (!thread) return;
  try {
    const r = await api("stop", { method: "POST", body: { thread: thread, entryId: entryId || state.runningEntryId || undefined } });
    if (r.stopped) { toast("正在停止资料问答…", "warn"); setTimeout(pollHistory, 400); setTimeout(pollHistory, 1200); }
  } catch (e) { toast(e.message || "停止失败", "error"); }
}
async function stopIfRunning() {
  if (!state.runningEntryId && !(state.session && state.session.runningId)) return false;
  await stopQA(state.runningEntryId || state.session.runningId);
  return true;
}
async function retryEntry(entryId) {
  const entry = state.history.find(function (e) { return e.id === entryId; });
  if (!entry) return;

  if (state.runningEntryId) { toast("资料问答正在进行中，请等待完成或先停止", "warn"); return; }
  if (entry.range && entry.range.kind) {
    if (entry.library?.id !== state.session.activeLibraryId) { toast("请重新选择要引用的资料范围", "warn"); return; }
    const sc = entry.range.kind === "folder"
      ? { kind: "folder", folderId: entry.range.folderId, libraryId: entry.library.id }
      : { kind: "library", libraryId: entry.library.id };
    await runReferenceQuestion(entry.question, { manualFileIds: [], scope: sc });
    return;
  }
  const fileIds=[...new Set(entry.materials.map(m=>m.fileId))];
  if(!fileIds.length||entry.library?.id!==state.session.activeLibraryId){toast("请重新选择要引用的笔记","warn");return;}
  await runReferenceQuestion(entry.question,{manualFileIds:fileIds});
}
async function continueWithoutMaterial() {
  const nh = state.noHit;
  if (!nh) return;
  if (state.runningEntryId) { toast("资料问答正在进行中", "warn"); return; }
  if(nh.selectedMemory?.length){
    if(JSON.stringify(nh.selectedMemory.map(({id,revision})=>({id,revision})))!==JSON.stringify(window.piMemory.refs())){
      toast("记忆选择已变更，请重新发送问题","warn");return;
    }
    if(!confirm("未找到资料。继续使用下列记忆回答吗？\n"+nh.selectedMemory.map(m=>m.text).join("\n")))return;
  }
  try { await askNow(nh, [], { confirmed: true, remember: false, noMaterial: true }); }
  catch (e) {
    if (e.code === "REQUEST_EXPIRED" || e.code === "SESSION_CHANGED" || e.code === "RECIPIENT_CHANGED") toast(e.message + "，请重新发送问题", "warn");
    else toast(e.message || "发送失败", "error");
  }
}
async function runReferenceQuestion(question, opts) {
  opts = opts || {};
  const thread = currentThreadId();
  if (!thread) { toast("没有活动会话", "warn"); return; }
  const q = String(question || "").trim();
  if (!q) return;
  let manualIds = Array.isArray(opts.manualFileIds) ? opts.manualFileIds.slice() : null;
  let scopePayload = opts.scope || null;
  if (!manualIds) {
    manualIds = state.manual.filter(function (m) { return m.libraryId === state.session.activeLibraryId; }).map(function (m) { return m.fileId; });
    if (!manualIds.length && !scopePayload) scopePayload = rangePayload(state.range);
  }
  if (manualIds.length) scopePayload = null;
  const selectedMemory=opts.fromSend?window.piMemory?.chosen().slice()||[]:[];
  const body = { thread: thread, message: q, manualFileIds: manualIds,memories:selectedMemory.map(({id,revision})=>({id,revision})) };
  if (scopePayload) body.scope = scopePayload;
  let pending;
  try {
    pending = await api("prepare", { method: "POST", body: body });
    pending.selectedMemory=selectedMemory;
  } catch (e) { if(currentThreadId()!==thread)return; toast(e.message || "检索失败", e.code === "NO_LIBRARY" ? "warn" : "error"); restoreQuestion(q); return; }
  if (currentThreadId() !== thread) return;
  if (opts.fromSend) {
    if(JSON.stringify(body.memories)!==JSON.stringify(window.piMemory?.refs()||[])){toast("记忆选择已变化，请重新发送","warn");return;}
    const input=document.getElementById("input");
    const nowKey = state.manual.length ? ("manual:" + state.manual.map(function (m) { return m.fileId; }).join()) : ("scope:" + rangeKey(state.range));
    if (input.value.trim()!==q || state.session.activeLibraryId!==pending.library?.id || (opts.selectionKey && nowKey!==opts.selectionKey) || manualIds.join()!==state.manual.map(function (m) { return m.fileId; }).join()) {
      toast("问题或资料库已变更，请重新发送","warn");return;
    }
    window.__PIWEB__?.clearComposer();
  }
  if (!pending.hit) {
    state.noHit = { requestId: pending.requestId, question: q, library: pending.library, recipient: pending.recipient, terms: pending.terms || [], manualFileIds: manualIds, scope: pending.scope || scopePayload, selectedMemory };
    renderAll(); return;
  }
  state.confirm = { pending: pending, selected: new Set(pending.candidates.map(function (c) { return c.id; })), remember: false, busy: false, error: null, errorCode: null };
  renderSendConfirm();
}

function restoreQuestion(text) {
  const input = document.getElementById("input");
  if (!input || !String(text || "").trim()) return;
  // 输入框已有新草稿时绝不覆盖；仅在为空时放回原问题方便修改
  if (String(input.value || "").trim()) return;
  input.value = text;
  try { input.dispatchEvent(new Event("input", { bubbles: true })); } catch (e) {}
  input.focus();
}
async function handleSend(payload) {
  const target=currentThreadId();
  if(state.confirm||state.restate||state.sendBusy||state.preparing===target)return true;
  if(state.runningEntryId&&target===state.threadId){toast("请等待本次资料问答完成，或先停止","warn");return true;}
  if(!state.manual.length && !(state.range && state.range.libraryId))return false;
  if(target!==state.threadId || !state.sessionLoaded){toast("正在切换会话，请稍后再发送","warn");return true;}
  const message = (payload && (payload.message || payload.rawMessage) || "").trim();
  const images = (payload && payload.images) || [];
  const manualIds=state.manual.map(m=>m.fileId);
  const scopePayload=manualIds.length?null:rangePayload(state.range);
  const activeId = manualIds.length ? state.manual[0].libraryId : (state.range && state.range.libraryId);
  if (!activeId) return false;
  if (state.restate) { toast(state.restate.status === "loading" ? "正在整理你的问题，请稍候" : "请先确认或修改上面的复述", "warn"); return true; }
  if (state.runningEntryId || (state.session && state.session.runningId)) { toast("资料问答正在进行中，请等待完成或先停止", "warn"); return true; }
  const ws = webState();
  if (ws && ws.streaming) { toast("当前普通任务正在运行，请等待完成或停止后再使用资料问答（避免并发混入）", "warn"); return true; }
  if (images && images.length) { toast("资料问答暂不支持图片；如需发送图片，请先移除本次选用的笔记或资料范围", "warn"); return true; }
  if (!message) return true;
  if (state.sendBusy) { toast("资料问答正在发送中，请稍候", "warn"); return true; }
  const thread = currentThreadId();
  if (!thread) { toast("没有活动会话", "warn"); return true; }
  if(state.preparing===thread){toast("正在查找上一条问题，草稿已保留","warn");return true;}
  const selectionKey=manualIds.length?("manual:"+manualIds.join()):("scope:"+rangeKey(state.range));
  state.preparing=thread;renderRefBar();
  try {
    if(state.session.activeLibraryId!==activeId)await setSessionActive(activeId);
    const nowKey=state.manual.length?("manual:"+state.manual.map(m=>m.fileId).join()):("scope:"+rangeKey(state.range));
    if(thread!==currentThreadId() || nowKey!==selectionKey)return true;
    await runReferenceQuestion(message,{manualFileIds:manualIds,scope:scopePayload,fromSend:true,selectionKey:selectionKey});
  }catch(e){toast(e.message,"error");}
  finally { if(state.preparing===thread){state.preparing=null;renderRefBar();} }
  return true;
}

/* ================= 面板事件 ================= */
function onPanelClick(e) {
  const actEl = e.target.closest("[data-act]");
  if (!actEl) return;
  const act = actEl.dataset.act, id = actEl.dataset.id;
  if (act === "close") return closePanel();
  if (act === "connect") return doConnect();
  if (act === "project-history") return openProjectHistory();
  if(act==="manage"){state.manage=!state.manage;state.status=null;renderPanel();if(!state.manage)doSearch();return;}
  if(act==="more"){state.limit=(state.limit||40)+40;renderPanel();return;}
  if(act==="done"){closePanel();document.getElementById("input").focus();return;}
  if (act === "refresh") return doRefresh(id);
  if (act === "disconnect") return askDisconnect(id);
  if (act === "search") return doSearch();

  if (act === "use-library") return useRange(id, "library");
  if (act === "use-folder") {
    const folder = (state.folders || []).find(function (f) { return f.id === state.folderPick; });
    return useRange(id, "folder", folder);
  }
  if (act === "clear-range") return clearRange();
  if (act === "open") return openPreview(id, actEl.dataset.file, actEl.dataset.line);
  if (act === "pick") return pickManual(id, actEl.dataset.file, actEl.dataset.rel);
}

/* ================= 关闭线程前：项目流程文档（预览确认后写入资料库） ================= */
let flowDocResolve = null;

function flowDocAvailableLibs() {
  return (state.libraries || []).filter(function (l) { return l.available !== false; });
}

function beforeCloseThread(threadId) {
  if (!threadId) return Promise.resolve({ proceed: true });
  return (async function () {
    try {
      const data = await api("list");
      state.libraries = data.libraries || [];
    } catch (e) {
      return { proceed: true }; // 拿不到资料库列表时不阻塞关闭
    }
    const libs = flowDocAvailableLibs();
    if (!libs.length) return { proceed: true }; // 没有连接资料库：跳过生成，直接关闭
    let sess = null;
    try { sess = await api("session?thread=" + encodeURIComponent(threadId)); } catch (e) {}
    let libraryId = sess && sess.activeLibraryId && libs.some(function (l) { return l.id === sess.activeLibraryId; }) ? sess.activeLibraryId : null;
    if (!libraryId) libraryId = state.selectedId && libs.some(function (l) { return l.id === state.selectedId; }) ? state.selectedId : libs[0].id;
    return await new Promise(function (resolve) {
      flowDocResolve = resolve;
      state.flowDoc = { open: true, thread: threadId, libraryId: libraryId, phase: "loading", content: "", fileName: "", exists: false, libName: "", error: null, busy: false, message: "", reqSeq: 0 };
      renderFlowDocModal();
      loadFlowDocPreview();
    });
  })();
}

function finishFlowDoc(result) {
  state.flowDoc = null;
  const el = document.getElementById("library-flowdoc");
  if (el) { el.classList.add("hidden"); el.innerHTML = ""; }
  const resolve = flowDocResolve; flowDocResolve = null;
  if (resolve) resolve(result || { proceed: false });
}

function renderFlowDocModal() {
  const el = document.getElementById("library-flowdoc");
  if (!el) return;
  const fd = state.flowDoc;
  if (!fd) { el.classList.add("hidden"); el.innerHTML = ""; return; }
  el.classList.remove("hidden");
  let html = "";
  if (fd.phase === "loading") {
    html = '<div class="lib-send-modal lib-flowdoc-modal" role="dialog" aria-label="项目流程文档">'
      + '<div class="lib-preview-head"><div><div class="lib-preview-title">正在整理项目流程文档…</div><div class="lib-preview-meta">根据本次会话记录生成草稿；完成后先给你预览，确认后才会写入已连接的资料库。</div></div></div>'
      + '<div class="lib-confirm-msg">' + esc(fd.message || "模型正在整理，请稍候…") + '</div>'
      + '<div class="lib-confirm-actions"><button class="lib-btn" type="button" data-fd-act="cancel">取消（不关闭）</button></div></div>';
  } else if (fd.phase === "error") {
    html = '<div class="lib-send-modal lib-flowdoc-modal" role="dialog" aria-label="项目流程文档">'
      + '<div class="lib-preview-head"><div><div class="lib-preview-title">生成项目流程文档失败</div><div class="lib-preview-meta">线程还没有关闭；可以重试，或者不保存直接关闭。</div></div></div>'
      + '<div class="lib-status err">' + esc(fd.error || "生成失败") + '</div>'
      + '<div class="lib-confirm-actions"><button class="lib-btn" type="button" data-fd-act="cancel">取消（不关闭）</button>'
      + '<button class="lib-btn" type="button" data-fd-act="skip">不保存，直接关闭</button>'
      + '<button class="lib-btn primary" type="button" data-fd-act="retry">重试</button></div></div>';
  } else {
    const libs = flowDocAvailableLibs();
    const curLib = libs.find(function (l) { return l.id === fd.libraryId; }) || null;
    const libSel = libs.length > 1
      ? '<select id="lib-flowdoc-lib" class="lib-flowdoc-select">' + libs.map(function (l) { return '<option value="' + esc(l.id) + '"' + (l.id === fd.libraryId ? " selected" : "") + '>' + esc(l.name) + '</option>'; }).join("") + '</select>'
      : '<b>' + esc(fd.libName || (curLib && curLib.name) || "已连接资料库") + '</b>';
    html = '<div class="lib-send-modal lib-flowdoc-modal" role="dialog" aria-label="项目流程文档预览确认">'
      + '<div class="lib-preview-head"><div><div class="lib-preview-title">项目流程文档 · 保存前确认</div><div class="lib-preview-meta">关闭线程前先给你预览：可以直接修改，确认保存后才会写入已连接的资料库文件夹。</div></div></div>'
      + '<div class="lib-recipient">保存到资料库：' + libSel + ' · 文件：<b>' + esc(fd.fileName) + '</b>（' + (fd.exists ? "将更新已有文件" : "新建文件") + '）</div>'
      + '<textarea id="lib-flowdoc-text" class="lib-flowdoc-text" spellcheck="false">' + esc(fd.content) + '</textarea>'
      + (fd.error ? '<div class="lib-status err">' + esc(fd.error) + '</div>' : "")
      + '<div class="lib-confirm-actions">'
      + '<button class="lib-btn" type="button" data-fd-act="cancel"' + (fd.busy ? " disabled" : "") + '>取消（不关闭）</button>'
      + '<button class="lib-btn" type="button" data-fd-act="skip"' + (fd.busy ? " disabled" : "") + '>不保存，直接关闭</button>'
      + '<button class="lib-btn primary" type="button" data-fd-act="save"' + (fd.busy ? " disabled" : "") + '>' + (fd.busy ? "正在保存…" : "确认保存并关闭") + '</button>'
      + '</div></div>';
  }
  el.innerHTML = html;
}

async function loadFlowDocPreview() {
  const fd = state.flowDoc;
  if (!fd) return;
  const seq = ++fd.reqSeq;
  try {
    const data = await api("flow-doc/preview", { method: "POST", body: { thread: fd.thread, libraryId: fd.libraryId } });
    if (state.flowDoc !== fd || fd.reqSeq !== seq) return;
    fd.phase = "ready"; fd.content = data.content || ""; fd.fileName = data.fileName || ""; fd.exists = !!data.exists;
    fd.libName = (data.library && data.library.name) || ""; fd.error = null; fd.busy = false;
    renderFlowDocModal();
  } catch (e) {
    if (state.flowDoc !== fd || fd.reqSeq !== seq) return;
    if (e.code === "CANCELLED") return;
    fd.phase = "error"; fd.error = e.message || "生成失败"; fd.busy = false;
    renderFlowDocModal();
  }
}

function retryFlowDoc() {
  const fd = state.flowDoc;
  if (!fd) return;
  fd.phase = "loading"; fd.error = null; fd.busy = false; fd.message = "模型正在重新整理，请稍候…";
  renderFlowDocModal();
  loadFlowDocPreview();
}

function changeFlowDocLibrary(libraryId) {
  const fd = state.flowDoc;
  if (!fd || !libraryId || fd.libraryId === libraryId) return;
  fd.libraryId = libraryId; fd.phase = "loading"; fd.error = null; fd.busy = false; fd.message = "正在按所选资料库重新整理，请稍候…";
  renderFlowDocModal();
  loadFlowDocPreview();
}

async function cancelFlowDoc() {
  const fd = state.flowDoc;
  if (!fd) return;
  if (fd.phase === "loading") { try { await api("flow-doc/cancel", { method: "POST", body: { thread: fd.thread } }); } catch (e) {} }
  if (state.flowDoc === fd) finishFlowDoc({ proceed: false, saved: false });
}

async function saveFlowDoc() {
  const fd = state.flowDoc;
  if (!fd || fd.busy) return;
  const ta = document.getElementById("lib-flowdoc-text");
  const content = ta ? ta.value : fd.content;
  if (!content || !content.trim()) { fd.error = "文档内容不能为空，可直接修改或点击不保存关闭"; renderFlowDocModal(); return; }
  fd.busy = true; fd.error = null; fd.content = content;
  renderFlowDocModal();
  try {
    const r = await api("flow-doc/save", { method: "POST", body: { thread: fd.thread, libraryId: fd.libraryId, content: content, confirmed: true } });
    const libName = (r.library && r.library.name) || fd.libName || "";
    const fileName = (r.file && r.file.rel) || fd.fileName || "";
    toast("已保存到资料库「" + libName + "」：" + fileName, "ok");
    try { const d = await api("list"); state.libraries = d.libraries || state.libraries; } catch (e) {}
    if (state.flowDoc === fd) finishFlowDoc({ proceed: true, saved: true });
  } catch (e) {
    if (state.flowDoc === fd) { fd.busy = false; fd.error = e.message || "保存失败"; renderFlowDocModal(); }
  }
}

/* ================= 全局事件与轮询 ================= */
document.addEventListener("change", function (e) {
  if (e.target && e.target.id === "lib-scope") {
    state.selectedId=e.target.value;state.results=null;state.files=null;state.status=null;state.folderPick="";renderPanel();loadFolders(state.selectedId);doSearch();
  }
  if (e.target && e.target.id === "lib-notebook") {
    state.folderPick=e.target.value||"";
    const btn=document.getElementById("lib-use-folder");
    if(btn){btn.disabled=!state.folderPick;btn.classList.toggle("use-active",!!(state.range&&state.range.kind==="folder"&&state.range.folderId===state.folderPick));}
  }
});
document.addEventListener("click", onDocClick);
document.addEventListener("keydown", function (e) {
  if (e.key !== "Escape" || e.isComposing || e.defaultPrevented || webState()?.modalOpen) return;
  if(state.open||state.confirm||state.preview||state.projHist.open||state.confirmRemove||state.flowDoc||state.restate){
    e.preventDefault();e.stopImmediatePropagation();
  }
  if (state.flowDoc) return cancelFlowDoc();
  if (state.preview) return closePreview();
  if (state.restate) return cancelRestate();
  if (state.confirm) return state.confirm.busy?undefined:closeSendConfirm(true);
  if (state.projHist.open) return closeHistoryModal();
  if (state.confirmRemove) { state.confirmRemove = null; renderConfirm(); return; }
  if (state.open) closePanel();
},true);


let msgObserver = null;
function observeMessages() {
  const holder = document.getElementById("messages");
  if (!holder || msgObserver) return;
  msgObserver=new MutationObserver(()=>{
    if(state.threadId!==currentThreadId()||(!state.history.length&&!state.noHit))return;
    if(!holder.querySelector(".libqa-chat")&&!holder.querySelector(".pending-session"))renderChat();
  });
  msgObserver.observe(holder, { childList: true });
}
async function tick() {
  try {
    if (state.projHist.open && state.projHist.projectId && state.projHist.projectId !== currentProjectId()) closeHistoryModal();
    const tid = currentThreadId();
    if (tid && (tid !== state.threadId || (!state.sessionLoaded && !state.sessionLoading))) await syncThreadIfNeeded();
    else if (!tid && state.threadId !== null) await syncThreadIfNeeded();
    if (state.runningEntryId || (state.session && state.session.runningId)) await pollHistory();
  } catch (e) {}
}
function renderAll() { if (state.open && state.selectedId && state.foldersFor !== state.selectedId && !state.foldersLoading) loadFolders(state.selectedId); renderChat(); renderRefBar(); if (state.open) renderPanel(); if (state.projHist.open) renderHistoryModal(); }
function boot() {
  if (!ensureDom()) return false;
  observeMessages();
  if (window.MutationObserver && !window.__libTitleObserver) {
    const titleEl = document.getElementById("thread-title");
    if (titleEl) {
      window.__libTitleObserver = new MutationObserver(function () { if (currentThreadId() !== state.threadId) syncThreadIfNeeded(); });
      window.__libTitleObserver.observe(titleEl, { childList: true, characterData: true, subtree: true });
    }
  }
  window.__piPlusLibrary = { renderChat, startDocument, running:()=>state.threadId===currentThreadId() && !!state.runningEntryId, handleSend: handleSend, stopIfRunning: stopIfRunning, beforeCloseThread: beforeCloseThread };
  setInterval(tick, 320);
  tick();
  return true;
}
if (!boot()) {
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else setTimeout(boot, 80);
}
