/**
 * 复述确认一次性凭证（服务端内存态，零依赖）：
 * - 由服务端生成复述时签发，绑定 scope（thread / library）+ threadId + 原话 SHA-256；
 * - 确认执行时必须携带该 token，校验通过后立即消费（不可重放），默认 10 分钟有效；
 * - 取代客户端自报的 restateConfirmed 布尔值，避免绕过「先复述确认」门禁。
 */
import crypto from "node:crypto";

const TTL_MS = 10 * 60 * 1000;
const store = new Map(); // token -> { token, scope, threadId, messageHash, createdAt, expiresAt }
const sha256 = (s) => crypto.createHash("sha256").update(String(s ?? "")).digest("hex");

function pruneExpired() {
  const now = Date.now();
  for (const [k, v] of store) if (!v || v.expiresAt <= now) store.delete(k);
}

export function issueRestateToken({ threadId, message, scope = "thread", ttlMs = TTL_MS } = {}) {
  pruneExpired();
  const token = crypto.randomBytes(24).toString("hex");
  const now = Date.now();
  const ttl = Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0 ? Number(ttlMs) : TTL_MS;
  store.set(token, {
    token,
    scope: String(scope || "thread"),
    threadId: String(threadId || ""),
    messageHash: sha256(message),
    createdAt: now,
    expiresAt: now + ttl,
  });
  return token;
}

/** 校验并一次性消费 token；不匹配/过期/重放均返回 false（失败时不消费其它有效 token）。 */
export function consumeRestateToken(token, { threadId, message, scope = "thread" } = {}) {
  const key = String(token || "");
  if (!key) return false;
  const rec = store.get(key);
  if (!rec) return false;
  if (rec.expiresAt <= Date.now()) { store.delete(key); return false; }
  if (rec.scope !== String(scope || "thread")) return false;
  if (rec.threadId !== String(threadId || "")) return false;
  if (rec.messageHash !== sha256(message)) return false;
  store.delete(key);
  return true;
}

export function revokeRestateTokensForThread(threadId) {
  const tid = String(threadId || "");
  for (const [k, v] of store) if (v.threadId === tid) store.delete(k);
}
