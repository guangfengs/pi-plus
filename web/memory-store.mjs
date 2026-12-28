import { promises as fs, constants as C } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const FILE = 'memories.json';
const KINDS = new Set(['personal', 'project', 'experience']);
const MAX_TEXT = 400;
const MAX_REFS = 5;
const MAX_REF_CHARS = 1200;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const KEYS = ['id', 'kind', 'projectId', 'text', 'revision', 'enabled', 'createdAt', 'updatedAt'];
const SENSITIVE = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:sk|pk|rk)-(?:proj-|ant-)?[A-Za-z0-9_-]{12,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{30,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/,
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}/i,
  /(?:api[_-]?key|access[_-]?token|secret[_-]?key|password|passwd|密码|口令|密钥|令牌)\s*(?:[:=：]|是|为)\s*\S{4,}/i,
];
const corrupt = '记忆数据损坏或格式异常，已拒绝操作';

function fail(msg) { throw new Error(msg); }
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const copy = (e) => ({ ...e });

function validProjectId(pid) {
  return typeof pid === 'string' && pid.length >= 1 && pid.length <= 128
    && !pid.includes('..') && pid !== '.' && pid !== '..'
    && !/[\s/\\:*?"<>|\u0000-\u001f]/.test(pid);
}
function checkProjectId(pid) { if (!validProjectId(pid)) fail('无效的项目标识'); }

function checkText(raw) {
  if (typeof raw !== 'string') fail('记忆内容必须是文本');
  const text = raw.trim();
  const len = [...text].length;
  if (len < 1) fail('记忆内容不能为空');
  if (len > MAX_TEXT) fail('记忆内容超过 400 字符上限');
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) fail('记忆内容包含非法控制字符');
  for (const re of SENSITIVE) if (re.test(text)) fail('记忆内容疑似包含敏感密钥，已拒绝');
  return text;
}

function isIso(s) {
  if (typeof s !== 'string') return false;
  const t = Date.parse(s);
  return Number.isFinite(t) && new Date(t).toISOString() === s;
}

function validEntry(e) {
  if (!isObj(e)) return false;
  const ks = Object.keys(e);
  if (ks.length !== KEYS.length || !KEYS.every((k) => Object.hasOwn(e, k))) return false;
  if (typeof e.id !== 'string' || !ID_RE.test(e.id)) return false;
  if (!KINDS.has(e.kind)) return false;
  if (e.kind === 'personal' ? e.projectId !== '' : !validProjectId(e.projectId)) return false;
  if (typeof e.text !== 'string' || e.text !== e.text.trim()) return false;
  const len = [...e.text].length;
  if (len < 1 || len > MAX_TEXT) return false;
  if (!Number.isInteger(e.revision) || e.revision < 1) return false;
  if (typeof e.enabled !== 'boolean') return false;
  if (!isIso(e.createdAt) || !isIso(e.updatedAt) || e.updatedAt < e.createdAt) return false;
  return true;
}

function parseStore(raw) {
  let doc;
  try { doc = JSON.parse(raw); } catch { fail(corrupt); }
  if (!isObj(doc) || doc.version !== 1 || !Array.isArray(doc.entries)) fail(corrupt);
  const ids = new Set();
  const sigs = new Set();
  for (const e of doc.entries) {
    if (!validEntry(e)) fail(corrupt);
    if (ids.has(e.id)) fail(corrupt);
    ids.add(e.id);
    const sig = e.kind + '\0' + e.projectId + '\0' + e.text;
    if (sigs.has(sig)) fail(corrupt);
    sigs.add(sig);
  }
  return doc.entries;
}

async function checkRoot(root, create) {
  let st;
  try { st = await fs.lstat(root); }
  catch (e) {
    if (e.code !== 'ENOENT') fail('无法访问记忆存储目录');
    if (!create) return false;
    try { await fs.mkdir(root, { recursive: true, mode: 0o700 }); } catch { fail('无法创建记忆存储目录'); }
    try { st = await fs.lstat(root); } catch { fail('无法访问记忆存储目录'); }
  }
  if (st.isSymbolicLink() || !st.isDirectory()) fail('记忆存储目录无效或为符号链接');
  return true;
}

async function readRaw(file) {
  let fh;
  try { fh = await fs.open(file, C.O_RDONLY | (C.O_NOFOLLOW || 0)); }
  catch (e) {
    const code = e && e.code;
    if (code === 'ENOENT') return null;
    if (code === 'ELOOP') fail('拒绝符号链接记忆文件');
    fail('读取记忆数据失败');
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) fail('记忆文件不是普通文件');
    return await fh.readFile('utf8');
  } catch (e) {
    if (e && e.code) fail('读取记忆数据失败');
    throw e;
  } finally {
    await fh.close().catch(() => {});
  }
}

