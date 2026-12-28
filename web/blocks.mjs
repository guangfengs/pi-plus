import fs from "node:fs/promises";
import path from "node:path";

export async function mcpNames(dir) {
  let data;
  try{data=JSON.parse(await fs.readFile(path.join(dir,"mcp.json"),"utf8"))}
  catch(e){if(e.code==="ENOENT")return [];throw new Error("MCP 配置暂时无法读取，请检查 mcp.json")}
  if(!data||typeof data!=="object"||Array.isArray(data))throw new Error("无法识别 MCP 配置");
  return Object.keys(data.mcpServers||{});
}

export function mcpArgs(body,names) {
  const name=String(body.name||"").trim();
  if(!/^[a-zA-Z][a-zA-Z0-9_-]{0,49}$/.test(name)||["constructor","prototype","__proto__"].includes(name))throw Error("名称请用字母开头，可加数字、横线或下划线");
  if(body.action==="remove"){
    if(!names.includes(name))throw Error("没有找到该连接");
    return ["mcp","remove",name];
  }
  if(body.action!=="add"||names.includes(name))throw Error("名称已存在或操作无效，请换个名称");
  let url;
  try{url=new URL(String(body.url))}catch{throw Error("请填写完整的 MCP 地址")}
  if(url.username||url.password||url.search||url.hash||url.href.length>1500||
    !(url.protocol==="https:"||url.protocol==="http:"&&["localhost","127.0.0.1","[::1]"].includes(url.hostname)))
    throw Error("请使用不含密钥或参数的 HTTPS 地址，本机支持 HTTP");
  return ["mcp","add",name,"--url",url.href];
}
