/**
 * Pi Plus 记忆管理弹窗（独立模块，仅依赖注入参数与固定接口）。
 * 导出 memoryCenter({ modal, close, S, getJson, post, showToast, selected, apply, prefill, changed })
 * 所有记忆文本只通过 textContent 写入；保存与选用彼此独立，绝不静默选用。
 */
const KINDS = [
  ["personal", "个人偏好（跨项目）", "个人偏好", "跨项目可见"],
  ["project", "当前项目（仅本项目）", "当前项目", "仅本项目可见"],
  ["experience", "工作经验（仅本项目）", "工作经验", "仅本项目可见"],
];
const KIND_MAP = new Map(KINDS.map(([v, label, name, scope]) => [v, { label, name, scope }]));
const MAX_PICK = 5, MAX_CHARS = 1200, MAX_TEXT = 400;

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}
const errText = (e) => (e && e.message ? String(e.message) : e == null ? "未知错误" : String(e));
const charLen = (s) => [...String(s || "")].length;
function Btn(label, cls, dataKey) {
  const b = el("button", "mem-btn" + (cls ? " " + cls : ""), label);
  b.type = "button";
  if (dataKey) b.dataset[dataKey] = "";
  return b;
}

export function memoryCenter({ modal, close, S, getJson, post, showToast, selected, apply, prefill, changed }) {
  modal.classList.add("memory-center");
  modal.setAttribute("aria-label", "记忆管理");
  const projectId = String((S && S.projectId) || "");
  const hasSession = !!(S && (S.activeThreadId || S.threadId));

  modal.innerHTML = `
    <header class="mem-head">
      <div class="mem-titles"><strong>记忆管理</strong><small>仅保存在本机 · 明确选用后才发送</small></div>
      <button type="button" class="mem-x" data-mem-close aria-label="关闭记忆管理">×</button>
    </header>
    <div class="mem-scroll">
      <p class="mem-note">记忆只保存在本机。只有在对话中明确选用后，所选内容才会随消息发送；删除记忆不会撤销已经发送给模型的内容。</p>
      <div class="mem-tools">
        <button type="button" class="mem-btn primary" data-mem-new>＋ 新建记忆</button>
        <input type="search" class="mem-search" data-mem-search placeholder="搜索记忆内容" aria-label="搜索记忆">
      </div>
      <form class="mem-form" data-mem-form hidden novalidate>
        <h3 data-mem-form-title>新建记忆</h3>
        <label class="mem-field">类型
          <select data-mem-kind>${KINDS.map(([v, l]) => `<option value="${v}">${l}</option>`).join("")}</select>
        </label>
        <p class="mem-scope" data-mem-scope></p>
        <textarea data-mem-text rows="3" maxlength="${MAX_TEXT}" placeholder="写下需要记住的内容（最多 400 字符）"></textarea>
        <div class="mem-form-foot">
          <small data-mem-count>0/${MAX_TEXT}</small>
          <span class="mem-error" data-mem-error role="alert"></span>
          <button type="button" class="mem-btn" data-mem-cancel>取消</button>
          <button type="submit" class="mem-btn primary" data-mem-save>保存记忆</button>
        </div>
      </form>
      <div class="mem-list" data-mem-list></div>
    </div>
    <footer class="mem-foot">
      <div class="mem-picked"><span data-mem-picked>未选择</span>
        <small>${hasSession ? "未选择时点击「本次使用」将清空已选记忆" : "当前没有打开的会话：可以管理记忆，但需打开会话后才能选用"}</small>
      </div>
      <button type="button" class="mem-btn primary" data-mem-apply>本次使用</button>
    </footer>`;

  const $ = (q) => modal.querySelector(q);
  const listEl = $("[data-mem-list]"), formEl = $("[data-mem-form]"), kindSel = $("[data-mem-kind]");
  const textEl = $("[data-mem-text]"), saveBtn = $("[data-mem-save]"), newBtn = $("[data-mem-new]");
  const applyBtn = $("[data-mem-apply]"), searchEl = $("[data-mem-search]");

  let items = [], loading = true, loadError = "", query = "", busy = false, applying = false;
  let editing = null; // {id, revision, kind, enabled}；id 为空表示新建
  let formError = "";
  const picked = new Set((Array.isArray(selected) ? selected : []).map((e) => e && e.id).filter((id) => typeof id === "string"));
  const toast = (text, type) => { try { if (typeof showToast === "function") showToast(text, type || ""); } catch { /* 可选 */ } };
  const pickedItems = () => items.filter((it) => picked.has(it.id) && it.enabled);

  function updateFoot() {
    const chosen = pickedItems();
    const chars = chosen.reduce((n, it) => n + charLen(it.text), 0);
    $("[data-mem-picked]").textContent = hasSession
      ? (chosen.length ? `已选 ${chosen.length}/${MAX_PICK} 条 · ${chars}/${MAX_CHARS} 字符` : "未选择记忆")
      : "当前无会话";
    applyBtn.disabled = busy || loading || !!editing || applying || !hasSession;
  }

  function updateFormMeta() {
    const isEdit = !!(editing && editing.id);
    formEl.hidden = !editing;
    if (!editing) return;
    $("[data-mem-form-title]").textContent = isEdit ? "编辑记忆" : "新建记忆";
    saveBtn.textContent = isEdit ? "保存修改" : "保存记忆";
    kindSel.value = editing.kind;
    kindSel.disabled = busy || isEdit;
    textEl.disabled = busy;
    saveBtn.disabled = busy;
    $("[data-mem-cancel]").disabled = busy;
    const info = KIND_MAP.get(editing.kind) || KIND_MAP.get("project");
    $("[data-mem-scope]").textContent = editing.kind === "personal"
      ? "个人偏好会跨项目显示，可在任意项目中选用。"
      : isEdit
        ? `${info.label}仅作用于当前项目，其他项目看不到。`
        : `${info.label}：只保存在当前项目，其他项目看不到。`;
  }

  function updateCount() {
    $("[data-mem-count]").textContent = `${charLen(textEl.value.trim())}/${MAX_TEXT}`;
    $("[data-mem-error]").textContent = formError;
  }

  function updateControls() {
    newBtn.disabled = busy || loading;
    applyBtn.disabled = busy || loading || !!editing || applying || !hasSession;
    saveBtn.disabled = busy || !editing;
    $("[data-mem-cancel]").disabled = busy;
    kindSel.disabled = busy || !editing || !!editing.id;
    textEl.disabled = busy || !editing;
  }

  function openForm(opts) {
    editing = {
      id: opts.id || null, revision: opts.revision,
      kind: KIND_MAP.has(opts.kind) ? opts.kind : "project", enabled: opts.enabled !== false,
    };
    formError = "";
    textEl.value = String(opts.text || "");
    if(charLen(textEl.value)>MAX_TEXT) formError = "内容较长，请精简到 400 字以内再保存";
    formEl.querySelector(".mem-extract")?.remove();
    if(opts.lesson){
      const fill=Btn("带入上次修改要求","mem-extract");
      fill.onclick=()=>{
        const combined=[textEl.value.trim(),opts.lesson].filter(Boolean).join("\n");
        if(charLen(combined)>MAX_TEXT)return toast("内容较长，请先精简到 400 字以内","warn");
        textEl.value=combined;fill.remove();updateCount();textEl.focus();
      };
      textEl.after(fill);
    }
    updateFormMeta(); updateCount(); updateControls();
    formEl.scrollIntoView?.({ block: "nearest" });
    textEl.focus();
  }

  function closeForm() {
    if (busy) return;
    editing = null; formError = ""; formEl.hidden = true;
    updateCount(); updateControls();
  }

  function itemRow(it) {
    const row = el("div", "mem-item" + (it.enabled ? "" : " off"));
    row.dataset.memItem = it.id;
    const pick = el("input");
    pick.type = "checkbox";
    pick.dataset.memPick = "";
    pick.setAttribute("aria-label", "选用这条记忆");
    pick.checked = picked.has(it.id) && !!it.enabled;
    pick.disabled = !it.enabled || busy || !hasSession;
    pick.onchange = () => {
      if (!it.enabled) { pick.checked = false; return; }
      if (pick.checked) {
        const cur = pickedItems();
        const total = cur.reduce((n, x) => n + charLen(x.text), 0) + charLen(it.text);
        if (cur.length >= MAX_PICK) { pick.checked = false; return toast(`一次最多选用 ${MAX_PICK} 条记忆`, "warn"); }
        if (total > MAX_CHARS) { pick.checked = false; return toast(`选用的记忆总字数不能超过 ${MAX_CHARS} 字符`, "warn"); }
        picked.add(it.id);
      } else picked.delete(it.id);
      updateFoot();
    };
    row.append(pick);
    const main = el("div", "mem-main"), meta = el("div", "mem-meta");
    const info = KIND_MAP.get(it.kind) || { name: it.kind, scope: "" };
    meta.append(el("span", "mem-kind " + it.kind, `${info.name} · ${info.scope}`));
    if (!it.enabled) meta.append(el("span", "mem-offtag", "已停用"));
    main.append(meta, el("p", "mem-text", it.text));
    const acts = el("div", "mem-acts");
    const editBtn = Btn("编辑", "", "memEdit");
    editBtn.disabled = busy;
    editBtn.onclick = () => openForm({ id: it.id, revision: it.revision, kind: it.kind, enabled: it.enabled, text: it.text });
    const toggleBtn = Btn(it.enabled ? "停用" : "启用", "", "memToggle");
    toggleBtn.disabled = busy;
    toggleBtn.onclick = () => toggleItem(it);
    const removeBtn = Btn("删除", "danger", "memRemove");
    removeBtn.disabled = busy;
    removeBtn.onclick = () => removeItem(it);
    acts.append(editBtn, toggleBtn, removeBtn);
    row.append(main, acts);
    return row;
  }

  function renderList() {
    listEl.textContent = "";
    if (loading) { listEl.append(el("p", "mem-empty", "正在读取本机记忆…")); return; }
    if (loadError) {
      const box = el("div", "mem-empty mem-err");
      box.append(el("span", "", "读取记忆失败：" + loadError));
      const retry = Btn("重试", "", "memRetry");
      retry.onclick = load;
      box.append(retry);
      listEl.append(box);
      return;
    }
    const q = query.trim().toLowerCase();
    const shown = items.filter((it) => !q || String(it.text || "").toLowerCase().includes(q));
    if (!shown.length) {
      listEl.append(el("p", "mem-empty", items.length ? "没有匹配的记忆" : "还没有记忆。可以手动新建，或在对话中确认保存。"));
      return;
    }
    for (const it of shown) listEl.append(itemRow(it));
  }

  function refresh() { renderList(); updateFormMeta(); updateCount(); updateFoot(); updateControls(); }

  async function load() {
    loading = true; loadError = ""; refresh();
    try {
      const data = await getJson(`/api/memories?projectId=${encodeURIComponent(projectId)}`);
      items = Array.isArray(data && data.items) ? data.items : [];
      const byId = new Map(items.map((it) => [it.id, it]));
      for (const id of [...picked]) { const it = byId.get(id); if (!it || !it.enabled || !selected?.some(x=>x.id===id && x.revision===it.revision)) picked.delete(id); }
    } catch (e) { loadError = errText(e); }
    loading = false;
    refresh();
  }

  async function saveForm() {
    if (busy || !editing) return;
    const kind = kindSel.value, text = textEl.value.trim(), len = charLen(text);
    if (!KIND_MAP.has(kind)) { formError = "请选择记忆类型"; updateCount(); return; }
    if (len < 1) { formError = "记忆内容不能为空"; updateCount(); textEl.focus(); return; }
    if (len > MAX_TEXT) { formError = `记忆内容超过 ${MAX_TEXT} 字符上限`; updateCount(); textEl.focus(); return; }
    if (editing.id && kind !== editing.kind) { formError = "不能修改已有的记忆类型"; updateCount(); return; }
    busy = true; formError = ""; refresh();
    try {
      const item = editing.id
        ? { id: editing.id, revision: editing.revision, kind, text, enabled: editing.enabled }
        : { kind, text, enabled: true };
      const res = await post("/api/memories", { projectId, confirmed: true, action: "save", item });
      const saved = res && res.item ? res.item : item;
      const idx = items.findIndex((it) => it.id === saved.id);
      if (idx >= 0) items[idx] = saved; else items.push(saved);
      picked.delete(saved.id);
      editing = null; formError = ""; busy = false;
      refresh();
      if (typeof changed === "function") changed(items.slice());
      toast("已保存记忆", "ok");
    } catch (e) {
      busy = false; formError = errText(e); refresh(); toast(formError, "error");
    }
  }

  async function toggleItem(it) {
    if (busy) return;
    const next = !it.enabled;
    busy = true; refresh();
    try {
      const res = await post("/api/memories", {
        projectId, confirmed: true, action: "save",
        item: { id: it.id, revision: it.revision, kind: it.kind, text: it.text, enabled: next },
      });
      const saved = res && res.item ? res.item : { ...it, enabled: next };
      const idx = items.findIndex((x) => x.id === it.id);
      if (idx >= 0) items[idx] = saved;
      if (!saved.enabled) picked.delete(saved.id);
      busy = false; refresh();
      if (typeof changed === "function") changed(items.slice());
      toast(saved.enabled ? "已启用记忆" : "已停用记忆", "ok");
    } catch (e) { busy = false; refresh(); toast(errText(e), "error"); }
  }

  async function removeItem(it) {
    if (busy) return;
    if (!window.confirm("确定删除这条记忆吗？删除只影响本机保存，不会撤销已经发送给模型的内容。")) return;
    busy = true; refresh();
    try {
      await post("/api/memories", { projectId, confirmed: true, action: "remove", item: { id: it.id, revision: it.revision } });
      items = items.filter((x) => x.id !== it.id);
      picked.delete(it.id);
      if (editing && editing.id === it.id) editing = null;
      busy = false; refresh();
      if (typeof changed === "function") changed(items.slice());
      toast("已删除记忆", "ok");
    } catch (e) { busy = false; refresh(); toast(errText(e), "error"); }
  }

  async function applySelected() {
    if (!hasSession || busy || applying || loading || editing) return;
    const list = pickedItems();
    const chars = list.reduce((n, it) => n + charLen(it.text), 0);
    if(new Set(list.map(x=>x.text)).size!==list.length)return toast("内容重复，请只保留其中一条","warn");
    if (list.length > MAX_PICK || chars > MAX_CHARS) return toast(`一次最多选用 ${MAX_PICK} 条、共 ${MAX_CHARS} 字符记忆`, "warn");
    applying = true; updateFoot();
    try {
      if (typeof apply === "function") await apply(list);
      if (typeof close === "function") close();
    } catch (e) { toast("应用记忆失败：" + errText(e), "error"); }
    finally { applying = false; updateFoot(); }
  }

  $("[data-mem-close]").onclick = () => close && close();
  newBtn.onclick = () => openForm({ kind: "project", text: "" });
  $("[data-mem-cancel]").onclick = closeForm;
  kindSel.onchange = () => { if (editing) { editing.kind = kindSel.value; updateFormMeta(); } };
  textEl.oninput = () => { if (formError) formError = ""; updateCount(); };
  searchEl.oninput = () => { query = searchEl.value; renderList(); };
  formEl.onsubmit = (e) => { e.preventDefault(); saveForm(); };
  applyBtn.onclick = applySelected;

  refresh();
  load();
  if (prefill && typeof prefill === "object") openForm({ kind: prefill.kind, text: prefill.text, lesson:prefill.lesson });
}
