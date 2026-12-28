// Keep suggestions local and never put model-provided commands in the draft.
export function nextStep(question,answer,busy,reason){
  if(!busy&&reason==="error")return "先检查失败原因，告诉我怎样继续。";
  if(!busy&&reason==="aborted")return "总结已完成的部分，列出还没做的事。";
  if(/文案|口播|脚本创作|视频|小红书|自媒体/.test(question))return busy?"再给我三个不同风格的开头。":"把这版改得更口语化，保留关键细节。";
  if(/代码|实现|功能|程序|测试|修复|报错|bug/i.test(question))return busy?"完成后跑一遍测试，告诉我还有哪些问题。":"检查边界情况，列出还没验证的地方。";
  if(/笔记|资料|知识库|调研|查找|来源/.test(question))return "请标出每条结论的出处，把推测单独列出来。";
  if(/比较|对比|选择|推荐/.test(question))return "整理成对比表，给出推荐理由和取舍。";
  if(/计划|步骤|方案/.test(question)||/第一步|下一步/.test(answer))return "把第一步拆成具体操作和验收标准。";
  return busy?"完成后给我一份简短的结果清单。":"用一个具体例子解释刚才的结论。";
}

export function bindNextStep(S,textOf){
  const input=document.querySelector("#input"),hint=document.querySelector("#next-step");
  const ignored=new Map();
  let key="",suggestion="",composing=false;
  const dismiss=()=>{
    if(key)ignored.set(S.activeThreadId,key);
    hint.hidden=true;
  };
  function refresh(){
    hint.hidden=true;
    const thread=S.activeThreadId;
    const index=S.messages.findLastIndex(m=>m.role==="user");
    key=index<0?"":index+":"+S.messages[index].timestamp;
    if(!thread||!key||ignored.get(thread)===key||input.value||composing||S.images.length||S.sending||S.restate||S.ac.open||
      window.__piPlusLibrary?.running()||document.querySelector("#library-ref-bar:not(.hidden)"))return;
    const question=textOf(S.messages[index].content);
    const last=S.messages.at(-1);
    if(!S.streaming&&last?.role!=="assistant")return;
    suggestion=nextStep(question,S.streaming?"":textOf(last.content),S.streaming,last?.stopReason);
    if(suggestion===question)return;
    hint.querySelector("span").textContent=suggestion;
    hint.hidden=false;
  }
  function accept(){
    if(hint.hidden||input.value||composing)return;
    input.value=suggestion;
    input.dispatchEvent(new Event("input",{bubbles:true}));
    input.focus();
  }
  hint.onclick=accept;
  input.addEventListener("compositionstart",()=>{composing=true;hint.hidden=true});
  input.addEventListener("compositionend",()=>{composing=false;if(input.value)dismiss();else refresh()});
  input.addEventListener("input",()=>{if(input.value)dismiss();else refresh()});
  input.addEventListener("keydown",e=>{
    if(hint.hidden||e.isComposing||e.keyCode===229||composing||input.value||S.ac.open||e.shiftKey||e.altKey||e.ctrlKey||e.metaKey)return;
    if(e.key==="Tab"){e.preventDefault();accept()}
    if(e.key==="Escape"){e.preventDefault();e.stopPropagation();dismiss()}
  });
  new MutationObserver(refresh).observe(document.querySelector("#composer-wrap"),{subtree:true,attributes:true,attributeFilter:["placeholder"]});
  return refresh;
}
