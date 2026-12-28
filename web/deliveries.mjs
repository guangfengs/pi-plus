/**
 * Pi Plus 第一阶段：任务成果的存储、检查与撤销（零依赖）。
 *
 * 目录布局（仅在 root 下读写）：
 *   <root>/projects/<projectId>/<taskId>/record.json  任务元数据（原子替换）
 *   <root>/projects/<projectId>/<taskId>/v<N>.md      不可覆盖的独立 Markdown 成果版本
 *
 * 安全约束：
 * - 所有写操作只发生在 root 内；projectId / taskId 严格校验，拒绝路径穿越；
 * - 目录与文件拒绝符号链接；版本文件用临时文件 + 硬链接原子发布，永不覆盖；
 * - 读取成果正文时校验字节数与 SHA-256，内容被改动则拒绝返回；
 * - 同一 root 的操作通过进程内队列串行执行；版本号只增不减，历史不删除。
 */
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const MAX_BYTES = 1024 * 1024;
const NOFOLLOW = fsSync.constants.O_NOFOLLOW || 0;
const STATUSES = new Set(["running", "review", "done", "failed", "stopped", "withdrawn"]);
const locks = new Map();
let lastTimestamp = 0;

function err(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function nowIso() {
  const t = Date.now();
  lastTimestamp = t > lastTimestamp ? t : lastTimestamp + 1;
  return new Date(lastTimestamp).toISOString();
}

function isValidSegment(v, max = 128) {
  return (
    typeof v === "string" &&
    v.length > 0 &&
    v.length <= max &&
    v !== "." &&
    v !== ".." &&
    /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(v)
  );
}

function requireProjectId(projectId) {
  if (!isValidSegment(projectId)) throw err("INVALID_PROJECT", "无效的 projectId");
  return projectId;
}

function requireTaskId(id) {
  if (!isValidSegment(id, 64)) throw err("INVALID_TASK", "无效的任务 id");
  return id;
}

function cleanText(value, max) {
  let s;
  if (value == null) s = "";
  else if (typeof value === "string") s = value;
  else if (Array.isArray(value)) s = value.map((x) => String(x ?? "")).join("\n");
  else if (typeof value === "object") s = JSON.stringify(value);
  else s = String(value);
  s = s.trim();
  return s.length > max ? s.slice(0, max) : s;
}

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function serialize(key, task) {
  const prev = locks.get(key) || Promise.resolve();
  const run = prev.then(task, task);
  const settled = run.then(() => {}, () => {});
  locks.set(key, settled);
  settled.then(() => {
    if (locks.get(key) === settled) locks.delete(key);
  });
  return run;
}

async function lstatIfExists(p) {
  try {
    return await fs.lstat(p);
  } catch (e) {
    if (e && e.code === "ENOENT") return null;
    throw e;
  }
}

/** 读取普通文件（不跟随符号链接）。不存在返回 null。 */
async function readRegularNoFollow(p) {
  let fh;
  try {
    fh = await fs.open(p, fsSync.constants.O_RDONLY | NOFOLLOW);
  } catch (e) {
    if (e && e.code === "ENOENT") return null;
    if (e && (e.code === "ELOOP" || e.code === "EMLINK")) throw err("UNSAFE_PATH", "拒绝跟随符号链接");
    throw e;
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw err("UNSAFE_PATH", "目标不是普通文件");
    return await fh.readFile();
  } finally {
    await fh.close().catch(() => {});
  }
}

function publicVersions(versions) {
  return versions.map((v) => ({ version: v.version, previous: v.previous, bytes: v.bytes, createdAt: v.createdAt }));
}

function publicTask(rec, text) {
  return {
    id: rec.id,
    projectId: rec.projectId,
    title: rec.title,
    goal: rec.goal,
    ...(rec.instruction?{instruction:rec.instruction}:{}),
    criteria: rec.criteria,
    source: rec.source,
    model: rec.model,
    status: rec.status,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
    version: rec.version,
    versions: publicVersions(rec.versions),
    error: rec.error,
    text,
  };
}

function publicTaskWithoutText(rec) {
  const { text: _omit, ...rest } = publicTask(rec, "");
  return rest;
}

function validateRecord(rec, projectId, id) {
  if (!rec || typeof rec !== "object" || Array.isArray(rec)) throw err("CORRUPT", "任务记录损坏");
  if (rec.id !== id || rec.projectId !== projectId) throw err("CROSS_PROJECT", "任务不属于该项目");
  if (!STATUSES.has(rec.status)) throw err("CORRUPT", "任务状态无效");
  if (!Array.isArray(rec.versions)) throw err("CORRUPT", "任务版本记录损坏");
  if (!Number.isInteger(rec.version) || rec.version < 0) throw err("CORRUPT", "任务版本号无效");
  for (const v of rec.versions) {
    if (
      !v ||
      !Number.isInteger(v.version) ||
      v.version <= 0 ||
      !Number.isInteger(v.bytes) ||
      v.bytes < 0 ||
      typeof v.createdAt !== "string" ||
      typeof v.sha256 !== "string"
    ) {
      throw err("CORRUPT", "任务版本项损坏");
    }
  }
  if (rec.version > 0 && !rec.versions.some((v) => v.version === rec.version)) {
    throw err("CORRUPT", "当前版本不存在");
  }
  return rec;
}

export function createDeliveries(root) {
  if (typeof root !== "string" || !root.trim() || !path.isAbsolute(root)) {
    throw err("INVALID_ROOT", "root 必须是绝对路径");
  }
  const rootAbs = path.resolve(root);
  const lockKey = rootAbs;
  let realRoot = null;

  async function ensureRoot() {
    await fs.mkdir(rootAbs, { recursive: true, mode: 0o700 });
    if ((await fs.lstat(rootAbs)).isSymbolicLink()) throw err("UNSAFE_PATH","拒绝使用符号链接作为成果目录");
    const real = await fs.realpath(rootAbs);
    const st = await fs.stat(real);
    if (!st.isDirectory()) throw err("INVALID_ROOT", "root 不是目录");
    if (realRoot && realRoot !== real) throw err("UNSAFE_PATH", "root 路径发生变化");
    realRoot = real;
    return realRoot;
  }

  function assertInside(base, p) {
    const rel = path.relative(base, p);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      if (rel === "") return;
      throw err("UNSAFE_PATH", "路径越界");
    }
    return p;
  }

  /** 在已确认安全的父目录下取得/创建子目录，拒绝符号链接与非目录。 */
  async function safeDir(parent, name, create) {
    const p = path.join(parent, name);
    assertInside(realRoot, p);
    let st = await lstatIfExists(p);
    if (!st) {
      if (!create) return null;
      await fs.mkdir(p, { mode: 0o700 });
      st = await fs.lstat(p);
    }
    if (st.isSymbolicLink()) throw err("UNSAFE_PATH", "拒绝使用符号链接目录");
    if (!st.isDirectory()) throw err("UNSAFE_PATH", "目标不是目录");
    const rp = await fs.realpath(p);
    if (rp !== p) throw err("UNSAFE_PATH", "目录路径异常");
    return p;
  }

  async function projectsDir(create) {
    const rootReal = await ensureRoot();
    return safeDir(rootReal, "projects", create);
  }

  async function projectDirFor(projectId, create) {
    const base = await projectsDir(create);
    if (!base) return null;
    return safeDir(base, projectId, create);
  }

  async function taskDirFor(projectId, id, create) {
    const pdir = await projectDirFor(projectId, create);
    if (!pdir) return null;
    return safeDir(pdir, id, create);
  }

  async function loadRecord(taskDir, projectId, id) {
    const recordPath = path.join(taskDir, "record.json");
    const raw = await readRegularNoFollow(recordPath);
    if (raw == null) throw err("NOT_FOUND", "任务不存在");
    let rec;
    try {
      rec = JSON.parse(raw.toString("utf8"));
    } catch {
      throw err("CORRUPT", "任务记录 JSON 损坏");
    }
    return validateRecord(rec, projectId, id);
  }

  async function writeRecord(taskDir, rec) {
    const recordPath = path.join(taskDir, "record.json");
    const json = JSON.stringify(rec, null, 2) + "\n";
    const tmp = path.join(taskDir, `.record-${process.pid}-${crypto.randomBytes(6).toString("hex")}.tmp`);
    let fh;
    try {
      fh = await fs.open(tmp, "wx", 0o600);
      await fh.writeFile(json);
      await fh.sync();
    } catch (e) {
      await fh?.close().catch(() => {});
      await fs.unlink(tmp).catch(() => {});
      throw e;
    }
    await fh.close();
    try {
      await fs.rename(tmp, recordPath);
    } catch (e) {
      await fs.unlink(tmp).catch(() => {});
      throw e;
    }
    const back = await readRegularNoFollow(recordPath);
    if (back == null) throw err("IO", "任务记录回读失败");
    let parsed;
    try {
      parsed = JSON.parse(back.toString("utf8"));
    } catch {
      throw err("IO", "任务记录回读损坏");
    }
    if (parsed.id !== rec.id || parsed.projectId !== rec.projectId || parsed.status !== rec.status || parsed.version !== rec.version) {
      throw err("IO", "任务记录回读不一致");
    }
  }

  async function readVersionText(rec, taskDir, version) {
    if (version === 0) return "";
    const meta = rec.versions.find((v) => v.version === version);
    if (!meta) throw err("NOT_FOUND", "历史版本不存在");
    const file = path.join(taskDir, `v${version}.md`);
    const buf = await readRegularNoFollow(file);
    if (buf == null) throw err("TAMPERED", "成果版本文件缺失");
    if (buf.length !== meta.bytes || sha256(buf) !== meta.sha256) {
      throw err("TAMPERED", "成果版本内容与记录不一致");
    }
    return buf.toString("utf8");
  }

  async function writeVersionFile(taskDir, version, text, createdAt) {
    const target = path.join(taskDir, `v${version}.md`);
    const existing = await lstatIfExists(target);
    if (existing) throw err("CONFLICT", "版本文件已存在，拒绝覆盖");
    const buf = Buffer.from(text, "utf8");
    const tmp = path.join(taskDir, `.v${version}-${process.pid}-${crypto.randomBytes(6).toString("hex")}.tmp`);
    let fh;
    try {
      fh = await fs.open(tmp, "wx", 0o600);
      await fh.writeFile(buf);
      await fh.sync();
    } catch (e) {
      await fh?.close().catch(() => {});
      await fs.unlink(tmp).catch(() => {});
      throw e;
    }
    await fh.close();
    try {
      try {
        await fs.link(tmp, target);
      } catch (e) {
        if (e && e.code === "EEXIST") throw err("CONFLICT", "版本文件已存在，拒绝覆盖");
        throw e;
      }
    } finally {
      await fs.unlink(tmp).catch(() => {});
    }
    const back = await readRegularNoFollow(target);
    if (!back || !back.equals(buf)) {
      await fs.unlink(target).catch(() => {});
      throw err("IO", "版本文件写入校验失败");
    }
    return { version, bytes: buf.length, createdAt, sha256: sha256(buf) };
  }

  async function loadForUpdate(projectId, id) {
    const taskDir = await taskDirFor(projectId, id, false);
    if (!taskDir) throw err("NOT_FOUND", "任务不存在");
    const rec = await loadRecord(taskDir, projectId, id);
    return { taskDir, rec };
  }

  const api = {
    async create(input = {}) {
      return serialize(lockKey, async () => {
        if (!input || typeof input !== "object") throw err("INVALID", "参数无效");
        const projectId = requireProjectId(input.projectId);
        const title = cleanText(input.title, 300);
        const goal = cleanText(input.goal, 10000);
        const criteria = cleanText(input.criteria, 10000);
        const source = cleanText(input.source, 300);
        const model = cleanText(input.model, 200);
        const pdir = await projectDirFor(projectId, true);
        let id;
        let taskDir;
        for (let attempt = 0; attempt < 5; attempt++) {
          id = crypto.randomBytes(9).toString("hex");
          const candidate = path.join(pdir, id);
          try {
            await fs.mkdir(candidate, { mode: 0o700 });
            taskDir = candidate;
            break;
          } catch (e) {
            if (e && e.code === "EEXIST") continue;
            throw e;
          }
        }
        if (!taskDir) throw err("IO", "无法创建任务目录");
        const t = nowIso();
        const rec = {
          schema: 1,
          id,
          projectId,
          title,
          goal,
          criteria,
          source,
          model,
          status: "running",
          createdAt: t,
          updatedAt: t,
          version: 0,
          versions: [],
          error: "",
        };
        await writeRecord(taskDir, rec);
        return publicTask(rec, "");
      });
    },

    async list(projectId) {
      return serialize(lockKey, async () => {
        requireProjectId(projectId);
        const pdir = await projectDirFor(projectId, false);
        if (!pdir) return [];
        const entries = await fs.readdir(pdir, { withFileTypes: true });
        const out = [];
        for (const entry of entries) {
          if (!isValidSegment(entry.name, 64)) continue;
          if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
          const taskDir = path.join(pdir, entry.name);
          const st = await lstatIfExists(taskDir);
          if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
          let rec;
          try {
            rec = await loadRecord(taskDir, projectId, entry.name);
          } catch (e) {
            if (e && (e.code === "UNSAFE_PATH" || e.code === "NOT_FOUND")) continue;
            throw e;
          }
          out.push(publicTaskWithoutText(rec));
        }
        out.sort((a, b) => {
          const d = Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
          if (d !== 0) return d;
          const c = Date.parse(b.createdAt) - Date.parse(a.createdAt);
          if (c !== 0) return c;
          return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
        });
        return out;
      });
    },

    async get(projectId, id) {
      return serialize(lockKey, async () => {
        requireProjectId(projectId);
        requireTaskId(id);
        const { taskDir, rec } = await loadForUpdate(projectId, id);
        const text = await readVersionText(rec, taskDir, rec.version);
        return publicTask(rec, text);
      });
    },

    async finish(projectId, id, text) {
      return serialize(lockKey, async () => {
        requireProjectId(projectId);
        requireTaskId(id);
        if (typeof text !== "string") throw err("INVALID", "成果内容必须是字符串");
        if (!text.trim()) throw err("EMPTY", "成果内容不能为空");
        const bytes = Buffer.byteLength(text, "utf8");
        if (bytes > MAX_BYTES) throw err("TOO_LARGE", "成果内容超过 1MB");
        const { taskDir, rec } = await loadForUpdate(projectId, id);
        if (rec.status !== "running") throw err("CONFLICT", "只有 running 任务可以提交成果");
        const nextVersion = rec.versions.reduce((m, v) => Math.max(m, v.version), 0) + 1;
        const createdAt = nowIso();
        const meta = await writeVersionFile(taskDir, nextVersion, text, createdAt);
        meta.previous=rec.version;
        rec.versions.push(meta);
        rec.versions.sort((a, b) => a.version - b.version);
        rec.version = nextVersion;
        rec.status = "review";
        rec.error = "";
        rec.updatedAt = nowIso();
        try {
          await writeRecord(taskDir, rec);
        } catch (e) {
          await fs.unlink(path.join(taskDir, `v${nextVersion}.md`)).catch(() => {});
          throw e;
        }
        return publicTask(rec, text);
      });
    },

    async fail(projectId, id, error, status = "failed") {
      return serialize(lockKey, async () => {
        requireProjectId(projectId);
        requireTaskId(id);
        if (status !== "failed" && status !== "stopped") throw err("INVALID_STATUS", "只能标记为 failed 或 stopped");
        const { taskDir, rec } = await loadForUpdate(projectId, id);
        if (rec.status !== "running") throw err("CONFLICT", "只有 running 任务可以标记失败");
        const message = cleanText(error, 2000);
        rec.status = status;
        rec.error = message;
        rec.updatedAt = nowIso();
        await writeRecord(taskDir, rec);
        const text = await readVersionText(rec, taskDir, rec.version);
        return publicTask(rec, text);
      });
    },

    async retry(projectId, id, expectedVersion, model, instruction) {
      return serialize(lockKey, async () => {
        requireProjectId(projectId);
        requireTaskId(id);
        const { taskDir, rec } = await loadForUpdate(projectId, id);
        if (expectedVersion !== undefined && expectedVersion !== rec.version) throw err("CONFLICT", "文稿版本已变化，请刷新后再试");
        if (rec.status === "running") throw err("CONFLICT", "任务已在运行中");
        const text = await readVersionText(rec, taskDir, rec.version);
        if(instruction)rec.instruction=cleanText(instruction,4000);
        if(model)rec.model=cleanText(model,200);
        rec.status = "running";
        rec.error = "";
        rec.updatedAt = nowIso();
        await writeRecord(taskDir, rec);
        return publicTask(rec, text);
      });
    },

    async accept(projectId, id, expectedVersion) {
      return serialize(lockKey, async () => {
        requireProjectId(projectId);
        requireTaskId(id);
        const { taskDir, rec } = await loadForUpdate(projectId, id);
        if (expectedVersion !== undefined && expectedVersion !== rec.version) throw err("CONFLICT", "文稿版本已变化，请刷新后再试");
        if (rec.status !== "review") throw err("CONFLICT", "只有 review 任务可以验收");
        const text = await readVersionText(rec, taskDir, rec.version);
        rec.status = "done";
        rec.updatedAt = nowIso();
        await writeRecord(taskDir, rec);
        return publicTask(rec, text);
      });
    },

    async undo(projectId, id, expectedVersion) {
      return serialize(lockKey, async () => {
        requireProjectId(projectId);
        requireTaskId(id);
        const { taskDir, rec } = await loadForUpdate(projectId, id);
        if (expectedVersion !== undefined && expectedVersion !== rec.version) throw err("CONFLICT", "文稿版本已变化，请刷新后再试");
        if (rec.status !== "review" && rec.status !== "done") {
          throw err("CONFLICT", "只有 review 或 done 任务可以撤销");
        }
        const versions = [...rec.versions].sort((a, b) => a.version - b.version);
        if (versions.length === 0) throw err("CORRUPT", "任务没有可撤销的版本");
        const idx = versions.findIndex((v) => v.version === rec.version);
        if (idx < 0) throw err("CORRUPT", "当前版本不存在");
        let targetVersion;
        if (idx > 0) {
          targetVersion = versions[idx].previous ?? versions[idx - 1].version;
          rec.status = "review";
        } else {
          targetVersion = 0;
          rec.status = "withdrawn";
        }
        const text = await readVersionText(rec, taskDir, targetVersion);
        rec.version = targetVersion;
        rec.updatedAt = nowIso();
        await writeRecord(taskDir, rec);
        return publicTask(rec, text);
      });
    },

    async restore(projectId, id, version, expectedVersion) {
      return serialize(lockKey, async () => {
        requireProjectId(projectId);
        requireTaskId(id);
        if (!Number.isInteger(version) || version <= 0) throw err("INVALID_VERSION", "版本号无效");
        const { taskDir, rec } = await loadForUpdate(projectId, id);
        if (expectedVersion !== undefined && expectedVersion !== rec.version) throw err("CONFLICT", "文稿版本已变化，请刷新后再试");
        if (rec.status === "running") throw err("CONFLICT", "running 任务不能恢复历史版本");
        if (!rec.versions.some((v) => v.version === version)) throw err("NOT_FOUND", "历史版本不存在");
        const text = await readVersionText(rec, taskDir, version);
        rec.version = version;
        rec.status = "review";
        rec.updatedAt = nowIso();
        await writeRecord(taskDir, rec);
        return publicTask(rec, text);
      });
    },

    async recover() {
      return serialize(lockKey, async () => {
        const base = await projectsDir(false);
        if (!base) return { recovered: 0 };
        let recovered = 0;
        const pEntries = await fs.readdir(base, { withFileTypes: true });
        for (const pe of pEntries) {
          if (!isValidSegment(pe.name)) continue;
          if (pe.isSymbolicLink() || !pe.isDirectory()) continue;
          const pdir = path.join(base, pe.name);
          const pst = await lstatIfExists(pdir);
          if (!pst || pst.isSymbolicLink() || !pst.isDirectory()) continue;
          const tEntries = await fs.readdir(pdir, { withFileTypes: true });
          for (const te of tEntries) {
            if (!isValidSegment(te.name, 64)) continue;
            if (te.isSymbolicLink() || !te.isDirectory()) continue;
            const taskDir = path.join(pdir, te.name);
            const tst = await lstatIfExists(taskDir);
            if (!tst || tst.isSymbolicLink() || !tst.isDirectory()) continue;
            let rec;
            try {
              rec = await loadRecord(taskDir, pe.name, te.name);
            } catch (e) {
              if (e && (e.code === "UNSAFE_PATH" || e.code === "NOT_FOUND")) continue;
              throw e;
            }
            if (rec.status !== "running") continue;
            rec.status = "stopped";
            if (!rec.error) rec.error = "服务重启，任务已停止，可重试";
            rec.updatedAt = nowIso();
            await writeRecord(taskDir, rec);
            recovered++;
          }
        }
        return { recovered };
      });
    },
  };

  return api;
}
