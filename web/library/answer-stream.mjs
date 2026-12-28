// pi JSON mode emits cumulative updates. Only a final assistant message counts.
export function answerStream(limit){
  let buffer="",plain="",json=false,answer="",usage=null;
  let incomplete=false,calls=0;
  function consume(line){
    if(!line.trim())return;
    let event;
    try{event=JSON.parse(line)}catch{}
    if(!event?.type){
      if(!json)plain=(plain+line+"\n").slice(0,limit);
      return;
    }
    json=true;plain="";
    const m=event.message;
    if(event.type!=="message_end"||m?.role!=="assistant")return;
    calls++;
    answer=(Array.isArray(m.content)?m.content.filter(x=>x?.type==="text").map(x=>x.text).join("\n"):String(m.content||""));
    incomplete=answer.length>limit||["length","error","aborted","toolUse"].includes(m.stopReason);
    answer=answer.slice(0,limit);
    const u=m.usage;
    if(!u)return;
    const amount=k=>Number.isSafeInteger(u[k])&&u[k]>=0?u[k]:0;
    const input=amount("input"),output=amount("output"),cacheRead=amount("cacheRead"),cacheWrite=amount("cacheWrite");
    const totalTokens=amount("totalTokens")||input+output+cacheRead+cacheWrite;
    if(totalTokens){
      usage??={input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0};
      const row={input,output,cacheRead,cacheWrite,totalTokens};
      for(const k in row)usage[k]+=row[k];
    }
  }
  return {
    write(chunk){
      const lines=(buffer+chunk).split("\n");
      buffer=lines.pop();
      for(const line of lines)consume(line);
    },
    end(){consume(buffer);buffer="";return {answer:json?answer:plain,usage,...(incomplete?{incomplete}:{}),...(calls>1?{calls}:{})}}
  };
}
