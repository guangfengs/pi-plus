// Only these labels cross into the sidebar. Never include arguments or file contents.
export function toolKind(name, args) {
  const tool=String(name||"").toLowerCase();
  if (["bash","shell","exec","exec_command","terminal"].includes(tool)) {
    const cmd=String(args?.command||args?.cmd||"").trim();
    if (/(?:^|&&|;|\|)\s*(?:uv run |poetry run |env )?(?:[\w./-]+\/)?python(?:3(?:\.\d+)?)?(?=\s|$)/i.test(cmd)) return "python";
    if (/^(?:node|npm|pnpm|yarn|bun|deno)\b/.test(cmd)) return "node";
    if (/^git\b/.test(cmd)) return "git";
    return "terminal";
  }
  if (/python/.test(tool)) return "python";
  if (/search|grep|find|browse|fetch/.test(tool)) return "search";
  if (/edit|write|patch/.test(tool)) return "edit";
  if (/^ls$|read|list/.test(tool)) return "read";
  if (/plan/.test(tool)) return "plan";
  return "tool";
}
export function updateActivity(w,event){
  const tools=w.activeTools??=new Map();
  if(event.type==="tool_execution_start")tools.set(event.toolCallId,toolKind(event.toolName,event.args));
  else if(event.type==="tool_execution_end")tools.delete(event.toolCallId);
  else if(event.type==="agent_start" || event.type==="agent_settled")tools.clear();
  else return;
  return [...tools.values()].at(-1)||null;
}