async function readAll(root) {
  if (!(await checkRoot(root, false))) return [];
  const raw = await readRaw(path.join(root, FILE));
  if (raw === null) return [];
  return parseStore(raw);
}

async function assertTargetOk(file) {
  try {
    const st = await fs.lstat(file);
    if (st.isSymbolicLink() || !st.isFile()) fail('拒绝符号链接或非普通记忆文件');
  } catch (e) {
    if (e.code === 'ENOENT') return;
    if (e.code) fail('无法访问记忆文件');
    throw e;
  }
}

async function writeAll(root, entries) {
  await checkRoot(root, true);
  const file = path.join(root, FILE);
  await assertTargetOk(file);
  const tmp = path.join(root, '.' + FILE + '.' + randomBytes(6).toString('hex') + '.tmp');
  const data = JSON.stringify({ version: 1, entries }, null, 2) + '\n';
  let fh = null;
  try {
    fh = await fs.open(tmp, 'wx', 0o600);
    await fh.writeFile(data, 'utf8');
    await fh.sync();
    await fh.close();
    fh = null;
    await assertTargetOk(file);
    await fs.rename(tmp, file);
    await fs.chmod(file, 0o600);
  } catch (e) {
    if (fh) await fh.close().catch(() => {});
    await fs.unlink(tmp).catch(() => {});
    if (e && e.code) fail('写入记忆数据失败');
    throw e;
  }
}

const locks = new Map();
function withLock(key, fn) {
  const prev = locks.get(key) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  locks.set(key, tail);
  tail.then(() => { if (locks.get(key) === tail) locks.delete(key); });
  return run;
}

export function createMemoryStore(root) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || root.includes('\0')) fail('记忆存储路径必须是绝对路径');
  root = path.resolve(root);

  return {
    async list(projectId) {
      checkProjectId(projectId);
      return withLock(root, async () => {
        const entries = await readAll(root);
        return entries.filter((e) => e.projectId === '' || e.projectId === projectId).map(copy);
      });
    },

    async save(projectId, input) {
      checkProjectId(projectId);
      if (!isObj(input)) fail('无效的记忆条目');
      const { id, revision, kind } = input;
      if (!KINDS.has(kind)) fail('无效的记忆类型');
      const text = checkText(input.text);
      const enabled = input.enabled === undefined ? true : input.enabled;
      if (typeof enabled !== 'boolean') fail('无效的启用状态');
      const scope = kind === 'personal' ? '' : projectId;

      return withLock(root, async () => {
        const entries = await readAll(root);
        const now = new Date().toISOString();
        let saved;
        if (id === undefined) {
          if (revision !== undefined) fail('新建记忆不能指定版本号');
          if (entries.some((e) => e.kind === kind && e.projectId === scope && e.text === text)) fail('已存在相同的记忆内容');
          let newId;
          do { newId = 'm_' + randomBytes(8).toString('hex'); } while (entries.some((e) => e.id === newId));
          saved = { id: newId, kind, projectId: scope, text, revision: 1, enabled, createdAt: now, updatedAt: now };
          entries.push(saved);
        } else {
          if (typeof id !== 'string' || !ID_RE.test(id)) fail('无效的记忆条目编号');
          if (!Number.isInteger(revision) || revision < 1) fail('缺少或无效的记忆版本号');
          const idx = entries.findIndex((e) => e.id === id);
          if (idx < 0) fail('记忆条目不存在');
          const cur = entries[idx];
          if (cur.kind !== kind || cur.projectId !== scope) fail('不能修改记忆的类型或作用范围');
          if (cur.revision !== revision) fail('记忆已被更新，请刷新后重试');
          if (entries.some((e, i) => i !== idx && e.kind === kind && e.projectId === scope && e.text === text)) fail('已存在相同的记忆内容');
          saved = { ...cur, text, enabled, revision: cur.revision + 1, updatedAt: now };
          entries[idx] = saved;
        }
        await writeAll(root, entries);
        return copy(saved);
      });
    },

    async remove(projectId, input) {
      checkProjectId(projectId);
      if (!isObj(input)) fail('无效的删除请求');
      const { id, revision } = input;
      if (typeof id !== 'string' || !ID_RE.test(id)) fail('无效的记忆条目编号');
      if (!Number.isInteger(revision) || revision < 1) fail('缺少或无效的记忆版本号');
      return withLock(root, async () => {
        const entries = await readAll(root);
        const idx = entries.findIndex((e) => e.id === id);
        if (idx < 0) fail('记忆条目不存在');
        const cur = entries[idx];
        if (!(cur.kind === 'personal' || cur.projectId === projectId)) fail('无权访问其他项目的记忆');
        if (cur.revision !== revision) fail('记忆已被更新，请刷新后重试');
        entries.splice(idx, 1);
        await writeAll(root, entries);
        return copy(cur);
      });
    },

    async resolve(projectId, refs) {
      checkProjectId(projectId);
      if (refs === undefined || refs === null) return [];
      if (!Array.isArray(refs)) fail('无效的记忆引用列表');
      if (refs.length === 0) return [];
      if (refs.length > MAX_REFS) fail('一次最多引用 5 条记忆');
      const seenId = new Set();
      const clean = refs.map((r) => {
        if (!isObj(r)) fail('无效的记忆引用');
        const { id, revision } = r;
        if (typeof id !== 'string' || !ID_RE.test(id)) fail('无效的记忆引用');
        if (!Number.isInteger(revision) || revision < 1) fail('无效的记忆引用版本');
        if (seenId.has(id)) fail('记忆引用存在重复');
        seenId.add(id);
        return { id, revision };
      });
      return withLock(root, async () => {
        const entries = await readAll(root);
        const map = new Map(entries.map((e) => [e.id, e]));
        const seenText = new Set();
        let chars = 0;
        const out = [];
        for (const ref of clean) {
          const e = map.get(ref.id);
          if (!e) fail('引用的记忆不存在或已删除');
          if (!(e.kind === 'personal' || e.projectId === projectId)) fail('无权引用其他项目的记忆');
          if (!e.enabled) fail('引用的记忆已停用');
          if (e.revision !== ref.revision) fail('引用的记忆已被修改');
          if (seenText.has(e.text)) fail('记忆引用存在重复');
          seenText.add(e.text);
          chars += [...e.text].length;
          if (chars > MAX_REF_CHARS) fail('引用的记忆总字数超过 1200 字符上限');
          out.push(copy(e));
        }
        return out;
      });
    },
  };
}

