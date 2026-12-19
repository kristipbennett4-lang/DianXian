const excluded=/^\s*(?:#\s*(?:tool|system|developer|环境上下文|运行日志)|\[(?:system|developer|tool)\]|(?:tool call|assistant to=|functions\.exec|mcp__|stderr|stdout|TRACEBACK|BEGIN (?:SYSTEM|TOOLS?))\b|\{["'](?:role|content|command|threadId)["']\s*:)/i;
const routing=/^(?:Message Type:|Task name:|Sender:|Payload:|子任务(?:回件|派发)|转发(?:给|自)|工单收件)/i;
const future=/^(?:我(?:会|将|准备|先\s*(?:去|查|尝试|核对|检查|开始))|接下来|计划(?:是|先|去|做)|等我|稍后|下一步)/;
const pending=/(?:尚未|仍未|还没|未能|待(?:确认|验证|核对|用户|补|接入|证实)|还(?:差|缺|需要|要核|需)|仍(?:需|待|有)|等(?:你|用户|对方|回复|授权)|无法(?:确认|发送|接入|读取)|没有(?:实测|验证|跑过))/;
const completed=/(?:已(?:完成|验证|实测|确认|修复|接入|生成|保存|打开|回填|保留|通过|记录)|通过(?:了|测试|校验|验收)|实际(?:读到|返回|显示|完成)|结果(?:是|为)|保留(?:了|原有)|可从.{1,16}(?:打开|读取|找回))/;
const request=/(?:^|[，、])(?:请|先|想要|希望|我想|我希望|我要|我说的是|接着|继续|把|让我|帮我|不要|别|不能)|(?:怎么|如何|能不能|可不可以|是否|什么意思)/;
const humanize=text=>text.replace(/(\d+(?:\.\d+)?)\s*px\b\s*/gi,'$1 像素')
  .replace(/^已实测点距/,'已量过，两个点之间的距离');

function lines(text) {
  const result=[];
  let fenced=false, routingBlock=false, hiddenBlock=false;
  for(const part of String(text||'').split(/\r?\n/)){
    if(/^\s*<(?:environment_context|system-reminder|permissions.instructions|skills_instructions|dev\.injection)/i.test(part)){hiddenBlock=true;continue;}
    if(/^\s*<\/(?:environment_context|system-reminder|permissions.instructions|skills_instructions|dev\.injection)/i.test(part)){hiddenBlock=false;continue;}
    if(/^\s*(?:```|~~~)/.test(part)){fenced=!fenced;continue;}
    if(hiddenBlock || fenced || /^\s*\[[^\]]+\]\([^)]+\)\s*$/.test(part) || excluded.test(part))continue;
    if(routing.test(part)){routingBlock=true;continue;}
    if(routingBlock){if(!part.trim())routingBlock=false;else continue;}
    const clean=part.replace(/^\s*(?:[-*•]\s+|\d+[.)、]\s*|#{1,4}\s*)/,'')
      .replace(/\[([^\]]+)\]\((?:https?:\/\/|file:|codex:|thread:|\/)[^)]+\)/g,'$1')
      .replace(/(?:file:\/\/\/|\/Users\/|\/private\/tmp\/|\/var\/folders\/)[^\n，。；）)`]+?\.(?:md|txt|pdf|png|jpe?g|webp|gif|docx?|pptx?|xlsx?|csv|tsv|json|zip)\b/gi,path=>path.split('/').at(-1))
      .replace(/\*{1,2}([^*\n]+)\*{1,2}/g,'$1')
      .replace(/(?:^|\s)(?:\/?Users\/|\/private\/tmp\/|\/var\/folders\/)[^\s，。；]+/g,'')
      .replace(/\s+/g,' ').trim();
    if(clean&&!/^[@#]?(?:AGENTS\.md|environment_context|sandbox_mode|Codex CLI|tool use):?$/i.test(clean))result.push(clean);
  }
  const phrases=result.flatMap(line=>line.match(/[^。！？；!?]+(?:[。！？；!?]+|$)/g)||[line])
    .flatMap(line=>line.split(/[，,](?=(?:但|不过|仍(?:需|待)|尚(?:未|需)|还(?:需|差|没)))/))
    .map(part=>part.trim()).filter(Boolean);
  const substantial=phrases.filter(part=>part.length>3);
  return substantial.length?substantial:phrases.filter(part=>/[\p{L}\p{N}]/u.test(part));
}
function readable(text,limit) {
  text=humanize(text);
  if(text.length<=limit)return text;
  // Keep long, unpunctuated log lines out of tooltips and labels. Preserve
  // the end of long corrections and measurements as a separate excerpt.
  if(text.length>limit*3){
    const head=Array.from(text.slice(0,limit*2)).slice(0,limit).join('');
    const end=Array.from(text.slice(-limit*2)).slice(-Math.floor(limit/2)).join('');
    return head+' … '+end;
  }
  const clauses=text.split(/[，、；：]/).map(value=>value.trim()).filter(Boolean);
  if(clauses.length<2)return text;
  let result='';
  for(const clause of clauses){
    if(result && result.length+1+clause.length>limit)break;
    result+=(result?'，':'')+clause;
  }
  const tail=text.slice(result.length);
  const keyDetail=/(?:不是|不能|没有|仍|还没|未|至少|最多|只能|不超过|不足|仅|\d+(?:\.\d+)?\s*(?:%|px|秒|分钟|条|次|个|版|×))/.test(tail);
  return !result||keyDetail ? text : result+'…';
}

export function describeDot(turn) {
  const asks=lines(turn.user?.text || turn.source?.quote || '');
  const replies=lines(turn.assistant?.text||'');
  const goal=turn.goal||asks.find(line=>request.test(line))||asks[0]||turn.title||
    turn.user?.attachments?.[0]?.name||turn.attachments?.[0]?.name||replies[0]||'已保存的回复';
  const remaining=turn.issue||replies.find(line=>pending.test(line)&&!future.test(line));
  const result=replies.find(line=>!future.test(line)&&completed.test(line)&&!pending.test(line));
  const recorded=result||replies.find(line=>!future.test(line)&&!pending.test(line));
  const response=result||remaining||recorded||replies[0]||'';
  return {
    goal:readable(goal,64),
    followup:readable(response,120),
    result:recorded ? readable(recorded,240) : '',
    pending:remaining ? readable(remaining,210) : '',
    planned:!remaining&&!recorded&&response ? readable(response,180) : '',
  };
}
