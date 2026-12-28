// The document worker has one local, side-effect free tool. Never give it file access.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
export default function documentKit(pi: ExtensionAPI) {
  pi.registerTool({
    name:"check_draft",
    label:"检查文稿",
    description:"检查 Markdown 文稿字数、标题、指定小节是否遗漏，以及常见未填占位符。不能核实事实。",
    parameters:Type.Object({
      draft:Type.String(), sections:Type.Optional(Type.Array(Type.String()))
    }),
    async execute(_id,{draft,sections=[]}){
      const titles=draft.split("\n").filter(x=>/^#{1,6}\s+/.test(x));
      const result={characters:Array.from(draft.replace(/\s/g,"")).length,headings:titles.length,
        missing:sections.slice(0,20).filter(name=>!titles.some(t=>t.includes(name))),
        placeholders:(draft.match(/TODO|待填写|待补充|\{\{[^}]+\}\}/gi)||[]).length};
      return {content:[{type:"text",text:JSON.stringify(result)}],details:result};
    }
  });
}