const TIME_LEAD = /^(?:请|麻烦|你|帮我)*(?:以后|今后|往后|下次)(?=(?:请|都|也|再|务必|记得|记住|麻烦|帮我|回答|回复|写|用|输出|引用|按|尽量|先|别|不要|说话|表达|[，,：:\s]|$))(?:请|都|也|再|务必|记得|记住|麻烦|帮我)?/;
const REMEMBER_LEAD = /^(?:请|麻烦|你|帮我)*(?:记住|记得)(?!了)/;
const HABIT_LEAD = /^我(?:习惯|偏好|喜欢|希望)/;

function stripLead(s) {
  for (let i = 0; i < 3; i++) {
    const m = s.match(TIME_LEAD) || s.match(REMEMBER_LEAD) || s.match(HABIT_LEAD);
    if (!m) break;
    s = s.slice(m[0].length).replace(/^[，,、：:\s]+/, '');
  }
  return s;
}

export function suggestMemory(input) {
  if (typeof input !== 'string') return '';
  const raw = input.replace(/\r\n?/g, '\n').trim();
  if (!raw || /(?:别|不要|不用|无需)(?:再)?(?:记住|记得|保存|记录)/.test(raw) || raw.length > 4000 || SENSITIVE.some(re=>re.test(raw))) return '';
  const sentences = raw.split(/[。！？!?\n]+/);
  for (const sentence of sentences) {
    const clauses = sentence.split(/[，,；;、]\s*/).map((s) => s.trim()).filter(Boolean);
    for (let i = 0; i < clauses.length; i++) {
      const startsPref = TIME_LEAD.test(clauses[i]) || REMEMBER_LEAD.test(clauses[i]) || HABIT_LEAD.test(clauses[i]);
      if (!startsPref) continue;
      let cand = stripLead(sentence.slice(sentence.indexOf(clauses[i])).trim());
      cand = cand.replace(/^[，,；;：:\s]+|[，,；;：:\s]+$/g, '').replace(/\s+/g, ' ').trim();
      const len = [...cand].length;
      if (len < 1 || len > MAX_TEXT) continue;
      return cand;
    }
  }
  return '';
}
