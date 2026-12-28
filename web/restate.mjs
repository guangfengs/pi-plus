/**
 * 复述确认（B 组实验开关）共用模块：
 * 通过独立 PI_BIN -p 子进程，在空临时 cwd、无工具、不读上下文文件的环境下，
 * 把用户的口语原话复述成待确认的大白话。只生成复述，不执行任何操作、不写会话。
 */
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";

const stripAnsi = (s) => String(s || "").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
const MAX_RESTATE_CHARS = 8000;

const envTimeout = Number(process.env.PI_RESTATE_TIMEOUT_MS || 60000);
export const RESTATE_TIMEOUT_MS = Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : 60000;

export function buildRestatePrompt(message, imageCount = 0) {
  const parts = [];
  parts.push("你是一个“复述确认”助手：用户刚在编程助手的工作台里说了一句话。你要先把你对这句话的理解用大白话复述出来，交给用户确认后，助手才会真正去执行。");
  parts.push("严格遵守：");
  parts.push("1. 不要执行任务，不要写代码、命令或具体操作步骤，不要调用任何工具。");
  parts.push("2. 只输出复述内容本身：不要寒暄、不要解释你在做什么、不要使用 Markdown 标题或代码块。");
  parts.push("3. 用普通中文，避免技术术语。按下面 3 行输出，每行以标签开头，内容尽量短：");
  parts.push("   【你要什么】一句话说清用户的目标。");
  parts.push("   【我会做哪些】列出你理解助手接下来会做的具体动作。");
  parts.push("   【我不会动什么】用户明确说不要动的，或用户没提到的范围。");
  parts.push("4. 只写用户原话里能推出来的内容，不要编造原话没提到的文件名、路径或操作。用户没说不动的，就在【我不会动什么】里写“不会做你没提到的事”。");
  parts.push("5. 如果原话太含糊，无法判断要处理哪个对象或要做什么，不要瞎猜：在【你要什么】里先写“我猜”，并在最后单独加一行：“需要你补充：1) …… 2) ……”（最多 2 个问题）。");
  if (imageCount > 0) parts.push("6. 用户还附带了 " + imageCount + " 张图片，请在复述里说明会连同图片一起看。");
  parts.push("");
  parts.push("【用户原话】");
  parts.push(String(message || ""));
  return parts.join("\n");
}

export async function runRestate({ piBin = process.env.PI_BIN || "pi", provider, modelId, message, imageCount = 0, timeoutMs = RESTATE_TIMEOUT_MS, killGraceMs = 1500, signal = null } = {}) {
  if (!provider || !modelId) return { ok: false, error: "当前会话没有可用模型，请先选择模型" };
  if (signal?.aborted) return { ok: false, cancelled: true, error: "复述已取消" };
  const effectiveTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : 60000;
  const graceMs = Number.isFinite(Number(killGraceMs)) && Number(killGraceMs) > 0 ? Number(killGraceMs) : 1500;
  const promptText = buildRestatePrompt(message, imageCount);
  let tempDir = null;
  try {
    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "pi-restate-"));
    const args = [
      "-p",
      "--provider", String(provider),
      "--model", String(modelId),
      "--no-session", "--no-tools", "--no-extensions", "--no-mcp",
      "--no-context-files", "--no-skills", "--no-prompt-templates",
    ];
    const dirToClean = tempDir;
    return await new Promise((resolve) => {
      let child;
      try {
        child = spawn(piBin, args, { cwd: dirToClean, env: { ...process.env }, stdio: ["pipe", "pipe", "pipe"] });
      } catch (e) {
        fsp.rm(dirToClean, { recursive: true, force: true }).catch(() => {});
        resolve({ ok: false, error: "无法启动模型进程：" + (e?.message || e) });
        return;
      }
      let stdout = "", stderr = "", settled = false, closed = false, killTimer = null, timer = null, guardTimer = null;
      const cleanupDir = () => fsp.rm(dirToClean, { recursive: true, force: true }).catch(() => {});
      // settle 只负责对调用方返回结果，绝不能清掉 killTimer（否则 SIGKILL 兜底永远不会执行）
      const settle = (result) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
        resolve(result);
      };
      const scheduleForceKill = () => {
        if (closed || killTimer) return;
        killTimer = setTimeout(() => {
          if (closed) return;
          try { child.kill("SIGKILL"); } catch { /* ignore */ }
        }, graceMs);
        // 兜底：极端情况下 close 不触发时也能清掉临时目录且不拖住进程退出
        guardTimer = setTimeout(() => { cleanupDir(); }, graceMs + 5000);
        guardTimer.unref?.();
      };
      const onAbort = () => {
        if (closed || settled) return;
        try { child.kill("SIGTERM"); } catch { /* ignore */ }
        scheduleForceKill();
        settle({ ok: false, cancelled: true, error: "复述已取消" });
      };
      timer = setTimeout(() => {
        if (settled || closed) return;
        try { child.kill("SIGTERM"); } catch { /* ignore */ }
        scheduleForceKill();
        settle({ ok: false, error: "复述生成超时，请重试" });
      }, effectiveTimeout);
      if (signal) {
        if (signal.aborted) { onAbort(); return; }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (d) => { if (stdout.length < MAX_RESTATE_CHARS) stdout += d; });
      child.stderr.on("data", (d) => { stderr = (stderr + d).slice(-2000); });
      child.stdin.on("error", () => {});
      child.on("error", (err) => {
        const msg = err?.code === "ENOENT" ? "找不到模型程序：" + piBin : "无法启动模型进程：" + (err?.message || err);
        settle({ ok: false, error: msg });
      });
      child.on("close", (code, sig) => {
        closed = true;
        if (timer) clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        if (guardTimer) clearTimeout(guardTimer);
        if (signal) signal.removeEventListener("abort", onAbort);
        cleanupDir();
        if (settled) return;
        const out = stripAnsi(stdout).trim().slice(0, MAX_RESTATE_CHARS);
        if (code === 0) {
          if (!out) settle({ ok: false, error: "模型没有返回复述内容，请重试" });
          else settle({ ok: true, text: out });
        } else {
          const errText = stripAnsi(stderr).trim().slice(-400);
          settle({ ok: false, error: "复述生成失败" + (code != null ? "（退出码 " + code + "）" : sig ? "（" + sig + "）" : "") + (errText ? "：" + errText : "") });
        }
      });
      try {
        child.stdin.write(promptText);
        child.stdin.end();
      } catch (e) {
        settle({ ok: false, error: "无法向模型发送内容：" + (e?.message || e) });
      }
    });
  } catch (e) {
    if (tempDir) await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    return { ok: false, error: "复述生成失败：" + (e?.message || e) };
  }
}
