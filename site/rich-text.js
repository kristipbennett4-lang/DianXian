import {openMedia} from './media.js';

function node(name,text,cls){
  const part=document.createElement(name);
  if(text)part.textContent=text;
  if(cls)part.className=cls;
  return part;
}

export async function copyText(text){
  try{
    if(!navigator.clipboard?.writeText)throw Error();
    await navigator.clipboard.writeText(text);return true;
  }catch{
    const old=document.activeElement;
    const field=node('textarea',null,'sr');
    field.value=text;
    const root=old?.closest('dialog[open]')||document.querySelector('dialog[open]')||document.body;
    root.append(field);field.select();
    try{return document.execCommand('copy');}catch{return false;}
    finally{field.remove();old?.focus({preventScroll:true});}
  }
}

function localName(path){
  const value=path.replace(/^<|>$/g,'');
  if(!/^(?:file:\/\/\/|\/|\.\.?\/)/i.test(value))return '';
  const name=value.split('/').at(-1);
  try{return decodeURIComponent(name);}catch{return name;}
}
function artifactFor(path,artifacts){
  const name=localName(path);
  if(!name)return null;
  const hits=artifacts.filter(item=>item?.id&&item.available!==false&&item.name===name);
  return hits.length===1?hits[0]:null;
}
function normalURL(value){
  try{
    const url=new URL(value.replace(/^<|>$/g,''));
    if(['https:','http:'].includes(url.protocol))return url.href;
  }catch{}
  return '';
}
function appendLink(parent,label,href,artifacts,depth){
  const file=artifactFor(href,artifacts);
  const url=normalURL(href);
  if(file){
    const action=node('button',null,'quiet-button artifact-inline');action.type='button';
    inline(action,label,[],depth+1);
    action.addEventListener('click',()=>openMedia(file,artifacts,action));
    parent.append(action);
  }else if(url){
    const link=node('a');link.href=url;link.rel='noreferrer noopener';
    inline(link,label,[],depth+1);parent.append(link);
  }else parent.append(label);
}
function rawText(parent,text,artifacts,linkify=true){
  if(!text)return;
  const pattern=/(https?:\/\/[^\s<>，。；！？]+|(?:file:\/\/\/|\/Users\/|\/private\/tmp\/|\/var\/folders\/)[^\n<>，。；！？]+?\.(?:md|txt|pdf|png|jpe?g|webp|gif|docx?|pptx?|xlsx?|csv|tsv|json|zip)\b)/gi;
  let cursor=0;
  for(const match of text.matchAll(pattern)){
    parent.append(text.slice(cursor,match.index));
    let value=match[0];
    if(value.startsWith('http')){
      value=value.replace(/[.,;:!?，。\]]+$/,'');
      if(linkify&&normalURL(value)){
        const link=node('a',value);link.href=normalURL(value);link.rel='noreferrer noopener';parent.append(link);
      }else parent.append(value);
      parent.append(match[0].slice(value.length));
    }else{
      const name=localName(value);
      appendLink(parent,name||value,value,artifacts,1);
    }
    cursor=match.index+match[0].length;
  }
  parent.append(text.slice(cursor));
}
function inline(parent,text,artifacts,depth=0){
  if(depth>5){parent.append(text);return;}
  const tokens=/(`[^`\n]+`|!?\[[^\]\n]+\]\((?:<[^>\n]+>|[^()\n]*(?:\([^()\n]*\)[^()\n]*)*)\)|\*\*[^*\n]+\*\*|__[^_\n]+__|\*[^*\n]+\*)/g;
  let cursor=0;
  for(const match of text.matchAll(tokens)){
    rawText(parent,text.slice(cursor,match.index),artifacts,depth===0);
    const value=match[0];
    if(value[0]==='`'){
      const code=value.slice(1,-1),file=artifactFor(code,artifacts);
      if(file)appendLink(parent,file.name,code,artifacts,depth);
      else parent.append(node('code',localName(code)||code));
    }else if(value.startsWith('[')||value.startsWith('![')){
      const divider=value.indexOf('](');
      const label=value.slice(value.startsWith('!')?2:1,divider);
      const href=value.slice(divider+2,-1).trim();
      appendLink(parent,label,href,artifacts,depth);
    }else{
      const pair=value.startsWith('**')||value.startsWith('__');
      const emphasis=node(pair?'strong':'em');
      inline(emphasis,value.slice(pair?2:1,pair?-2:-1),artifacts,depth+1);
      parent.append(emphasis);
    }
    cursor=match.index+value.length;
  }
  rawText(parent,text.slice(cursor),artifacts,depth===0);
}
const listLine=/^\s{0,3}(?:([-*+])|(\d+)[.)])\s+(.+)$/;
const rule=/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
const heading=/^\s{0,3}(#{1,6})\s+(.+)$/;
const fence=/^\s{0,3}(`{3,}|~{3,})\s*([a-z0-9_+-]*)/i;
const quote=/^\s{0,3}>\s?/;
function cells(line){
  return line.trim().replace(/^\||\|$/g,'').split(/(?<!\\)\|/g).map(item=>item.trim().replace(/\\\|/g,'|'));
}
function delimiter(line){
  return line?.includes('|')&&cells(line).every(item=>/^:?-{3,}:?$/.test(item));
}
function tableRow(section,line,tag,artifacts){
  const row=node('tr');
  for(const cell of cells(line)){
    const part=node(tag);inline(part,cell,artifacts);row.append(part);
  }
  section.append(row);
}
function blocks(parent,lines,artifacts,depth=0){
  let i=0;
  while(i<lines.length){
    const line=lines[i];
    if(!line.trim()){i++;continue;}
    let match=line.match(fence);
    if(match){
      const type=match[2], marker=match[1];const raw=[];i++;
      while(i<lines.length&&!new RegExp('^\\s{0,3}'+marker[0]+'{'+marker.length+',}\\s*$').test(lines[i]))raw.push(lines[i++]);
      if(i<lines.length)i++;
      const wrapper=node('section',null,'code-block'), bar=node('div',null,'code-bar');
      const copy=node('button','复制代码','quiet-button');copy.type='button';
      copy.addEventListener('click',async()=>{if(await copyText(raw.join('\n')))copy.textContent='已复制';});
      bar.append(node('span',type||'代码'),copy);
      const pre=node('pre');pre.append(node('code',raw.join('\n')));wrapper.append(bar,pre);parent.append(wrapper);continue;
    }
    if((match=line.match(heading))){
      const title=node('h'+Math.min(6,Number(match[1].length)+1));
      inline(title,match[2].replace(/\s+#+\s*$/,''),artifacts);parent.append(title);i++;continue;
    }
    if(rule.test(line)){parent.append(node('hr'));i++;continue;}
    if(quote.test(line)&&depth<4){
      const quoted=[];
      while(i<lines.length&&quote.test(lines[i]))quoted.push(lines[i++].replace(quote,''));
      const box=node('blockquote');blocks(box,quoted,artifacts,depth+1);parent.append(box);continue;
    }
    if((match=line.match(listLine))){
      const ordered=Boolean(match[2]), list=node(ordered?'ol':'ul');
      if(ordered)list.start=Number(match[2]);
      while(i<lines.length&&(match=lines[i].match(listLine))&&Boolean(match[2])===ordered){
        const item=node('li');inline(item,match[3],artifacts);list.append(item);i++;
      }
      parent.append(list);continue;
    }
    if(line.includes('|')&&delimiter(lines[i+1])){
      const outer=node('div',null,'table-scroll'), table=node('table'), head=node('thead'), body=node('tbody');
      tableRow(head,line,'th',artifacts);i+=2;
      while(i<lines.length&&lines[i].includes('|')&&lines[i].trim())tableRow(body,lines[i++],'td',artifacts);
      table.append(head,body);outer.append(table);parent.append(outer);continue;
    }
    const paragraph=[line];i++;
    while(i<lines.length&&lines[i].trim()&&!heading.test(lines[i])&&!rule.test(lines[i])&&!fence.test(lines[i])&&
      !listLine.test(lines[i])&&!quote.test(lines[i])&&!(lines[i].includes('|')&&delimiter(lines[i+1])))paragraph.push(lines[i++]);
    const part=node('p');
    inline(part,paragraph.join('\n'),artifacts);parent.append(part);
  }
}
export function renderRichText(container,text,artifacts=[]){
  container.replaceChildren();
  container.hidden=!text;
  if(text)blocks(container,String(text).replace(/\r\n?/g,'\n').split('\n'),artifacts);
}
