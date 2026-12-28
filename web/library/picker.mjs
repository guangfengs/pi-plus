/**
 * 文件夹选择器：macOS 通过系统 osascript choose folder 在明确点击后弹窗。
 * 为便于测试，可用环境变量 PI_LIBRARY_OSASCRIPT 指向模拟脚本（替换 osascript 可执行文件）。
 * Windows 等平台预留统一 pickFolder() 接口，后续接入原生目录选择器。
 */
import { execFile } from "node:child_process";

export class PickerError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const MAC_SCRIPT = 'POSIX path of (choose folder with prompt "选择存放笔记的文件夹（支持 Obsidian）")';

export function createFolderPicker(opts = {}) {
  const platform = opts.platform || process.platform;
  const osascript = opts.osascript || process.env.PI_LIBRARY_OSASCRIPT || "osascript";
  const timeoutMs = Number(opts.timeoutMs || process.env.PI_LIBRARY_PICKER_TIMEOUT_MS || 10 * 60 * 1000);
  const run = opts.execFile || execFile;

  function pickMac() {
    return new Promise((resolve, reject) => {
      run(osascript, ["-e", opts.project ? 'POSIX path of (choose folder with prompt "选择项目文件夹")' : MAC_SCRIPT], { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) {
          const msg = String(stderr || "") + " " + String(stdout || "") + " " + String(err.message || "");
          if (err.killed) return reject(new PickerError("PICKER_TIMEOUT", "目录选择超时，请重试"));
          if (/user canceled|user cancelled|-128/i.test(msg)) return resolve({ cancelled: true });
          if (err.code === "ENOENT") return reject(new PickerError("PICKER_UNAVAILABLE", "找不到系统目录选择器 osascript"));
          return reject(new PickerError("PICKER_FAILED", "无法打开系统目录选择器：" + (String(stderr || "").trim() || err.message || "未知错误")));
        }
        const picked = String(stdout || "").trim().replace(/\/+$/, "") || "/";
        if (!picked.startsWith("/")) return reject(new PickerError("PICKER_FAILED", "目录选择器返回了无效路径"));
        resolve({ cancelled: false, path: picked });
      });
    });
  }

  async function pickFolder() {
    if (platform === "darwin") return pickMac();
    if (platform === "win32") throw new PickerError("UNSUPPORTED_PLATFORM", "Windows 目录选择器尚未接入（接口已预留）");
    throw new PickerError("UNSUPPORTED_PLATFORM", "当前平台暂不支持系统目录选择器（接口已预留）");
  }
  return { pickFolder, platform };
}
