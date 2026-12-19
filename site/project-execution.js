// Explicit, remembered per original thread and selected model. Merely
// receiving an older execution receipt never changes the next send.
import {$,add,button,field,explain} from './project-sheets.js';
import {effortCaption} from './model-options.js';
import {working} from './project-layout.js';

export function executionSettings({settings,source,model,short,effort,speed,saving,dialog,persist,refresh,enabled}){
  const action=$('execution-settings');
  action.hidden=!enabled||!source?.thread||!model;
  if(action.hidden)return {};
  const prefs=settings.projectExecution||{};
  const key=JSON.stringify([source.thread,model.id]);
  const chosen=prefs[key];
  const active=Boolean(chosen);
  const choices=(short?.supportedReasoningEfforts||[]).map(r=>r.reasoningEffort)
    .filter(level=>!['persistent','ultra',...(short?.controllerEfforts||[])].includes(level));
  const fast=speed==='fast'&&!short?.serviceTiers?.some(x=>x.id==='priority');
  const error=!active?'':fast?'该型号暂不支持快速执行':!choices.includes(chosen)?'请重新选择执行档位':'';
  action.textContent=active?'执行 · '+(effortCaption(chosen)||'设置'):'并行执行';
  action.title=active?'并行执行已开启。点击更改推理档位或关闭。':'让多项任务同时操作项目文件和运行本地命令';
  action.setAttribute('aria-pressed',String(active));
  action.disabled=saving;
  action.onclick=()=>{
    let level;
    const suggested=[chosen,effort,settings.projectAnalysis?.[key],'high',...choices].find(x=>choices.includes(x));
    const apply=async value=>{
      if(value&&(!choices.includes(value)||fast))throw Error('请核对执行档位和速度。');
      const previous=prefs[key];
      settings.projectExecution=prefs;
      if(value)prefs[key]=value;else delete prefs[key];
      if(!await persist()){
        if(previous)prefs[key]=previous;else delete prefs[key];
        throw Error('设置没有保存，请重试。');
      }
      refresh();
    };
    dialog.open(active?'并行执行设置':'开启并行执行',active?'保存设置':'开启并行执行',
      '只对这条总控聊天和这个型号生效。保存不会发送草稿。',async()=>{
        if(!level.value)throw Error('请选择可用的推理档位。');
        await apply(level.value==='off'?'':level.value);
      },(box,ui)=>{
        add(box,'strong',source.title+' · '+model.label);
        const options=choices.map(v=>[v,effortCaption(v)]);
        if(active)options.push(['off','关闭执行，恢复原来的聊天方式']);
        level=field(box,'executionEffort','每项任务的推理档位',suggested,{choices:options});
        if(!choices.length||fast){
          explain(box,fast?'此型号不支持快速执行，请先关闭快速。':'没有可用的执行档位。请刷新模型列表。');
          if(!active)ui.ok.disabled=true;
        }
        explain(box,'逐条发就能同时开工，也可点「多项执行」，或分行写 A：任务、B：任务。最多五项并行，每项单独用 Codex 额度。识别双槽分工可能多用一次低推理。');
        explain(box,'各自在项目副本里运行本地命令、改文件、做测试。完成后自动写回，保留改动前版本。冲突、删除和链接需另行核对。联网、外部工具或发布请选「仅当前点 · 原聊天」。');
        explain(box,'进度和回件留在总控，原聊天保持原设置。下次从点线发到原聊天时会附上近期回件摘要。也可点「带回原聊天」单独生成草稿。');
      });
  };
  return {active,effort:chosen,error};
}

export function executionStatus(j){
  const x=j.execution;
  if(j.status==='cancelled')return '已停止';
  if(j.status==='interrupted')return '已中断';
  if(j.status==='failed')return x.folder?'待核对':'未完成';
  if(j.status==='waiting')return '等指定任务';
  if(j.status==='queued')return '等执行空位';
  if(working(j))return x.step+(x.calls?' · '+x.calls+' 次工具':'');
  if(x.appliedCount)return '已写回 '+x.appliedCount+' 个文件';
  return x.calls?'工具已返回 · '+x.calls+' 次':'仅回复 · 未用工具';
}

export function executionView(root,j){
  const x=j.execution;
  const row=add(root,'section','','execution-record');
  row.dataset.state=j.status;
  const info=add(row,'div','','execution-status');
  add(info,'strong',executionStatus(j));
  const effort=j.thought?.effort;
  add(info,'span',[j.model,effort&&effortCaption(effort),j.thought?.speed==='fast'?'快速':'',
    x.calls?'工具返回 '+x.returned+'/'+x.calls:'',x.failures?x.failures+' 次未成功':''].filter(Boolean).join(' · '));
  if(j.status==='waiting')explain(row,'只等指定的前一项，其他任务照常执行。');
  if(x.appliedCount)explain(row,'已写回项目　'+x.applied.slice(0,6).join('、')+(x.appliedCount>6?' 等':''));
  if(x.conflictsCount)explain(row,'有冲突　'+x.conflicts.slice(0,5).join('、'));
  if(x.removedCount)explain(row,'原件保留　'+x.removed.slice(0,5).join('、'));
  if(x.skippedCount)explain(row,'未应用的特殊文件　'+x.skipped.slice(0,5).join('、'));
  if(x.folder){
    const files=add(row,'div','','execution-files');
    const reveal=item=>window.webkit?.messageHandlers?.attachmentAction?.postMessage({id:item.id,action:'reveal'});
    if(x.record)button(files,'查看写入记录',()=>reveal(x.record),'execution-record');
    if(x.saved)button(files,x.conflictsCount?'查看分支副本':'查看本次文件',()=>reveal(x.saved),'execution-files');
    if(x.before)button(files,'查看改动前版本',()=>reveal(x.before),'execution-before');
    if(!x.record||!x.saved){
      const details=add(row,'details');add(details,'summary','本次结果位置');
      add(details,'p',x.folder,'route-text');
    }
  }
  if(j.reply)add(root,'strong','本项回复','route-final-label');
}
