// Pi Plus 任务统计：从单会话 pi JSONL 解析出的条目数组聚合任务与用量（纯函数，不读写文件）。

function finiteNumber(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function toMillis(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    if (value > 0 && value < 1e11) return Math.round(value * 1000);
    return value;
  }
  if (typeof value === "string" && value.trim()) {
    const raw = value.trim();
    if (/^\d+(?:\.\d+)?$/.test(raw)) return toMillis(Number(raw));
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function entryMillis(entry) {
  const direct = toMillis(entry && entry.timestamp);
  if (direct !== null) return direct;
  const fromMessage = toMillis(entry && entry.message && entry.message.timestamp);
  return fromMessage !== null ? fromMessage : 0;
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (typeof block === "string") parts.push(block);
    else if (block && (block.type === "text" || block.type === "input_text") && typeof block.text === "string") parts.push(block.text);
  }
  return parts.join(" ");
}

function titleOf(message) {
  const text = textOf(message && message.content).replace(/\s+/g, " ").trim();
  return text.slice(0, 60);
}

function readUsage(message) {
  const usage = message && typeof message.usage === "object" && message.usage !== null ? message.usage : null;
  if (!usage) return null;
  const input = finiteNumber(usage.input);
  const output = finiteNumber(usage.output);
  const cacheRead = finiteNumber(usage.cacheRead);
  const cacheWrite = finiteNumber(usage.cacheWrite);
  // reasoning 已包含在 output 里，不重复累加。
  const sum = input + output + cacheRead + cacheWrite;
  const rawTotal = usage.totalTokens;
  let total = sum;
  if (typeof rawTotal === "number" && Number.isFinite(rawTotal)) total = rawTotal;
  else if (typeof rawTotal === "string" && rawTotal.trim() !== "" && Number.isFinite(Number(rawTotal))) total = Number(rawTotal);
  if (!finiteNumber(total)) total = sum;
  if (!total) return null;
  return { input, output, cacheRead, cacheWrite, total };
}

function addUsage(target, usage) {
  target.input += usage.input;
  target.output += usage.output;
  target.cacheRead += usage.cacheRead;
  target.cacheWrite += usage.cacheWrite;
  target.total += usage.total;
}

function stopStatus(message) {
  const reason = message && message.stopReason;
  if (reason === "error") return "error";
  if (reason === "aborted") return "aborted";
  if (reason === "toolUse" || reason === "length") return "unfinished";
  if (typeof reason === "string" && reason) return "done";
  const blocks = Array.isArray(message && message.content) ? message.content : [];
  const hasToolCall = blocks.some((b) => b && (b.type === "toolCall" || b.type === "tool_call"));
  return hasToolCall ? "unfinished" : "done";
}

export function parseTasks(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const tasks = [];
  const taskByUserEntry = new Map();
  const entryById = new Map();
  const seenResponseIds = new Set();
  let currentTask = null;

  for (const entry of list) {
    if (entry && typeof entry === "object" && entry.id !== undefined && entry.id !== null && !entryById.has(entry.id)) {
      entryById.set(entry.id, entry);
    }
  }

  const findTaskFor = (entry) => {
    if (!entry || entry.parentId === undefined || entry.parentId === null) return currentTask;
    let cursor = entry.parentId;
    const visited = new Set();
    while (cursor !== undefined && cursor !== null && !visited.has(cursor)) {
      visited.add(cursor);
      const parent = entryById.get(cursor);
      if (!parent) return currentTask;
      if (parent.type === "message" && parent.message && parent.message.role === "user" && taskByUserEntry.has(parent)) {
        return taskByUserEntry.get(parent);
      }
      cursor = parent.parentId;
    }
    return currentTask;
  };

  for (const entry of list) {
    if (!entry || entry.type !== "message" || !entry.message) continue;
    const message = entry.message;

    if (message.role === "user") {
      const task = {
        id: entry.id,
        at: entryMillis(entry),
        title: titleOf(message),
        status: "unfinished",
        calls: 0,
        missing: 0,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total: 0,
        models: [],
      };
      tasks.push(task);
      taskByUserEntry.set(entry, task);
      currentTask = task;
      continue;
    }

    if (message.role !== "assistant") continue;
    const task = findTaskFor(entry);
    if (!task) continue;

    const rawResponseId = message.responseId ?? entry.responseId;
    const responseId = rawResponseId === undefined || rawResponseId === null ? "" : String(rawResponseId).trim();
    if (responseId) {
      if (seenResponseIds.has(responseId)) continue;
      seenResponseIds.add(responseId);
    }

    task.status = stopStatus(message);
    task.calls += 1;

    const provider = typeof message.provider === "string" ? message.provider : "";
    const model = typeof message.model === "string" ? message.model : "";
    let modelRow = task.models.find(row => row.provider === provider && row.model === model);
    if (!modelRow) {
      modelRow = {provider, model, calls:0, missing:0, input:0, output:0, cacheRead:0, cacheWrite:0, total:0};
      task.models.push(modelRow);
    }
    modelRow.calls += 1;

    const usage = readUsage(message);
    if (!usage) {
      task.missing += 1;
      modelRow.missing += 1;
      continue;
    }
    addUsage(task, usage);
    addUsage(modelRow, usage);
  }

  return tasks;
}
