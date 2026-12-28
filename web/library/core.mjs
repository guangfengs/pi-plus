/**
 * Pi Plus 个人资料库核心模块（零依赖）
 * 负责：库绑定持久化、目录扫描与索引、只读原文读取、简单检索。
 * 配置与缓存均存放在资料库外的数据目录（默认 ~/.pi-plus/libraries），不触碰 web/data。
 * 唯一会写入被连接笔记目录的入口是 writeFlowDoc：只写库根目录下由服务端生成文件名的
 * 项目流程文档，且必须经前端预览确认后调用（由 flowdoc.mjs 编排）。
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";

export const DEFAULT_LIMITS = {
  maxFileBytes: 2 * 1024 * 1024,
  maxFiles: 5000,
  maxTotalBytes: 20 * 1024 * 1024,
  maxSearchResults: 50,
  maxPreviewBytes: 2 * 1024 * 1024,
};

export class LibraryError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function defaultDataDir() {
  return process.env.PI_LIBRARY_DATA_DIR
    ? path.resolve(process.env.PI_LIBRARY_DATA_DIR)
    : path.join(os.homedir(), ".pi-plus", "libraries");
}

const sha1 = (s) => crypto.createHash("sha1").update(s).digest("hex");
const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");
/** 文件级版本号：检索候选、历史来源与原文预览共用同一口径（基于整文件 hash），避免把片段 hash 当文件版本导致未改也误报变化。 */
function computeFileVersion(fileHash, fullText) {
  const textHash = sha1(String(fullText == null ? "" : fullText)).slice(0, 16);
  return sha1(fileHash + ":" + textHash).slice(0, 20);
}
const utf8Strict = new TextDecoder("utf-8", { fatal: true });

const SUPPORTED_EXTS = new Set([".md", ".markdown", ".txt"]);
const DEP_DIRS = new Set(["node_modules", "bower_components", ".venv", "venv", "__pycache__", "site-packages", "jspm_packages"]);
const TRASH_DIRS = new Set([".trash", "$recycle.bin", ".recycle", ".recycler", "recycled", ".trashes"]);
const CONFIG_DIRS = new Set([".obsidian", ".config", ".git", ".svn", ".hg", ".idea", ".vscode", ".pi-plus", ".pi"]);
const HIDDEN_DIR_REASON = "隐藏目录";

function classifyDirSkip(name) {
  const lower = name.toLowerCase();
  if (TRASH_DIRS.has(lower)) return "回收站";
  if (CONFIG_DIRS.has(lower)) return "配置目录";
  if (DEP_DIRS.has(lower)) return "依赖目录";
  if (name.startsWith(".") || name.startsWith("~") || name === "__MACOSX") return HIDDEN_DIR_REASON;
  return null;
}

function detectText(buf) {
  if (buf.length === 0) return { ok: true, text: "" };
  // UTF-16 BOM 或明显二进制
  if ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff)) {
    return { ok: false, reason: "编码不支持" };
  }
  if (buf.includes(0)) return { ok: false, reason: "二进制文件" };
  let body = buf;
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) body = buf.subarray(3);
  try {
    const text = utf8Strict.decode(body);
    return { ok: true, text };
  } catch {
    return { ok: false, reason: "编码不支持" };
  }
}

