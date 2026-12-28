/**
 * 只读命令护栏（服务端与 pi-web-kit 扩展共用，零依赖纯 ESM）。
 * 仅用于「免审批只读白名单」，不是 OS 沙箱。
 */
const SAFE_SIMPLE_CMDS = new Set([
  "cat", "head", "tail", "grep", "ls", "pwd", "echo", "printf", "wc",
  "diff", "stat", "du", "df", "which", "whereis", "printenv",
  "uname", "whoami", "id", "date", "cal", "uptime", "free",
]);
const GIT_READ_SUBCMDS = new Set(["status", "log", "show", "diff", "ls-files", "ls-tree", "rev-parse"]);

/**
 * 轻量 shell 词法扫描：引号外出现管道、重定向、组合符、变量/命令替换、子 shell、
 * 续行、注释或控制字符，或引号未闭合，一律返回 null（需人工审批/只读模式拦截）。
 */
export function lexShellWords(command) {
  if (typeof command !== "string" || command.length > 16000) return null;
  const argv = [];
  let cur = "";
  let hasToken = false;
  let i = 0;
  const n = command.length;
  while (i < n) {
    const ch = command[i];
    if (ch === " " || ch === "\t") {
      if (hasToken) { argv.push(cur); cur = ""; hasToken = false; }
      i++;
      continue;
    }
    const code = ch.charCodeAt(0);
    if (code < 32 || ch === ";" || ch === "&" || ch === "|" || ch === "<" || ch === ">") return null;
    if (ch === "#" && !hasToken) return null;
    hasToken = true;
    if (ch === "'") {
      i++;
      let closed = false;
      while (i < n) {
        if (command[i] === "'") { closed = true; i++; break; }
        const c = command[i];
        if (c.charCodeAt(0) === 0) return null;
        cur += c;
        i++;
      }
      if (!closed) return null;
      continue;
    }
    if (ch === '"') {
      i++;
      let closed = false;
      while (i < n) {
        const c = command[i];
        if (c === '"') { closed = true; i++; break; }
        if (c === "`" || c === "$" || c.charCodeAt(0) < 32) return null;
        if (c === "\\") {
          const next = command[i + 1];
          if (next === undefined || next === "\n" || next === "\r") return null;
          if (next === "$" || next === "`" || next === '"' || next === "\\") { cur += next; i += 2; continue; }
          cur += c;
          i++;
          continue;
        }
        cur += c;
        i++;
      }
      if (!closed) return null;
      continue;
    }
    if (ch === "`" || ch === "$" || ch === "\\" || ch === "(" || ch === ")" || ch === "{" || ch === "}") return null;
    cur += ch;
    i++;
  }
  if (hasToken) argv.push(cur);
  return argv.length ? argv : null;
}

function gitArgsSafe(sub, args) {
  if (!GIT_READ_SUBCMDS.has(sub)) return false;
  for (const a of args) {
    if (
      a === "-c" || a === "-C" || a === "-p" || a === "--paginate" ||
      a === "--ext-diff" || a === "--textconv" || a === "--output" ||
      a.startsWith("--output=") || a.startsWith("--config-env") || a === "--config-env"
    ) return false;
  }
  return true;
}

/** 收窄后的只读判断：排除可写文件、执行子命令、调用外部 pager/diff/textconv 的参数。 */
export function isSafeCommand(command) {
  const argv = lexShellWords(command);
  if (!argv) return false;
  const bin = argv[0];
  const args = argv.slice(1);
  if (bin === "git") return gitArgsSafe(args[0] || "", args.slice(1));
  if (bin === "find") {
    return !args.some((a) =>
      a === "-delete" || a === "-fls" || a.startsWith("-fprint") || a.startsWith("-exec") || a.startsWith("-ok")
    );
  }
  if (bin === "rg") {
    return !args.some((a) => a === "--pre" || a.startsWith("--pre="));
  }
  if (bin === "sort") {
    return !args.some((a) => /^-[^-]*o/.test(a) || a.startsWith("--output") || a === "--compress-program" || a.startsWith("--compress-program="));
  }
  // bat 可通过 --pager / --paging=always 调起外部 shell pager，故不放入免审批白名单
  if (bin === "jq") return true;
  return SAFE_SIMPLE_CMDS.has(bin);
}

/**
 * 对判定为只读的命令追加防御参数：即使仓库 .git/config 配了 diff.external / textconv，
 * 也不会因为执行 `git diff/show/log` 而拉起外部程序。
 */
export function hardenSafeCommand(command) {
  const argv = lexShellWords(command);
  if (!argv || argv[0] !== "git") return command;
  const sub = argv[1];
  if (sub === "diff" || sub === "show" || sub === "log") {
    // 紧跟子命令插入，避免插到 `--` 之后被当成文件路径
    return command.replace(/^(\s*git\s+(?:diff|show|log)\b)/, "$1 --no-ext-diff --no-textconv");
  }
  return command;
}
