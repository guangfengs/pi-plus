import {execFile} from "node:child_process";

// RTF input is entirely local text, without remote images or HTML.
function literal(s){
  return s.replace(/[\x00-\x1f\\{}\x7f-\uffff]/g,c=>{
    if(c==="\t")return "\\tab ";
    if(c.charCodeAt(0)<32)return "";
    return "\\u"+((c.charCodeAt(0)<<16)>>16)+"?";
  });
}
export function wordExport(markdown){
  const lines=markdown.split(/\r?\n/);
  const rtf=["{\\rtf1\\ansi\\uc1\\deff0{\\fonttbl{\\f0 Arial;}{\\f1 Courier New;}}"];
  let code=false;
  for(const line of lines){
    if(line.startsWith("\x60\x60\x60")){code=!code;continue}
    const title=!code&&line.match(/^(#{1,6})\s+(.+)/);
    let text=title?title[2]:line;
    if(!code)text=text.replace(/^\s*[-*]\s+/,"• ").replace(/\*\*([^*]+)\*\*/g,"$1");
    rtf.push("\\pard\\sa160\\sl360\\slmult1 "+(title?"\\b\\fs"+(title[1].length===1?38:30):code?"\\f1\\fs20":"\\f0\\fs24")+" "+literal(text)+"\\b0\\f0\\par ");
  }
  rtf.push("}");
  return new Promise((resolve,reject)=>{
    const p=execFile("/usr/bin/textutil",["-convert","docx","-format","rtf","-stdin","-stdout"],{timeout:15000,maxBuffer:12*1024*1024,encoding:"buffer"},(error,bytes)=>{
      if(error||bytes?.subarray(0,2).toString()!=="PK")return reject(new Error("Word 导出失败，仍可下载 Markdown"));
      resolve(bytes);
    });
    p.stdin.on("error",reject);
    p.stdin.end(rtf.join(""));
  });
}
