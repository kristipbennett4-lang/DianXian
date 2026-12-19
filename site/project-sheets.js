// The native composer and all project sheets are different forms. The sheet
// takes an immutable snapshot of the action and always requires a real submit.
import {renderRichText} from './rich-text.js';
export function adoptionText(m){
  return m.linkedReply||m.result;
}
export function adoptionView(parent,m,full=false){
  const panel=add(parent,'div','','adoption-copy');
  const label=m.decisionJob?'主控 AI · 汇入结论':m.linkedReply?
    (m.linkedMode==='execution'?'当时的分支回复':['controller','original'].includes(m.linkedMode)?'当时的 AI 回复':'当时的 AI 回复 · 仅讨论，未执行'):'手动记录';
  add(panel,'strong',label);
  const reply=add(panel,'div','','rich-text');
  if(m.decisionJob||m.linkedReply)renderRichText(reply,adoptionText(m));
  else reply.textContent=m.result;
  if(m.linkedReply&&m.result!==m.linkedReply&&(full||!/^\d+$/.test(m.result)))
    add(panel,'p','原始备注 · '+m.result,'route-muted');
}
export const $=id=>document.getElementById(id);
export function add(parent,tag,value='',className=''){
  const n=document.createElement(tag);
  if(value)n.textContent=value;
  if(className)n.className=className;
  parent.append(n);return n;
}
export function button(parent,value,action,tag=''){
  const b=add(parent,'button',value,'quiet-button');b.type='button';
  if(tag)b.dataset.action=tag;
  b.addEventListener('click',action);
  return b;
}
export function field(parent,key,title,value='',options={}){
  const label=add(parent,'label',title);
  const el=add(label,options.choices?'select':options.rows?'textarea':'input');
  el.name=key;
  if(options.choices){
    for(const [key,caption] of options.choices)el.add(new Option(caption,key));
  }else{
    if(options.rows)el.rows=options.rows;
    else el.type='text';
    el.maxLength=options.limit||200;
    el.placeholder=options.hint||'';
  }
  if(value||!options.choices)el.value=value;
  el.required=Boolean(options.required);return el;
}
export function check(parent,key,label,checked=false){
  const row=add(parent,'label','','route-choice');
  const box=add(row,'input');box.type='checkbox';box.name=key;box.checked=checked;
  row.append(document.createTextNode(label));return box;
}
export const explain=(parent,text)=>add(parent,'p',text,'route-muted');
export const preview=(parent,text)=>add(parent,'div',text,'route-preview');
export function sheetManager(){
  const dialog=$('route-dialog'),fields=$('route-fields'),form=$('route-form');
  const hint=$('route-hint'),ok=$('route-ok'),close=$('route-close');
  let send=null,pending=false,token=0;
  function say(value,error=false){
    hint.textContent=value;hint.toggleAttribute('data-error',error);
  }
  function dismiss(){
    if(pending)return;
    dialog.close();token++;send=null;delete form.dataset.edited;
  }
  close.onclick=dismiss;
  dialog.addEventListener('cancel',e=>{e.preventDefault();dismiss();});
  form.addEventListener('input',()=>{if(send)form.dataset.edited='';});
  form.onsubmit=async e=>{
    e.preventDefault();
    if(pending||!dialog.open||!send||ok.disabled)return;
    const current=token;
    pending=true;ok.disabled=close.disabled=true;fields.inert=true;
    say('正在核对…');
    try{
      const next=await send();
      if(current!==token)return;
      pending=false;dismiss();
      if(typeof next==='function')await next();
    }catch(error){
      if(current===token)say(error.message||'这次没有完成，请核对后重试。',true);
      else $('route-notice').textContent=error.message;
    }finally{
      pending=false;close.disabled=false;fields.inert=false;
      if(current===token)ok.disabled=false;
    }
  };
  function open(title,caption,initial,action,build){
    if(pending)return;
    token++;
    const seq=token;
    $('route-title').textContent=title;
    fields.replaceChildren();fields.inert=false;
    send=action;close.disabled=false;delete form.dataset.edited;
    ok.hidden=!action;ok.disabled=!action;ok.textContent=caption||'确认';
    say(initial||'');
    build(fields,{say,ok,current:()=>seq===token&&dialog.open,close:dismiss});
    if(!dialog.open)dialog.showModal();
    fields.scrollTop=0;
    (fields.querySelector('input:not([type=checkbox]),textarea')||close).focus({preventScroll:true});
  }
  return {open,dismiss,say};
}
