/**
 * 个人资料库 HTTP 接口模块（挂载在 /api/library/*）。
 * 安全约束：
 * - 仅接受本机回环来源、同源 Host/Origin，且必须携带自定义请求头（跨站网页无法伪造）；
 * - 前端只传库 ID 与库内文件 ID，不接受任何路径参数；项目流程文档的文件名也由服务端生成；
 * - 不触碰 web/data；连接/刷新/检索/预览不调用模型，仅 restate、ask 与 flow-doc/preview 启动独立模型子进程；
 * - 唯一会写入已连接资料库目录的是 flow-doc/save（需 confirmed:true，文件名服务端生成，写库根目录）。
 */
import { createLibraryStore, defaultDataDir } from "./core.mjs";
import { createFolderPicker } from "./picker.mjs";
import { createQAEngine } from "./qa.mjs";
import { issueRestateToken, consumeRestateToken } from "../restate-token.mjs";
import { createFlowDocEngine } from "./flowdoc.mjs";

const PREFIX = "/api/library/";
const MAX_BODY = 64 * 1024;
const REQUIRED_HEADER = "x-pi-library-request";
const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const LOOPBACK_ADDR = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

export function createLibraryModule(opts = {}) {
  const picker = opts.picker || createFolderPicker();
  const store = createLibraryStore({ dataDir: opts.dataDir || defaultDataDir(), picker, limits: opts.limits });
  const qa = createQAEngine({ store, memories:opts.memories, deliveries:opts.deliveries, onActivity:opts.onActivity, getThreadContext: opts.getThreadContext, piBin: opts.piBin, timeoutMs: opts.qaTimeoutMs, killGraceMs: opts.qaKillGraceMs });
  const flow = createFlowDocEngine({ store, qa, getFlowDocContext: opts.getFlowDocContext, piBin: opts.piBin, timeoutMs: opts.flowDocTimeoutMs, killGraceMs: opts.flowDocKillGraceMs });
  const apiPrefix = opts.apiPrefix || PREFIX;

  function checkCaller(req) {
    const remote = req.socket?.remoteAddress || "";
    if (!LOOPBACK_ADDR.has(remote)) throw new HttpError(403, "FORBIDDEN", "仅允许本机访问资料库接口");
    if (req.headers[REQUIRED_HEADER] !== "1") throw new HttpError(403, "FORBIDDEN", "缺少本机请求标识");
    const hostRaw = String(req.headers.host || "").toLowerCase();
    if (!hostRaw) throw new HttpError(403, "FORBIDDEN", "缺少 Host");
    let hostUrl;
    try { hostUrl = new URL("http://" + hostRaw); } catch { throw new HttpError(403, "FORBIDDEN", "无效 Host"); }
    if (!LOOPBACK.has(hostUrl.hostname)) throw new HttpError(403, "FORBIDDEN", "仅允许本机 Host 访问");
    const origin = req.headers.origin;
    if (origin !== undefined) {
      let o;
      try { o = new URL(String(origin)); } catch { throw new HttpError(403, "FORBIDDEN", "无效来源"); }
      if (o.protocol !== "http:" && o.protocol !== "https:") throw new HttpError(403, "FORBIDDEN", "仅允许本机来源");
      if (!LOOPBACK.has(o.hostname) || o.host !== hostUrl.host) throw new HttpError(403, "FORBIDDEN", "跨站请求已拒绝");
    }
    const sfs = req.headers["sec-fetch-site"];
    if (sfs && sfs !== "same-origin" && sfs !== "none") throw new HttpError(403, "FORBIDDEN", "跨站请求已拒绝");
  }

  async function readBody(req) {
    const ct = String(req.headers["content-type"] || "").toLowerCase();
    if (!ct.startsWith("application/json")) throw new HttpError(415, "UNSUPPORTED_MEDIA_TYPE", "仅支持 JSON 请求");
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY) throw new HttpError(413, "TOO_LARGE", "请求体过大");
      chunks.push(chunk);
    }
    const raw = Buffer.concat(chunks).toString("utf8").trim();
    if (!raw) return {};
    try { return JSON.parse(raw); } catch { throw new HttpError(400, "BAD_JSON", "JSON 解析失败"); }
  }

  async function handle(req, res, url) {
    try {
      checkCaller(req);
      let pathname = url.pathname;
      if (apiPrefix !== PREFIX && pathname.startsWith(apiPrefix)) pathname = PREFIX + pathname.slice(apiPrefix.length);
      const route = pathname.slice(PREFIX.length);
      const method = req.method || "GET";
      let body = {};
      if (method === "POST") {
        body = await readBody(req);
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "BAD_BODY", "请求体格式错误");
      } else if (method !== "GET") {
        throw new HttpError(405, "METHOD_NOT_ALLOWED", "方法不允许");
      }
      if (method === "GET" && route === "list") return send(res, 200, { ok: true, ...(await store.listLibraries()) });
      if (method === "POST" && route === "connect") {
        try {
          const r = await store.connectFromPicker();
          return send(res, 200, { ok: true, ...r });
        } catch (e) {
          if (e && e.code && /^PICKER_/.test(e.code)) {
            return send(res, e.code === "PICKER_TIMEOUT" ? 504 : 500, { ok: false, code: e.code, error: e.message });
          }
          if (e?.code === "UNSUPPORTED_PLATFORM") return send(res, 501, { ok: false, code: e.code, error: e.message });
          throw e;
        }
      }
      if (method === "POST" && route === "refresh") {
        const r = await store.refreshLibrary(body.id);
        return send(res, 200, r);
      }
      if (method === "POST" && route === "remove") {
        const r = await store.removeLibrary(body.id);
        await qa.onLibraryRemoved(body.id);
        return send(res, 200, { ok: true, ...r });
      }
      if (method === "GET" && route === "session") {
        const r = await qa.getStateForSession(url.searchParams.get("thread"));
        return send(res, 200, r);
      }
      if (method === "POST" && route === "session") {
        if (!Object.prototype.hasOwnProperty.call(body, "activeLibraryId")) throw new HttpError(400, "BAD_BODY", "缺少 activeLibraryId");
        const r = await qa.setSession(body.thread, body.activeLibraryId);
        return send(res, 200, r);
      }
      if (method === "POST" && route === "prepare") {
        const r = await qa.prepare(body.thread, body.message, { manualFileIds: body.manualFileIds, scope: body.scope, document:body.document, memories:body.memories });
        return send(res, 200, r);
      }
      if (method === "POST" && route === "restate") {
        const ac = new AbortController();
        const onClose = () => { if (!res.writableEnded) ac.abort(); };
        res.on("close", onClose);
        const t0 = Date.now();
        try {
          const r = await qa.restate(body.thread, body.message, { signal: ac.signal });
          const restateToken = issueRestateToken({ threadId: String(body.thread || ""), message: String(body.message || "").trim(), scope: "library" });
          try { await opts.onExperimentEvent?.({ type: "library_restate_generated", threadId: String(body.thread || ""), message: body.message, restatement: r.restatement, durationMs: Date.now() - t0, ok: true }); } catch {}
          return send(res, 200, { ...r, restateToken });
        } catch (e) {
          try { await opts.onExperimentEvent?.({ type: "library_restate_generated", threadId: String(body.thread || ""), message: body.message, durationMs: Date.now() - t0, ok: false, error: e?.message || String(e), cancelled: e?.code === "CANCELLED" }); } catch {}
          throw e;
        } finally {
          res.off("close", onClose);
        }
      }
      if (method === "POST" && route === "ask") {
        if (typeof opts.restateEnforced === "function") {
          const enforced = await opts.restateEnforced(body.thread).catch(() => false);
          if (enforced) {
            const pReq = qa.pending.get(String(body.requestId || ""));
            const msg = pReq ? pReq.query : "";
            // 必须由服务端签发、绑定该会话与该原话的一次性 restateToken 校验通过才放行，不再接受裸 restateConfirmed 布尔值
            const okToken = consumeRestateToken(String(body.restateToken || ""), { threadId: String(body.thread || ""), message: msg, scope: "library" });
            if (!okToken) {
              throw new HttpError(409, "RESTATE_REQUIRED", "复述确认模式已开启：请先确认复述后再执行");
            }
            try { await opts.onExperimentEvent?.({ type: "library_restate_confirmed", threadId: String(body.thread || ""), projectId: pReq?.projectId, message: msg }); } catch {}
          }
        }
        const r = await qa.ask(body);
        return send(res, 200, r);
      }
      if (method === "POST" && route === "flow-doc/preview") {
        const r = await flow.preview(body.thread, body.libraryId);
        return send(res, 200, r);
      }
      if (method === "POST" && route === "flow-doc/save") {
        const r = await flow.save(body);
        return send(res, 200, r);
      }
      if (method === "POST" && route === "flow-doc/cancel") {
        const r = await flow.cancel(body.thread);
        return send(res, 200, r);
      }
      if (method === "POST" && route === "stop") {
        const r = await qa.stop(body.thread, body.entryId);
        return send(res, 200, r);
      }
      if (method === "GET" && route === "history") {
        const r = await qa.history(url.searchParams.get("thread"));
        return send(res, 200, r);
      }
      if (method === "GET" && route === "project-history") {
        const r = await qa.projectHistory(url.searchParams.get("projectId"));
        return send(res, 200, r);
      }
      if (method === "POST" && route === "project-history/clear") {
        const r = await qa.clearProjectHistory(body.projectId);
        return send(res, 200, r);
      }
      if (method === "GET" && route === "files") {
        const r = await store.listFiles(url.searchParams.get("id"));
        return send(res, 200, { ok: true, ...r });
      }
      if (method === "GET" && route === "folders") {
        const r = await store.listFolders(url.searchParams.get("id"));
        return send(res, 200, { ok: true, ...r });
      }
      if (method === "GET" && route === "file") {
        const r = await store.readLibraryFile(url.searchParams.get("id"), url.searchParams.get("fileId"), { expectedVersion: url.searchParams.get("version") });
        return send(res, 200, { ok: true, ...r });
      }
      if (method === "GET" && route === "search") {
        const r = await store.searchLibrary(url.searchParams.get("id"), url.searchParams.get("q"));
        return send(res, 200, { ok: true, ...r });
      }
      throw new HttpError(404, "NOT_FOUND", "接口不存在");
    } catch (e) {
      const status = Number.isInteger(e?.status) ? e.status : 500;
      const code = e?.code || (status === 500 ? "INTERNAL" : "ERROR");
      send(res, status, { ok: false, code, error: e?.message || String(e) });
    }
  }

  return { handle, store, qa, flow, apiPrefix };
}