function titleFrom(name, text) {
  const base = name.replace(/\.[^.]+$/, "");
  if (/\.(md|markdown)$/i.test(name)) {
    // 线性扫描 ATX 标题：避免 "# ####...#x" 这类长串让嵌套量词正则产生灾难性回溯（O(n^2) 卡死事件循环）
    const head = String(text || "").slice(0, 32768);
    const lines = head.split("\n");
    for (let i = 0; i < Math.min(lines.length, 300); i++) {
      const raw = lines[i].replace(/\r$/, "");
      const m = /^[ \t]{0,3}(#{1,6})[ \t]+/.exec(raw);
      if (!m) continue;
      let t = raw.slice(m[0].length).replace(/[ \t]+$/g, "");
      t = t.replace(/#+$/g, "").trim();
      if (t) return t.slice(0, 120);
    }
  }
  return base || name;
}

function publicSkipped(skipped) {
  return { total: skipped.total, byReason: skipped.byReason, samples: skipped.samples };
}

async function ensureDir(p) {
  await fsp.mkdir(p, { recursive: true, mode: 0o700 });
  try { await fsp.chmod(p, 0o700); } catch { /* ignore */ }
}

async function writeJsonAtomic(file, obj) {
  await ensureDir(path.dirname(file));
  const tmp = file + "." + process.pid + "." + crypto.randomBytes(4).toString("hex") + ".tmp";
  try {
    await fsp.writeFile(tmp, JSON.stringify(obj, null, 2), { encoding: "utf8", mode: 0o600 });
    try { await fsp.chmod(tmp, 0o600); } catch { /* ignore */ }
    await fsp.rename(tmp, file);
    try { await fsp.chmod(file, 0o600); } catch { /* ignore */ }
  } catch (e) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

async function readJson(file, fallback, strictCorrupt = false) {
  try {
    return JSON.parse(await fsp.readFile(file, "utf8"));
  } catch (err) {
    // strictCorrupt=true 时只有文件不存在（ENOENT）才用默认值；JSON 损坏或权限错误必须抛错，防止下次保存清空原数据
    if (strictCorrupt && (!err || err.code !== "ENOENT")) throw err;
    return fallback;
  }
}

export function createLibraryStore(opts = {}) {
  const dataDir = path.resolve(opts.dataDir || defaultDataDir());
  const limits = { ...DEFAULT_LIMITS, ...(opts.limits || {}) };
  const configFile = path.join(dataDir, "libraries.json");
  const indexDir = path.join(dataDir, "indexes");
  const picker = opts.picker || null;

  async function loadConfig() {
    let cfg = null;
    try {
      cfg = await readJson(configFile, null, true);
    } catch (e) {
      throw new LibraryError(500, "CONFIG_CORRUPT", "资料库配置 libraries.json 读取或解析失败，已停止写入以防覆盖原文件：" + (e?.message || e));
    }
    if (!cfg || !Array.isArray(cfg.libraries)) return { version: 1, libraries: [] };
    return cfg;
  }
  async function saveConfig(cfg) {
    const libraries = cfg.libraries.map(({ _index, ...rest }) => rest);
    await writeJsonAtomic(configFile, { version: 1, libraries });
  }
  // 配置读写串行互斥（进程内）：所有 loadConfig -> 改 -> saveConfig 必须在锁内基于最新配置进行
  let configLock = Promise.resolve();
  function withConfigLock(fn) {
    const next = configLock.then(fn, fn);
    configLock = next.then(() => {}, () => {});
    return next;
  }
  let connectLock = Promise.resolve();
  function withConnectLock(fn) {
    const next = connectLock.then(fn, fn);
    connectLock = next.then(() => {}, () => {});
    return next;
  }
  function libMetaFields(lib) {
    return {
      available: lib.available !== false,
      unavailableReason: lib.unavailableReason || null,
      fileCount: lib.fileCount || 0,
      totalBytes: lib.totalBytes || 0,
      skipped: lib.skipped || { total: 0, byReason: {}, samples: [] },
      lastScanAt: lib.lastScanAt || null,
      lastUpdatedAt: lib.lastUpdatedAt || null,
      empty: !!lib.empty,
    };
  }
  /**
   * 扫描结束后在配置锁内把扫描结果合并进「最新」配置：
   * - 若扫描期间库已被断开删除，则删掉刚写出的索引文件并返回 null（防止断开后库和索引复活）；
   * - allowCreate=true 仅用于首次连接（新库不在配置里时新建条目）。
   */
  async function commitScannedLibrary(lib, opts = {}) {
    return withConfigLock(async () => {
      const fresh = await loadConfig();
      let target = fresh.libraries.find((l) => l.id === lib.id || (lib.dir && l.dir === lib.dir));
      if (!target) {
        if (!opts.allowCreate) {
          await fsp.rm(indexPath(lib.id), { force: true }).catch(() => {});
          return null;
        }
        target = { ...lib, ...libMetaFields(lib) };
        delete target._index;
        fresh.libraries.push(target);
      } else {
        Object.assign(target, libMetaFields(lib));
      }
      await saveConfig(fresh);
      return target;
    });
  }
  const indexPath = (id) => path.join(indexDir, id + ".json");
  // 进程内索引缓存：按库 ID + 目录缓存全文索引，用索引文件 mtime+size 校验有效性
  const indexCache = new Map();
  async function loadIndex(id) {
    return readJson(indexPath(id), null);
  }
  async function saveIndex(id, index) {
    await writeJsonAtomic(indexPath(id), index);
    indexCache.delete(id);
  }
  async function isAvailable(lib) {
    try {
      const lst = await fsp.lstat(lib.dir);
      if (lst.isSymbolicLink()) return { available: false, reason: "目录不可用（文件夹已被替换为软链接）" };
      if (!lst.isDirectory()) return { available: false, reason: "目录不可用（路径不是文件夹）" };
      const real = await fsp.realpath(lib.dir);
      if (path.resolve(real) !== path.resolve(lib.dir)) return { available: false, reason: "目录不可用（真实位置已变化或为越界链接）" };
      return { available: true };
    } catch {
      return { available: false, reason: "目录不可用（可能已断开、移动或被删除）" };
    }
  }
  function publicLib(lib) {
    const index = lib._index;
    return {
      id: lib.id,
      name: lib.name,
      dir: lib.dir,
      available: lib.available !== false,
      unavailableReason: lib.available === false ? lib.unavailableReason || "目录不可用" : null,
      fileCount: lib.fileCount || 0,
      totalBytes: lib.totalBytes || 0,
      connectedAt: lib.connectedAt,
      lastScanAt: lib.lastScanAt || null,
      lastUpdatedAt: lib.lastUpdatedAt || null,
      skipped: lib.skipped || { total: 0, byReason: {}, samples: [] },
      empty: (lib.fileCount || 0) === 0,
    };
  }
  async function withIndex(lib) {
    if (lib._index) return;
    // 命中缓存时只需一次 stat 校验：不再每次检索/预览都重新读取并 JSON.parse 整个全文索引
    const cached = indexCache.get(lib.id);
    let st = null;
    try { st = await fsp.stat(indexPath(lib.id)); } catch { /* 索引文件可能不存在 */ }
    if (cached && cached.dir === lib.dir && st && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      lib._index = cached.index;
      return;
    }
    const idx = await loadIndex(lib.id);
    if (idx && Array.isArray(idx.files)) {
      lib._index = idx;
      if (st) indexCache.set(lib.id, { index: idx, dir: lib.dir, mtimeMs: st.mtimeMs, size: st.size });
    }
    return lib;
  }

  async function scanDirectory(root, namespace = "", reuseMap = null) {
    const skipped = { total: 0, byReason: {}, samples: [] };
    const skip = (rel, reason) => {
      skipped.total++;
      skipped.byReason[reason] = (skipped.byReason[reason] || 0) + 1;
      if (skipped.samples.length < 30) skipped.samples.push({ rel, reason });
    };
    const rootLst = await fsp.lstat(root).catch(() => null);
    if (!rootLst) return { available: false, unavailableReason: "目录不可用（可能已断开、移动或被删除）", files: [], skipped };
    if (rootLst.isSymbolicLink()) return { available: false, unavailableReason: "目录不可用（文件夹已被替换为软链接）", files: [], skipped };
    if (!rootLst.isDirectory()) return { available: false, unavailableReason: "目录不可用（路径不是文件夹）", files: [], skipped };
    const rootReal = await fsp.realpath(root).catch(() => null);
    if (!rootReal || path.resolve(rootReal) !== path.resolve(root)) {
      return { available: false, unavailableReason: "目录不可用（真实位置已变化或为越界链接）", files: [], skipped };
    }
    const files = [];
    let totalBytes = 0;
    let reused = 0;
    let limitHitFiles = false;
    let limitHitBytes = false;

    async function walk(absDir, relDir) {
      let entries;
      try {
        entries = await fsp.readdir(absDir, { withFileTypes: true });
      } catch {
        skip(relDir || ".", "无法读取目录");
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
      for (const ent of entries) {
        const rel = relDir ? relDir + "/" + ent.name : ent.name;
        const abs = path.join(absDir, ent.name);
        if (ent.isSymbolicLink()) { skip(rel, "软链接"); continue; }
        if (ent.isDirectory()) {
          const reason = classifyDirSkip(ent.name);
          if (reason) { skip(rel + "/", reason); continue; }
          await walk(abs, rel);
          continue;
        }
        if (!ent.isFile()) { skip(rel, "非普通文件"); continue; }
        if (ent.name.startsWith(".")) { skip(rel, "隐藏文件"); continue; }
        const ext = path.extname(ent.name).toLowerCase();
        if (!SUPPORTED_EXTS.has(ext)) { skip(rel, "不支持的格式"); continue; }
        let st;
        try { st = await fsp.lstat(abs); } catch { skip(rel, "无法读取文件"); continue; }
        if (st.isSymbolicLink()) { skip(rel, "软链接"); continue; }
        if (st.size > limits.maxFileBytes) { skip(rel, "文件超限"); continue; }
        if (files.length >= limits.maxFiles) {
          if (!limitHitFiles) { skip(rel, "总篇数超限"); limitHitFiles = true; } else skip(rel, "总篇数超限");
          continue;
        }
        if (totalBytes + st.size > limits.maxTotalBytes) {
          if (!limitHitBytes) { skip(rel, "总大小超限"); limitHitBytes = true; } else skip(rel, "总大小超限");
          continue;
        }
        const prev = reuseMap ? reuseMap.get(rel) : null;
        if (prev && prev.size === st.size && Math.abs(prev.mtimeMs - st.mtimeMs) < 0.5) {
          totalBytes += prev.size;
          reused++;
          files.push(prev);
          continue;
        }
        let buf;
        try { buf = await fsp.readFile(abs); } catch { skip(rel, "无法读取文件"); continue; }
        const dec = detectText(buf);
        if (!dec.ok) { skip(rel, dec.reason); continue; }
        const text = dec.text;
        // 再次校验真实位置未跳出根目录（防中途替换）
        try {
          const realFile = await fsp.realpath(abs);
          if (realFile !== rootReal && !realFile.startsWith(rootReal + path.sep)) { skip(rel, "软链接"); continue; }
        } catch { skip(rel, "无法读取文件"); continue; }
        totalBytes += buf.length;
        files.push({
          id: sha1(namespace + "\0" + rel).slice(0, 16),
          rel,
          name: ent.name,
          title: titleFrom(ent.name, text),
          size: buf.length,
          mtimeMs: st.mtimeMs,
          updatedAt: new Date(st.mtimeMs).toISOString(),
          hash: sha256(text).slice(0, 24),
          text,
        });
      }
    }
    await walk(rootReal, "");
    files.sort((a, b) => a.rel.localeCompare(b.rel, "zh-CN"));
    return { available: true, rootReal, files, skipped, totalBytes, reused };
  }

  async function applyScanToLibrary(lib, opts = {}) {
    const oldIndex = (await loadIndex(lib.id)) || { files: [] };
    const oldFiles = Array.isArray(oldIndex.files) ? oldIndex.files : [];
    const oldByRel = new Map(oldFiles.map((f) => [f.rel, f]));
    const scan = await scanDirectory(lib.dir, lib.id, oldByRel);
    if (!scan.available) {
      lib.available = false;
      lib.unavailableReason = scan.unavailableReason;
      lib.lastScanAt = new Date().toISOString();
      return { added: [], modified: [], deleted: [], scan, index: oldIndex, changed: false };
    }
    const newByRel = new Map(scan.files.map((f) => [f.rel, f]));
    const added = [], modified = [], deleted = [];
    for (const f of scan.files) {
      const old = oldByRel.get(f.rel);
      if (!old) added.push(f.rel);
      else if (old.hash !== f.hash) modified.push(f.rel);
    }
    for (const old of oldFiles) {
      if (!newByRel.has(old.rel)) deleted.push(old.rel);
    }
    let lastUpdatedAt = null;
    for (const f of scan.files) {
      if (!lastUpdatedAt || f.mtimeMs > Date.parse(lastUpdatedAt)) lastUpdatedAt = f.updatedAt;
    }
    const changed = added.length > 0 || modified.length > 0 || deleted.length > 0 || !oldIndex.files || oldIndex.rootReal !== scan.rootReal;
    let index = oldIndex;
    if (changed || opts.forceWrite) {
      index = {
        version: 1,
        libraryId: lib.id,
        rootReal: scan.rootReal,
        indexedAt: new Date().toISOString(),
        files: scan.files,
      };
      await saveIndex(lib.id, index);
    } else if (scan.reused === scan.files.length && oldIndex.files) {
      // 文件未变：复用旧索引对象，不重写索引文件
      index = oldIndex;
    }
    lib._index = index;
    lib.available = true;
    lib.unavailableReason = null;
    lib.fileCount = scan.files.length;
    lib.totalBytes = scan.totalBytes;
    lib.skipped = publicSkipped(scan.skipped);
    lib.lastScanAt = new Date().toISOString();
    lib.lastUpdatedAt = lastUpdatedAt;
    lib.empty = scan.files.length === 0;
    return { added, modified, deleted, scan, index, changed };
  }

  /** prepare 前调用：增量检查新增/修改/删除；未变文件复用索引；校验根未变为软链接或越界。 */
  async function syncLibrary(id) {
    const { lib } = await getLibrary(id);
    const diff = await applyScanToLibrary(lib);
    const committed = await commitScannedLibrary(lib);
    if (!committed) {
      return { ok: false, code: "UNAVAILABLE", error: "资料库在扫描期间已被断开", library: publicLib(lib), diff: { added: [], modified: [], deleted: [] } };
    }
    if (!diff.scan.available) {
      return { ok: false, code: "UNAVAILABLE", error: lib.unavailableReason, library: publicLib(lib), diff: { added: [], modified: [], deleted: [] } };
    }
    return {
      ok: true,
      library: publicLib(lib),
      diff: { added: diff.added, modified: diff.modified, deleted: diff.deleted },
      reused: diff.scan.reused || 0,
    };
  }

  async function connectFromPicker() {
    return withConnectLock(async () => {
      if (!picker) throw new LibraryError(500, "PICKER_MISSING", "目录选择器未配置");
      const picked = await picker.pickFolder();
      if (!picked || picked.cancelled) return { cancelled: true };
      const rawDir = picked.path;
      if (typeof rawDir !== "string" || !path.isAbsolute(rawDir)) {
        throw new LibraryError(400, "INVALID_DIR", "选择的不是有效文件夹");
      }
      const lst = await fsp.lstat(rawDir).catch(() => null);
      if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) throw new LibraryError(400, "INVALID_DIR", "选择的不是有效文件夹");
      const realDir = await fsp.realpath(rawDir);
      const cfg = await loadConfig();
      let lib = cfg.libraries.find((l) => l.dir === realDir);
      let existing = false;
      if (lib) {
        existing = true;
      } else {
        const id = "lib-" + crypto.randomBytes(5).toString("hex");
        lib = {
          id,
          name: path.basename(realDir) || realDir,
          dir: realDir,
          connectedAt: new Date().toISOString(),
          available: true,
          fileCount: 0,
          totalBytes: 0,
          skipped: { total: 0, byReason: {}, samples: [] },
        };
      }
      const diff = await applyScanToLibrary(lib);
      await commitScannedLibrary(lib, { allowCreate: !existing });
      const listed = (await loadConfig()).libraries.find((l) => l.dir === realDir) || lib;
      return { cancelled: false, existing, library: publicLib(listed), diff: { added: diff.added.length, modified: diff.modified.length, deleted: diff.deleted.length } };
    });
  }

  async function listLibraries() {
    const cfg = await loadConfig();
    const updates = new Map();
    for (const lib of cfg.libraries) {
      const av = await isAvailable(lib);
      if (av.available && lib.available === false) updates.set(lib.id, { available: true, unavailableReason: null });
      else if (!av.available && lib.available !== false) updates.set(lib.id, { available: false, unavailableReason: av.reason });
      if (updates.has(lib.id)) { lib.available = updates.get(lib.id).available; lib.unavailableReason = updates.get(lib.id).unavailableReason; }
    }
    if (updates.size) {
      await withConfigLock(async () => {
        const fresh = await loadConfig();
        let dirty = false;
        for (const fl of fresh.libraries) {
          const u = updates.get(fl.id);
          if (u && (fl.available !== u.available || fl.unavailableReason !== u.unavailableReason)) {
            fl.available = u.available; fl.unavailableReason = u.unavailableReason; dirty = true;
          }
        }
        if (dirty) await saveConfig(fresh);
      });
    }
    return { libraries: cfg.libraries.map(publicLib) };
  }

  async function getLibrary(id) {
    if (typeof id !== "string" || !/^lib-[a-z0-9]+$/.test(id)) throw new LibraryError(400, "BAD_ID", "无效的资料库 ID");
    const cfg = await loadConfig();
    const lib = cfg.libraries.find((l) => l.id === id);
    if (!lib) throw new LibraryError(404, "NOT_FOUND", "资料库不存在或已断开");
    return { cfg, lib };
  }

  async function refreshLibrary(id) {
    const { lib } = await getLibrary(id);
    const diff = await applyScanToLibrary(lib);
    const committed = await commitScannedLibrary(lib);
    if (!committed) {
      return { ok: false, code: "UNAVAILABLE", error: "资料库已被断开", library: publicLib(lib), diff: { added: [], modified: [], deleted: [] } };
    }
    if (!diff.scan.available) {
      return {
        ok: false,
        code: "UNAVAILABLE",
        error: lib.unavailableReason,
        library: publicLib(lib),
        diff: { added: 0, modified: 0, deleted: 0 },
      };
    }
    return {
      ok: true,
      library: publicLib(lib),
      diff: { added: diff.added, modified: diff.modified, deleted: diff.deleted },
    };
  }

  async function removeLibrary(id) {
    return withConfigLock(async () => {
      const fresh = await loadConfig();
      const lib = fresh.libraries.find((l) => l.id === id);
      if (!lib) throw new LibraryError(404, "NOT_FOUND", "资料库不存在或已断开");
      fresh.libraries = fresh.libraries.filter((l) => l.id !== id);
      await saveConfig(fresh);
      await fsp.rm(indexPath(id), { force: true }).catch(() => {});
      indexCache.delete(id);
      return { removed: true, id, name: lib.name };
    });
  }

  /** 从已索引文件的相对路径生成"笔记本"目录清单（含多层子目录，文件数按递归统计）。 */
  function folderCatalog(files) {
    const counts = new Map();
    for (const f of files) {
      const parts = String(f.rel || "").split("/");
      if (parts.length < 2) continue;
      let rel = "";
      for (let i = 0; i < parts.length - 1; i++) {
        rel = rel ? rel + "/" + parts[i] : parts[i];
        counts.set(rel, (counts.get(rel) || 0) + 1);
      }
    }
    return [...counts.entries()].map(([rel, fileCount]) => {
      const id = "dir-" + sha1(rel).slice(0, 12);
      return { id, folderId: id, rel, name: rel.slice(rel.lastIndexOf("/") + 1), depth: rel.split("/").length, fileCount };
    }).sort((a, b) => a.rel.localeCompare(b.rel, "zh-CN"));
  }

  async function listFiles(id) {
    const { lib } = await getLibrary(id);
    await withIndex(lib);
    if (!lib._index) await applyScanToLibrary(lib);
    const files = (lib._index?.files || []).map((f) => ({
      fileId: f.id, name: f.name, title: f.title, rel: f.rel, size: f.size, updatedAt: f.updatedAt,
    }));
    const folders = folderCatalog(lib._index?.files || []);
    return { library: publicLib(lib), files, folders };
  }

  /** 只返回服务端根据索引生成的笔记本目录，不接受前端路径参数。 */
  async function listFolders(id) {
    const { lib } = await getLibrary(id);
    await withIndex(lib);
    if (!lib._index) await applyScanToLibrary(lib);
    return { library: publicLib(lib), folders: folderCatalog(lib._index?.files || []) };
  }

  async function readLibraryFile(id, fileId, opts = {}) {
    if (typeof fileId !== "string" || !/^[a-f0-9]{16}$/.test(fileId)) throw new LibraryError(400, "BAD_FILE_ID", "无效的文件 ID");
    const { lib } = await getLibrary(id);
    await withIndex(lib);
    const entry = (lib._index?.files || []).find((f) => f.id === fileId);
    if (!entry) throw new LibraryError(404, "FILE_NOT_FOUND", "文件不存在或已从资料库移除");
    const av = await isAvailable(lib);
    if (!av.available) throw new LibraryError(409, "UNAVAILABLE", av.reason);
    const rootReal = await fsp.realpath(lib.dir);
    const candidate = path.resolve(rootReal, entry.rel);
    if (!candidate.startsWith(rootReal + path.sep)) throw new LibraryError(400, "BAD_PATH", "文件位置非法");
    const lst = await fsp.lstat(candidate).catch(() => null);
    if (!lst) throw new LibraryError(404, "FILE_MISSING", "旧文件已消失或被移动，请刷新资料库");
    if (lst.isSymbolicLink() || !lst.isFile()) throw new LibraryError(403, "BAD_FILE", "文件已被替换为非普通文件");
    const realFile = await fsp.realpath(candidate).catch(() => null);
    if (!realFile || !realFile.startsWith(rootReal + path.sep)) throw new LibraryError(403, "BAD_PATH", "文件真实位置超出资料库范围");
    if (lst.size > limits.maxPreviewBytes) throw new LibraryError(413, "TOO_LARGE", "文件超过预览大小上限");
    const buf = await fsp.readFile(realFile);
    const dec = detectText(buf);
    if (!dec.ok) throw new LibraryError(422, dec.reason, "文件内容不是可读的 UTF-8 文本");
    const hash = sha256(dec.text).slice(0, 24);
    const freshVersion = computeFileVersion(hash, dec.text);
    const expected = typeof opts.expectedVersion === "string" && /^[a-f0-9]{20}$/.test(opts.expectedVersion) ? opts.expectedVersion : null;
    const versionChanged = !!(expected && expected !== freshVersion);
    const indexChanged = hash !== entry.hash;
    const changed = indexChanged || versionChanged;
    let note = null;
    if (versionChanged) note = "原文已发生变化，以下是当前文件内容，与当时提供给模型的片段不同";
    else if (indexChanged) note = "文件自上次刷新后已变更，建议刷新资料库";
    return {
      library: publicLib(lib),
      file: {
        fileId: entry.id, name: entry.name, title: entry.title, rel: entry.rel,
        size: buf.length, updatedAt: new Date(lst.mtimeMs).toISOString(), changed, version: freshVersion,
      },
      content: dec.text,
      note,
    };
  }

  const STOP_PHRASES = [
    "上次","这次","以前","写过","帮我","请问","一下","怎么","什么","哪里","哪个","为什么","如何","可以","能不能","是否",
    "以及","还有","然后","关于","觉得","一个","两个","新的","我想","想要","告诉我","看看","整理","总结",
    "根据","参考","资料","笔记","内容","里面","时候","怎样","多少","我们","你们","他们","这个","那个",
    "这些","那些","一些","我的","你的","他的","它的","还是","或者","但是","因为","所以","如果","就是",
    "只是","已经","并且","而且","接着","请","把","帮","给","写","做","用","的","了","吗","呢","吧","啊",
    "和","与","及","在","是","有","就","也","都","很","我","你","他","她","它","中","里",
    "每条","不超过","说明","推荐理由","值得做成","值得做","值得","做成","适合做成","适合做","适合",
    "三个","几个","多个","列出","列举"
  ].filter((w) => w.length >= 2).sort((x, y) => y.length - x.length);
  const STOP_SINGLE = new Set(["的","了","吗","呢","吧","啊","和","与","及","在","是","有","就","也","都","很","我","你","他","她","它","把","被","给","请","帮","写","做","用","中","里","个","这","那","哪"]);
  const STOP_SET = new Set(STOP_PHRASES);

  function buildQueryTerms(qRaw) {
    const lower = String(qRaw || "").trim().toLowerCase();
    const map = new Map();
    const add = (term, weight) => {
      if (!term || term.length < 2) return;
      if (STOP_SET.has(term)) return;
      const prev = map.get(term) || 0;
      if (weight > prev) map.set(term, weight);
    };
    const runs = lower.split(/[^\p{L}\p{N}_-]+/u).filter(Boolean);
    for (const run of runs) {
      if (/^[a-z0-9_-]+$/.test(run)) { add(run, 6); continue; }
      let rem = run;
      for (const sp of STOP_PHRASES) if (rem.includes(sp)) rem = rem.split(sp).join(" ");
      for (let piece of rem.split(/\s+/)) {
        if (!piece) continue;
        // 数量约束（如「60字」「3条」）是请求格式而非内容关键词，不参与检索
        if (/^\d+[字条个项]$/.test(piece)) continue;
        if (piece.length >= 2 && piece.length <= 12 && !STOP_SET.has(piece)) add(piece, 6);
        const chars = [...piece];
        for (let n = 2; n <= 3; n++) {
          for (let i = 0; i + n <= chars.length; i++) {
            const g = chars.slice(i, i + n).join("");
            if (STOP_SET.has(g)) continue;
            if (n === 2 && [...g].every((ch) => STOP_SINGLE.has(ch))) continue;
            add(g, n === 3 ? 3 : 2);
          }
        }
      }
    }
    return [...map.entries()].map(([term, weight]) => ({ term, weight }))
      .sort((x, y) => y.weight - x.weight || y.term.length - x.term.length)
      .slice(0, 60);
  }

  function countOccurrences(hay, needle, cap = 20) {
    let n = 0, i = 0;
    while (n < cap) {
      const j = hay.indexOf(needle, i);
      if (j < 0) break;
      n++; i = j + needle.length;
    }
    return n;
  }
  function scoreLower(lower, terms, capPerTerm = 3) {
    let score = 0;
    const hits = [];
    for (const t of terms) {
      const p = lower.indexOf(t.term);
      if (p < 0) continue;
      hits.push(t.term);
      const c = Math.min(countOccurrences(lower, t.term, capPerTerm + 2), capPerTerm);
      score += t.weight * c;
    }
    return { score, hits };
  }
  function firstHitPos(lower, hits) {
    let pos = -1;
    for (const h of hits) {
      const p = lower.indexOf(h);
      if (p >= 0 && (pos < 0 || p < pos)) pos = p;
    }
    return pos;
  }
  function makeSnippet(text, terms) {
    const lower = text.toLowerCase();
    let pos = -1;
    for (const t of terms) {
      const p = lower.indexOf(t.term);
      if (p >= 0 && (pos < 0 || p < pos)) pos = p;
    }
    const radius = 70;
    if (pos < 0) {
      const s = text.replace(/\s+/g, " ").trim().slice(0, radius * 2);
      return { snippet: s, line: 1 };
    }
    const start = Math.max(0, pos - radius);
    const end = Math.min(text.length, pos + radius + 20);
    const raw = text.slice(start, end).replace(/\s+/g, " ").trim();
    const line = text.slice(0, pos).split("\n").length;
    return { snippet: (start > 0 ? "…" : "") + raw + (end < text.length ? "…" : ""), line };
  }

  function extractParagraphs(text) {
    const paras = [];
    const re = /\r?\n[ \t]*\r?\n+/g;
    let start = 0;
    let scannedTo = 0;
    let line = 1;
    // 行号随扫描游标线性推进（不再每段从头 slice(0,a).split("\n")，整体 O(N)）
    const advanceLine = (to) => {
      for (let i = scannedTo; i < to; i++) if (text[i] === "\n") line++;
      scannedTo = to;
    };
    const push = (s, e) => {
      let a = s, b = e;
      while (a < b && /\s/.test(text[a])) a++;
      while (b > a && /\s/.test(text[b - 1])) b--;
      if (b <= a) { advanceLine(Math.min(a, text.length)); return; }
      advanceLine(a);
      const body = text.slice(a, b);
      const bodyLines = body.split("\n").length;
      paras.push({
        index: paras.length, start: a, end: b, text: body,
        line, endLine: line + bodyLines - 1,
      });
    };
    let m;
    while ((m = re.exec(text))) { push(start, m.index); start = m.index + m[0].length; }
    push(start, text.length);
    return paras;
  }

  // ---- 检索质量增强：YAML/链接列表降权、词项 IDF、长句单公共词过滤、开放选题多样化 ----
  const STOP_HEADING_RE = /^#{1,6}(\s|$)/;
  function yamlSpanOf(text) {
    const s = String(text || "");
    const m = /^(---|\+\+\+)[ \t]*\r?\n/.exec(s);
    if (!m) return null;
    const openLen = m[0].length;
    const rest = s.slice(openLen);
    const close = /^(?:---|\+\+\+)[ \t]*\r?$/m.exec(rest);
    if (!close) return null;
    return { start: 0, end: openLen + close.index + close[0].length };
  }
  function lineAtOffset(text, offset) {
    let line = 1;
    const end = Math.max(0, Math.min(text.length, offset));
    for (let i = 0; i < end; i++) if (text[i] === "\n") line++;
    return line;
  }
  function classifyParagraph(para, yaml) {
    const body = para.text;
    let yamlOverlap = 0;
    if (yaml) {
      const s = Math.max(para.start, yaml.start);
      const e = Math.min(para.end, yaml.end);
      if (e > s) yamlOverlap = e - s;
    }
    const lines = body.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    let linkLines = 0;
    let headingLines = 0;
    let proseLines = 0;
    for (const line of lines) {
      if (STOP_HEADING_RE.test(line) || /^([-*_])\1{2,}$/.test(line)) { headingLines++; continue; }
      const linkOnly = /^(?:[-*+]|\d+\.)?\s*\[[^\]]+\]\([^)]+\)\s*$/.test(line)
        || /^(?:[-*+]|\d+\.)?\s*\[\[[^\]]+\]\]\s*$/.test(line)
        || /^(?:[-*+]|\d+\.)?\s*https?:\/\/\S+\s*$/.test(line);
      if (linkOnly) { linkLines++; continue; }
      proseLines++;
    }
    const linkChars = (body.match(/\[[^\]]*\]\([^)]*\)/g) || []).reduce((a, s) => a + s.length, 0)
      + (body.match(/https?:\/\/\S+/g) || []).reduce((a, s) => a + s.length, 0);
    const linkDensity = linkChars / Math.max(1, body.length);
    const linkList = lines.length > 0 && (linkLines / lines.length >= 0.6 || linkDensity >= 0.45);
    const yamlDominated = yamlOverlap > 0 && yamlOverlap / Math.max(1, body.length) >= 0.5;
    const nonYamlLen = body.length - yamlOverlap;
    const headingOnly = lines.length > 0 && proseLines === 0 && !linkList;
    const yamlOnly = yamlDominated && (nonYamlLen < 20 || headingOnly);
    const meta = yamlOnly || headingOnly || linkList;
    let penalty = 1;
    if (yamlDominated) penalty = Math.min(penalty, 0.12);
    else if (yamlOverlap > 0) penalty = Math.min(penalty, 0.6);
    if (linkList) penalty = Math.min(penalty, 0.22);
    if (headingOnly) penalty = Math.min(penalty, 0.15);
    return { yaml: yamlOverlap > 0, linkList, headingOnly, meta, penalty, lineCount: lines.length, headingLines };
  }
  function computeWeightedTerms(allFiles, rawTerms) {
    const N = allFiles.length || 1;
    const hay = allFiles.map((f) => ((f.name || "") + "\n" + (f.title || "") + "\n" + (f.text || "")).toLowerCase());
    return rawTerms.map((t) => {
      let df = 0;
      for (const s of hay) if (s.includes(t.term)) df++;
      const idf = Math.max(0.2, Math.log(1 + N / (df + 0.5)) / Math.log(1 + N));
      return { term: t.term, baseWeight: t.weight, weight: t.weight * idf, idf, df };
    });
  }
  function scoreLowerDetailed(lower, wterms, capPerTerm = 3) {
    let score = 0;
    const hits = [];
    const hitTerms = [];
    let hasStrong = false;
    for (const t of wterms) {
      const p = lower.indexOf(t.term);
      if (p < 0) continue;
      hits.push(t.term);
      hitTerms.push(t.term);
      if ((t.baseWeight || t.weight) >= 6) hasStrong = true;
      const c = Math.min(countOccurrences(lower, t.term, capPerTerm + 2), capPerTerm);
      score += t.weight * c;
    }
    return { score, hits, hitTerms, distinct: hitTerms.length, hasStrong };
  }
  function matchedCoverage(lower, hitTerms) {
    const mark = new Uint8Array(lower.length);
    let cov = 0;
    for (const term of hitTerms) {
      let i = 0, guard = 0;
      while (guard < 30) {
        const p = lower.indexOf(term, i);
        if (p < 0) break;
        for (let k = p; k < p + term.length && k < lower.length; k++) {
          if (!mark[k]) { mark[k] = 1; cov++; }
        }
        i = p + term.length;
        guard++;
      }
    }
    return cov;
  }
  function judgeParagraph(para, kind, wterms, minScore) {
    const lower = para.text.toLowerCase();
    const ph = scoreLowerDetailed(lower, wterms, 3);
    const score = ph.score * kind.penalty;
    let substantive = false;
    if (!kind.meta && score > 0) {
      const cov = matchedCoverage(lower, ph.hitTerms);
      const termsOk = ph.distinct >= 2 || ph.hasStrong;
      let guardOk = true;
      // 长句不能只凭一个公共词（尤其是 2 字常见词）被召回
      if (para.text.length > 180) {
        const needCov = para.text.length > 300 ? 6 : 4;
        if (ph.distinct === 1) {
          const only = ph.hitTerms[0] || "";
          guardOk = only.length >= 4 && cov >= needCov;
        } else {
          guardOk = cov >= needCov;
        }
      }
      substantive = score >= minScore && termsOk && guardOk;
    }
    return { para, kind, score, hits: ph.hits, hitTerms: ph.hitTerms, substantive };
  }
  const PERSONAL_RE = /(我觉得|我认为|我发现|我的想法|我的观点|我的经验|我的判断|我试|我实践|我复盘|我踩|我观察|亲自|亲身体验|亲身经历|实践|复盘|踩坑|心得|体会|感悟|观点|思考|反思|经验|教训|有一次|这些年|最近我)/;
  function personalFactor(text) {
    const s = String(text || "");
    if (PERSONAL_RE.test(s)) return 1.45;
    if (/我/.test(s)) return 1.15;
    return 1;
  }
  function profileFile(f) {
    const label = f.name + " " + (f.title || "");
    const navName = /(目录|索引|导航|汇总|地图|moc|map of content|readme|首页|仪表盘|dashboard|归档|总览|index)/i.test(label);
    const tplName = /(模板|template|样板|范式|清单|checklist|框架)/i.test(label);
    const text = f.text || "";
    const lines = text.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
    let linkish = 0;
    for (const line of lines) {
      if (STOP_HEADING_RE.test(line)) continue;
      if (/\[[^\]]+\]\([^)]+\)/.test(line) || /\[\[[^\]]+\]\]/.test(line) || /^https?:\/\//.test(line)) linkish++;
    }
    const linkLineRatio = lines.length ? linkish / lines.length : 0;
    const navLike = navName || linkLineRatio >= 0.4;
    let penalty = 1;
    if (navLike) penalty *= 0.35;
    if (tplName) penalty *= 0.55;
    if (PERSONAL_RE.test(text) || /我/.test(text)) penalty *= 1.12;
    return { navLike, templateLike: tplName, penalty };
  }
  function detectOpenEndedRequest(qRaw) {
    const s = String(qRaw || "").toLowerCase();
    const topicCues = /(选题|主题|话题|灵感|点子|主意|方向|创意|想法|建议|推荐|值得做|适合做|值得写|值得拍|适合拍|idea|ideas|topic|topics|brainstorm)/.test(s);
    const listCues = /(几个|几个|三个|3个|两三个|多条|多个|一些|一批|若干|哪些|列出|列举|清单|每条|top\s*\d)/.test(s);
    const askVerb = /(找|列|给|推荐|想|起|提供|举|整理|总结|说说|写)/.test(s);
    const reasonCue = /(理由|原因|为什么|说明|解释|推荐理由)/.test(s);
    if (topicCues && (listCues || reasonCue)) return true;
    if (listCues && askVerb && /(想法|主意|点子|选题|话题|方向|创意|值得|适合)/.test(s)) return true;
    return false;
  }
  function normalizeForCompare(s) {
    return String(s || "").toLowerCase()
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/https?:\/\/\S+/g, "")
      .replace(/[^\p{L}\p{N}]+/gu, "");
  }
  const shingleCache = new Map();
  function shingleSet(norm) {
    if (shingleCache.has(norm)) return shingleCache.get(norm);
    const set = new Set();
    for (let i = 0; i + 3 <= norm.length; i++) set.add(norm.slice(i, i + 3));
    if (shingleCache.size > 400) shingleCache.clear();
    shingleCache.set(norm, set);
    return set;
  }
  function nearDuplicateText(aRaw, bRaw) {
    const a = normalizeForCompare(aRaw);
    const b = normalizeForCompare(bRaw);
    if (!a || !b) return false;
    if (a === b) return true;
    const [shortS, longS] = a.length <= b.length ? [a, b] : [b, a];
    if (shortS.length >= 40 && longS.includes(shortS)) return true;
    if (shortS.length < 30) return false;
    const sa = shingleSet(a), sb = shingleSet(b);
    let inter = 0;
    for (const g of sa) if (sb.has(g)) inter++;
    const union = sa.size + sb.size - inter;
    return union > 0 && inter / union >= 0.72;
  }
  function windowFragment(para, terms, maxLen = 650) {
    const body = para.text;
    if (body.length <= maxLen) return para;
    const lower = body.toLowerCase();
    let pos = -1;
    for (const t of terms) {
      const p = lower.indexOf(t.term);
      if (p >= 0 && (pos < 0 || p < pos)) pos = p;
    }
    let ws = pos < 0 ? 0 : Math.max(0, pos - 180);
    let we = Math.min(body.length, ws + maxLen);
    if (we - ws < maxLen) ws = Math.max(0, we - maxLen);
    // 尽量在换行处断开
    if (ws > 0) { const nl = body.indexOf("\n", ws); if (nl >= 0 && nl < (pos < 0 ? body.length : pos)) ws = nl + 1; }
    if (we < body.length) { const nl = body.lastIndexOf("\n", we); if (nl > ws + 80) we = nl; }
    const slice = body.slice(ws, we).trim();
    const lead = body.slice(ws, we).length - body.slice(ws, we).trimStart().length;
    const newStart = para.start + ws + lead;
    const startLine = para.line + body.slice(0, ws + lead).split("\n").length - 1;
    return { index: para.index, start: newStart, end: newStart + slice.length, text: slice, line: startLine, endLine: startLine + slice.split("\n").length - 1 };
  }

  async function searchLibrary(id, qRaw) {
    const q = String(qRaw || "").trim();
    if (!q) throw new LibraryError(400, "EMPTY_QUERY", "请输入要查找的关键词");
    if (q.length > 200) throw new LibraryError(400, "QUERY_TOO_LONG", "关键词过长");
    const { lib } = await getLibrary(id);
    if (lib.available === false) {
      const av = await isAvailable(lib);
      if (!av.available) {
        return { library: publicLib({ ...lib, available: false, unavailableReason: av.reason }), query: q, total: 0, results: [], unavailable: true, error: av.reason };
      }
    }
    await withIndex(lib);
    if (!lib._index) await applyScanToLibrary(lib);
    const terms = buildQueryTerms(q);
    const whole = q.toLowerCase();
    const results = [];
    if (!terms.length) {
      // 仅停用词或过短：退化为整串包含
      terms.push({ term: whole, weight: 1 });
    }
    for (const f of lib._index?.files || []) {
      const nameL = f.name.toLowerCase();
      const titleL = f.title.toLowerCase();
      const bodyL = (f.text || "").toLowerCase();
      let score = 0;
      const matchedIn = [];
      const nameHit = scoreLower(nameL, terms, 1);
      const titleHit = scoreLower(titleL, terms, 1);
      const bodyHit = scoreLower(bodyL, terms, 3);
      if (nameHit.score > 0) { score += nameHit.score * 4; matchedIn.push("filename"); }
      if (titleHit.score > 0) { score += titleHit.score * 3; matchedIn.push("title"); }
      if (bodyHit.score > 0) { score += bodyHit.score; matchedIn.push("body"); }
      if (!matchedIn.length) continue;
      const sn = makeSnippet(f.text || "", terms);
      results.push({
        fileId: f.id, name: f.name, title: f.title, rel: f.rel, updatedAt: f.updatedAt,
        matchedIn, snippet: sn.snippet, line: sn.line, score,
      });
    }
    results.sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel, "zh-CN"));
    const trimmed = results.slice(0, limits.maxSearchResults).map(({ score, ...rest }) => rest);
    return { library: publicLib(lib), query: q, total: results.length, results: trimmed };
  }

  async function retrieveLibrary(id, qRaw, opts = {}) {
    const q = String(qRaw || "").trim();
    if (!q) throw new LibraryError(400, "EMPTY_QUERY", "请输入问题");
    if (q.length > 2000) throw new LibraryError(400, "QUERY_TOO_LONG", "问题过长");
    const { lib } = await getLibrary(id);
    const av = await isAvailable(lib);
    if (!av.available) throw new LibraryError(409, "UNAVAILABLE", av.reason);
    await withIndex(lib);
    if (!lib._index) await applyScanToLibrary(lib);
    const terms = buildQueryTerms(q);
    const whole = q.toLowerCase();
    const manualIds = Array.isArray(opts.manualFileIds) ? [...new Set(opts.manualFileIds.filter((x) => typeof x === "string" && /^[a-f0-9]{16}$/.test(x)))] : [];
    const maxFragments = Math.max(1, Math.min(6, Number(opts.maxFragments) || 3));
    const maxChars = Math.max(200, Math.min(8000, Number(opts.maxChars) || 1200));
    const files = lib._index?.files || [];
    let candidates = [];
    let targetFiles = files;
    let scopeInfo = null;
    let scopeOpt = opts.scope == null ? null : opts.scope;
    if (scopeOpt != null) {
      if (typeof scopeOpt !== "object" || Array.isArray(scopeOpt)) throw new LibraryError(400, "BAD_SCOPE", "资料范围格式错误");
      if (scopeOpt.kind !== "library" && scopeOpt.kind !== "folder") throw new LibraryError(400, "BAD_SCOPE", "无效的资料范围");
      if (scopeOpt.kind === "folder" && (typeof scopeOpt.folderId !== "string" || !/^dir-[a-f0-9]{12}$/.test(scopeOpt.folderId))) {
        throw new LibraryError(400, "BAD_SCOPE", "无效的笔记本选择");
      }
    }
    if (manualIds.length && scopeOpt) throw new LibraryError(400, "SCOPE_CONFLICT", "手选笔记与资料范围不能同时使用");
    if (manualIds.length) {
      targetFiles = [];
      for (const fid of manualIds) {
        const f = files.find((x) => x.id === fid);
        if (!f) throw new LibraryError(404, "FILE_NOT_FOUND", "手选文件不存在或已从资料库移除，请刷新后重试");
        targetFiles.push(f);
      }
    } else if (scopeOpt) {
      if (scopeOpt.kind === "library") {
        scopeInfo = { kind: "library", libraryId: lib.id, label: "整个资料库", fileCount: files.length };
      } else {
        const folder = folderCatalog(files).find((x) => x.id === scopeOpt.folderId);
        if (!folder) throw new LibraryError(404, "FOLDER_NOT_FOUND", "所选笔记本不存在或已变化，请重新选择");
        const scoped = files.filter((f) => f.rel.startsWith(folder.rel + "/"));
        if (!scoped.length) throw new LibraryError(409, "FOLDER_EMPTY", "所选笔记本内没有可检索的笔记");
        targetFiles = scoped;
        scopeInfo = { kind: "folder", libraryId: lib.id, folderId: folder.id, rel: folder.rel, name: folder.name, label: folder.rel, fileCount: scoped.length };
      }
    }
    const openEnded = detectOpenEndedRequest(q);
    const personal = openEnded && /我.{0,6}(写|想法|观点|实践|经历|经验|原创)/.test(q);
    // A compact reference such as AB123 is more specific than common surrounding words.
    const references = whole.match(/(?<![a-z0-9])[a-z]{2,8}[0-9]{3,}(?![a-z0-9])/g);
    const reference = references && new RegExp("(?:^|[^a-z0-9])(?:" + references.join("|") + ")(?![a-z0-9])", "i");
    // 指定笔记本范围时，词项权重也只在本范围内计算，外库/外文件夹不参与
    const wterms = computeWeightedTerms(scopeOpt && scopeOpt.kind === "folder" ? targetFiles : files, terms);
    let maxWeightedTerm = 0;
    for (const t of wterms) if (t.weight > maxWeightedTerm) maxWeightedTerm = t.weight;
    const minParaScore = wterms.length ? Math.min(3.5, Math.max(1.2, maxWeightedTerm * 0.75)) : 1.2;
    const fragmentCap = openEnded ? Math.max(160, Math.floor(maxChars / Math.max(1, maxFragments))) : 650;
    const fullArticleMax = Math.min(maxChars, 1600);
    for (const f of targetFiles) {
      const manual = manualIds.includes(f.id);
      const fullText = f.text || "";
      if (!manual && reference && !reference.test(f.name) && !reference.test(fullText)) continue;
      const original = personal && (/^(想法|实践|观点|复盘|原创)[ -]/.test(f.name) || /^---\r?\n[^]*?^type:\s*idea\s*$/m.test(fullText.slice(0,350)));
      const nameL = f.name.toLowerCase();
      const titleL = f.title.toLowerCase();
      const nameHit = scoreLower(nameL, wterms, 1);
      const titleHit = scoreLower(titleL, wterms, 1);
      const fileMatchScore = nameHit.score * 4 + titleHit.score * 3;
      const matchedBase = [];
      if (nameHit.score > 0) matchedBase.push("filename");
      if (titleHit.score > 0) matchedBase.push("title");
      // 快速预筛：文件名/标题未命中且全文不含任何查询词时，直接跳过拆段与逐段打分
      if (!manual && terms.length && fileMatchScore === 0) {
        const lowerAll = fullText.toLowerCase();
        let anyHit = false;
        for (const t of terms) { if (lowerAll.includes(t.term)) { anyHit = true; break; } }
        if (!anyHit) continue;
      }
      const paras = extractParagraphs(fullText);
      if (!paras.length) continue;
      const yaml = yamlSpanOf(fullText);
      const judged = paras.map((para) => judgeParagraph(para, classifyParagraph(para, yaml), wterms, minParaScore));
      const substantive = judged.filter((j) => j.substantive)
        .sort((a, b) => b.score - a.score || a.para.start - b.para.start);
      const hasSubstantive = substantive.length > 0;
      const trimmedLen = fullText.trim().length;
      const profile = openEnded ? profileFile(f) : { penalty: 1 };
      if (original) profile.penalty *= 10;
      const canFull = trimmedLen > 0 && trimmedLen <= (openEnded ? fragmentCap : fullArticleMax);
      const fallbackFull = canFull && !hasSubstantive && (matchedBase.length > 0 || manual);
      const version = computeFileVersion(f.hash, fullText);
      if (fallbackFull) {
        // 匹配标题/文件名的短文：整篇返回，保留 YAML 之后的正文与末尾结论，且不超出预算
        let a = 0, b = fullText.length;
        while (a < b && /\s/.test(fullText[a])) a++;
        while (b > a && /\s/.test(fullText[b - 1])) b--;
        const text = fullText.slice(a, b);
        if (!text) continue;
        const startLine = lineAtOffset(fullText, a);
        const endLine = startLine + (text.match(/\n/g) || []).length;
        let score = fileMatchScore + (manual ? 0.5 : 0);
        if (openEnded) score *= profile.penalty * personalFactor(text);
        if (score <= 0) score = 0.5;
        const matchedIn = matchedBase.length ? [...matchedBase] : ["body"];
        candidates.push({
          id: "frag-" + sha1(f.id + ":" + a + ":" + b + ":" + f.hash).slice(0, 12),
          libraryId: lib.id, fileId: f.id, rel: f.rel, name: f.name, title: f.title,
          paragraphIndex: 0, startOffset: a, endOffset: b,
          startLine, endLine, text, version,
          fileHash: f.hash, textHash: sha1(text).slice(0, 16), updatedAt: f.updatedAt, score, matchedIn, manual, fullArticle: true,
        });
        continue;
      }
      const firstSubstantivePara = () => judged.find((j) => !j.kind.meta) || judged[0];
      let selected = [];
      if (original && !manual && (matchedBase.length || hasSubstantive || judged.some(j=>!j.kind.meta && j.score>0))) {
        const intro = judged.find(j=>!j.kind.meta && j.para.text.length>35);
        if(intro) selected = [{...intro, score: Math.max(3, substantive[0]?.score || 0)}];
        else selected = substantive.length ? substantive.slice(0,1) : [firstSubstantivePara()];
      } else if (manual) {
        if (hasSubstantive) selected = substantive.slice(0, 2);
        else selected = [{ ...firstSubstantivePara(), score: 0, hits: [], fallbackRow: true }];
      } else if (hasSubstantive) {
        selected = substantive.slice(0, 2);
      } else if (matchedBase.length) {
        selected = [{ ...firstSubstantivePara(), score: 0, hits: [], fallbackRow: true }];
      }
      if (!selected.length) continue;
      const shouldExpand = trimmedLen > fragmentCap;
      const usedRanges = [];
      for (const sel of selected) {
        const para = sel.para;
        let wf = null;
        if (shouldExpand && para.text.length <= fragmentCap) {
          // 长文命中：扩入适量相邻段落作上下文（跳过 YAML/标题/链接列表等元信息段）
          let lo = para.index, hi = para.index;
          const tryAdd = (j) => {
            if (j < 0 || j >= paras.length) return false;
            if (judged[j].kind.yaml || judged[j].kind.linkList) return false;
            const nlo = Math.min(lo, j), nhi = Math.max(hi, j);
            if (paras[nhi].end - paras[nlo].start <= fragmentCap) { lo = nlo; hi = nhi; return true; }
            return false;
          };
          // 依次向后/向前扩入相邻正文段（可跨过中间的小标题），每侧最多 2 个正文段
          let added = 0;
          for (let step = 1; step <= 3 && added < 2; step++) {
            const j = para.index + step;
            if (j >= paras.length) break;
            if (!tryAdd(j)) break;
            if (!judged[j].kind.headingOnly) added++;
          }
          added = 0;
          for (let step = 1; step <= 3 && added < 2; step++) {
            const j = para.index - step;
            if (j < 0) break;
            if (!tryAdd(j)) break;
            if (!judged[j].kind.headingOnly) added++;
          }
          if (lo === para.index && hi === para.index) {
            wf = windowFragment(para, terms, fragmentCap);
          } else {
            const start = paras[lo].start, end = paras[hi].end;
            const stext = fullText.slice(start, end);
            if (stext.length <= fragmentCap) {
              wf = { index: paras[lo].index, start, end, text: stext, line: paras[lo].line, endLine: paras[hi].endLine };
            } else {
              wf = windowFragment(para, terms, fragmentCap);
            }
          }
        } else {
          wf = windowFragment(para, terms, fragmentCap);
        }
        if (!wf || !wf.text.trim()) continue;
        // 同一文件内重叠片段去重：保留得分更高（先生成）的，去掉重复上下文
        const overlap = usedRanges.some((r) => {
          const s = Math.max(wf.start, r.start), e = Math.min(wf.end, r.end);
          if (e <= s) return false;
          return (e - s) > Math.min(wf.end - wf.start, r.end - r.start) * 0.5;
        });
        if (overlap) continue;
        usedRanges.push({ start: wf.start, end: wf.end });
        const text = wf.text;
        const matchedIn = [...matchedBase];
        if (sel.hits && sel.hits.length) matchedIn.push("body");
        if (!matchedIn.length) matchedIn.push("body");
        let score = fileMatchScore + (sel.score || 0) + (manual ? 0.5 : 0);
        if (openEnded) score *= profile.penalty * personalFactor(sel.para.text || text);
        candidates.push({
          id: "frag-" + sha1(f.id + ":" + wf.start + ":" + wf.end + ":" + f.hash).slice(0, 12),
          libraryId: lib.id, fileId: f.id, rel: f.rel, name: f.name, title: f.title,
          paragraphIndex: wf.index, startOffset: wf.start, endOffset: wf.end,
          startLine: wf.line, endLine: wf.endLine, text, version,
          fileHash: f.hash, textHash: sha1(text).slice(0, 16), updatedAt: f.updatedAt, score, matchedIn, manual, fullArticle: false,
        });
      }
    }
    // 去重与预算选择：保留最高分，去掉相同/近似重复片段；开放选题请求先优先分散到不同文件
    candidates.sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel, "zh-CN"));
    const perFile = new Map();
    const picked = [];
    let totalChars = 0;
    const addCandidate = (c) => {
      if (picked.length >= maxFragments) return false;
      if (picked.some((p) => (!c.manual || p.fileId===c.fileId) && nearDuplicateText(p.text, c.text))) return false;
      const cnt = perFile.get(c.fileId) || 0;
      if (cnt >= 2) return false;
      let text = c.text;
      if (totalChars + text.length > maxChars) {
        if (c.fullArticle) return false; // 整篇短文不截断，避免丢掉末尾结论
        const remain = maxChars - totalChars;
        if (remain < 120) return false;
        text = text.slice(0, remain).trim();
        if (!text) return false;
      }
      const endOffset = c.startOffset + text.length;
      const endLine = c.startLine + (text.match(/\n/g) || []).length;
      // 截断后同步 endOffset/endLine/textHash：text 是原片段的前缀切片，仍可通过发送前原文一致性校验
      picked.push({ ...c, text, endOffset, endLine, textHash: sha1(text).slice(0, 16), truncated: text.length < c.text.length });
      perFile.set(c.fileId, cnt + 1);
      totalChars += text.length;
      return true;
    };
    if (openEnded || manualIds.length>1) {
      const bestByFile = new Map();
      for (const c of candidates) if (!bestByFile.has(c.fileId)) bestByFile.set(c.fileId, c);
      const visited = new Set();
      for (const c of bestByFile.values()) {
        if (picked.length >= maxFragments) break;
        if (visited.has(c.fileId)) continue;
        visited.add(c.fileId);
        addCandidate(c);
      }
      if (picked.length < maxFragments) {
        for (const c of candidates) {
          if (picked.length >= maxFragments) break;
          if (picked.some((p) => p.id === c.id)) continue;
          addCandidate(c);
        }
      }
    } else {
      for (const c of candidates) {
        if (picked.length >= maxFragments) break;
        addCandidate(c);
      }
    }
    return {
      library: publicLib(lib), query: q, terms: terms.map((t) => t.term),
      fragments: picked, totalFiles: files.length, scopedFiles: targetFiles.length, scope: scopeInfo, totalChars,
    };
  }

  async function previewLibrary(id) {
    const { lib } = await getLibrary(id);
    return publicLib(lib);
  }

  function checkFlowDocRel(rel) {
    if (typeof rel !== "string" || !rel || rel.length > 120) throw new LibraryError(400, "BAD_FILE_NAME", "文档文件名非法");
    if (rel.includes("/") || rel.includes("\\") || rel.includes("\0") || rel.startsWith(".") || /[\r\n]/.test(rel)) {
      throw new LibraryError(400, "BAD_FILE_NAME", "文档文件名非法");
    }
    if (path.basename(rel) !== rel || !rel.toLowerCase().endsWith(".md")) {
      throw new LibraryError(400, "BAD_FILE_NAME", "只允许写入资料库根目录下的 Markdown 文档");
    }
    return rel;
  }

  /**
   * 读取资料库根目录下一个固定文档（项目流程文档）的现状，供生成前合并与预览提示。
   * 只接受库根目录下的纯文件名；目标被软链接或非普通文件占用时拒绝。
   */
  async function flowDocTarget(id, relRaw) {
    const rel = checkFlowDocRel(relRaw);
    const { lib } = await getLibrary(id);
    const av = await isAvailable(lib);
    if (!av.available) throw new LibraryError(409, "UNAVAILABLE", av.reason);
    const rootReal = await fsp.realpath(lib.dir);
    const candidate = path.join(rootReal, rel);
    if (path.dirname(path.resolve(candidate)) !== path.resolve(rootReal)) throw new LibraryError(400, "BAD_PATH", "文档位置非法");
    const lst = await fsp.lstat(candidate).catch(() => null);
    let exists = false, existing = "", tooLarge = false;
    if (lst) {
      if (lst.isSymbolicLink() || !lst.isFile()) throw new LibraryError(409, "BAD_FILE", "目标位置已被软链接或非普通文件占用，无法写入项目流程文档");
      exists = true;
      if (lst.size > limits.maxFileBytes) tooLarge = true;
      else {
        const buf = await fsp.readFile(candidate);
        const dec = detectText(buf);
        if (!dec.ok) throw new LibraryError(422, dec.reason, "已有文档不是可读的 UTF-8 文本，无法更新");
        existing = dec.text;
      }
    }
    return { library: publicLib(lib), rel, exists, existing, tooLarge };
  }

  /**
   * 经用户预览确认后，把项目流程文档写入资料库根目录（原子写入），并增量刷新索引。
   * rel 必须由服务端 flowDocFileName 生成，前端不传路径。
   */
  async function writeFlowDoc(id, relRaw, content) {
    const rel = checkFlowDocRel(relRaw);
    if (typeof content !== "string" || !content.trim()) throw new LibraryError(400, "EMPTY_DOC", "文档内容不能为空");
    if (content.includes("\0")) throw new LibraryError(400, "BAD_CONTENT", "文档内容包含非法字符");
    const buf = Buffer.from(content, "utf8");
    if (buf.length > limits.maxFileBytes) throw new LibraryError(413, "TOO_LARGE", "文档超过单篇大小上限");
    const { lib } = await getLibrary(id);
    const av = await isAvailable(lib);
    if (!av.available) throw new LibraryError(409, "UNAVAILABLE", av.reason);
    const rootReal = await fsp.realpath(lib.dir);
    const candidate = path.join(rootReal, rel);
    if (path.dirname(path.resolve(candidate)) !== path.resolve(rootReal)) throw new LibraryError(400, "BAD_PATH", "文档位置非法");
    const lst = await fsp.lstat(candidate).catch(() => null);
    if (lst && (lst.isSymbolicLink() || !lst.isFile())) throw new LibraryError(409, "BAD_FILE", "目标位置已被软链接或非普通文件占用，无法写入项目流程文档");
    const existed = !!lst;
    const tmp = path.join(rootReal, "." + rel + "." + process.pid + "." + crypto.randomBytes(4).toString("hex") + ".tmp");
    try {
      await fsp.writeFile(tmp, buf, { mode: 0o644 });
      await fsp.rename(tmp, candidate);
    } catch (e) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw new LibraryError(500, "WRITE_FAILED", "写入资料库文档失败：" + (e?.message || e));
    }
    const scan = await applyScanToLibrary(lib);
    await commitScannedLibrary(lib);
    const entry = (lib._index?.files || []).find((f) => f.rel === rel) || null;
    return {
      ok: true,
      library: publicLib(lib),
      file: {
        rel, name: rel, created: !existed, size: buf.length,
        updatedAt: new Date().toISOString(),
        fileId: entry ? entry.id : null,
      },
    };
  }

  return {
    dataDir, limits,
    connectFromPicker, listLibraries, refreshLibrary, syncLibrary, removeLibrary,
    listFiles, listFolders, folderCatalog, readLibraryFile, searchLibrary, retrieveLibrary, previewLibrary,
    scanDirectory, flowDocTarget, writeFlowDoc,
  };
}
