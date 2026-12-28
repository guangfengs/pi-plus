/** 零依赖 unified diff 解析与单 hunk patch 构造。 */
export function unquoteGitPath(p) {
  const s = String(p || "");
  if (!(s.startsWith('"') && s.endsWith('"') && s.length >= 2)) return s;
  const inner = s.slice(1, -1);
  const chunks = [];
  let plain = "";
  const flushPlain = () => { if (plain) { chunks.push(Buffer.from(plain, "utf8")); plain = ""; } };
  const simpleEscapes = { "\\": "\\", '"': '"', n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", a: "\x07" };
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch !== "\\") { plain += ch; continue; }
    flushPlain();
    const next = inner[i + 1];
    if (next === undefined) { chunks.push(Buffer.from("\\")); break; }
    if (next >= "0" && next <= "7") {
      const m = /^[0-7]{1,3}/.exec(inner.slice(i + 1, i + 4));
      chunks.push(Buffer.from([parseInt(m[0], 8) & 0xff]));
      i += m[0].length;
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(simpleEscapes, next)) {
      chunks.push(Buffer.from(simpleEscapes[next], "utf8"));
      i++;
      continue;
    }
    plain += next;
    i++;
  }
  flushPlain();
  return Buffer.concat(chunks).toString("utf8");
}

export function quoteGitPath(p) {
  const s = String(p || "");
  if (/^[\x20-\x21\x23-\x5b\x5d-\x7e]+$/.test(s)) return s;
  const bytes = Buffer.from(s, "utf8");
  let out = '"';
  for (const b of bytes) {
    if (b === 0x22) out += '\\"';
    else if (b === 0x5c) out += "\\\\";
    else if (b === 0x0a) out += "\\n";
    else if (b === 0x09) out += "\\t";
    else if (b >= 32 && b < 127) out += String.fromCharCode(b);
    else out += "\\" + b.toString(8).padStart(3, "0");
  }
  return out + '"';
}

function stripDiffPrefix(p) {
  if (p.startsWith("a/")) return p.slice(2);
  if (p.startsWith("b/")) return p.slice(2);
  return p;
}

function parseDiffPathHeader(raw) {
  const s = raw.slice(4).replace(/\r$/, "");
  let token = s;
  if (s.startsWith('"')) {
    let end = -1;
    for (let i = 1; i < s.length; i++) {
      if (s[i] === "\\") { i++; continue; }
      if (s[i] === '"') { end = i; break; }
    }
    token = end > 0 ? s.slice(0, end + 1) : s;
  } else {
    const tab = s.indexOf("\t");
    token = tab >= 0 ? s.slice(0, tab) : s;
  }
  const unquoted = unquoteGitPath(token);
  if (unquoted === "/dev/null") return { path: null, isNull: true };
  return { path: stripDiffPrefix(unquoted), isNull: false };
}

export function parseUnifiedDiff(text) {
  const files = [];
  if (!text) return files;
  const lines = text.split("\n");
  let cur = null;
  let hunk = null;
  let oldRem = 0;
  let newRem = 0;
  const closeHunk = () => { hunk = null; oldRem = 0; newRem = 0; };
  const closeFile = () => {
    closeHunk();
    if (cur) {
      if (!cur.path) cur.path = cur.newPath || cur.oldPath || "";
      files.push(cur);
    }
    cur = null;
  };
  for (let raw of lines) {
    if (raw.endsWith("\r")) raw = raw.slice(0, -1);
    if (hunk && (oldRem > 0 || newRem > 0)) {
      if (raw.startsWith("\\")) { hunk.lines.push({ t: "meta", text: raw }); continue; }
      if (raw.startsWith("+")) { hunk.lines.push({ t: "add", text: raw.slice(1) }); newRem--; }
      else if (raw.startsWith("-")) { hunk.lines.push({ t: "del", text: raw.slice(1) }); oldRem--; }
      else if (raw.startsWith(" ")) { hunk.lines.push({ t: "ctx", text: raw.slice(1) }); oldRem--; newRem--; }
      else { hunk.lines.push({ t: "ctx", text: raw }); oldRem--; newRem--; }
      if (oldRem <= 0 && newRem <= 0) closeHunk();
      continue;
    }
    if (raw.startsWith("diff --git ")) {
      closeFile();
      cur = { oldPath: null, newPath: null, path: "", isNew: false, isDeleted: false, isRenamed: false, hunks: [] };
      continue;
    }
    if (!cur) continue;
    if (raw.startsWith("new file mode")) { cur.isNew = true; continue; }
    if (raw.startsWith("deleted file mode")) { cur.isDeleted = true; continue; }
    if (raw.startsWith("rename from ")) { cur.oldPath = unquoteGitPath(raw.slice(12).replace(/\t$/, "")); cur.isRenamed = true; continue; }
    if (raw.startsWith("rename to ")) { cur.newPath = unquoteGitPath(raw.slice(10).replace(/\t$/, "")); cur.path = cur.newPath; cur.isRenamed = true; continue; }
    if (raw.startsWith("--- ")) {
      closeHunk();
      const p = parseDiffPathHeader(raw);
      if (p.isNull) { cur.oldPath = null; cur.isNew = true; }
      else cur.oldPath = p.path;
      continue;
    }
    if (raw.startsWith("+++ ")) {
      const p = parseDiffPathHeader(raw);
      if (p.isNull) { cur.newPath = null; cur.isDeleted = true; }
      else cur.newPath = p.path;
      cur.path = cur.newPath || cur.oldPath || "";
      continue;
    }
    if (raw.startsWith("@@ ")) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(raw);
      if (!m) continue;
      hunk = { header: raw, context: (m[5] || "").trim(), lines: [] };
      oldRem = m[2] === undefined ? 1 : Number(m[2]);
      newRem = m[4] === undefined ? 1 : Number(m[4]);
      cur.hunks.push(hunk);
      if (oldRem === 0 && newRem === 0) closeHunk();
      continue;
    }
  }
  closeFile();
  return files;
}

export function buildHunkPatch(file, hunk) {
  const a = file.oldPath || file.path;
  const b = file.newPath || file.path;
  // hunk 级 patch 针对当前内容路径构造（rename 已存在于 index/工作区时，再带 rename 头会报 old path 不存在）
  const curPath = (file.isDeleted ? a : b) || a;
  const oldHeader = file.isDeleted ? a : curPath;
  let out = `diff --git ${quoteGitPath("a/" + oldHeader)} ${quoteGitPath("b/" + curPath)}\n`;
  if (file.isNew) {
    out += "new file mode 100644\n--- /dev/null\n+++ " + quoteGitPath("b/" + b) + "\n";
  } else if (file.isDeleted) {
    out += "deleted file mode 100644\n--- " + quoteGitPath("a/" + a) + "\n+++ /dev/null\n";
  } else {
    out += "--- " + quoteGitPath("a/" + oldHeader) + "\n+++ " + quoteGitPath("b/" + curPath) + "\n";
  }
  out += hunk.header + "\n";
  for (const l of hunk.lines) {
    if (l.t === "ctx") out += " " + l.text + "\n";
    else if (l.t === "add") out += "+" + l.text + "\n";
    else if (l.t === "del") out += "-" + l.text + "\n";
    else if (l.t === "meta") out += l.text + "\n";
  }
  return out;
}

