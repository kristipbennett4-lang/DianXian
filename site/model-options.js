const byId=id=>document.getElementById(id);
const effortLabels={
  none:'无额外推理',minimal:'极低',low:'低',medium:'中',high:'高',xhigh:'很高',
  max:'最高（Max）',ultra:'Ultra',persistent:'持续（Persistent）',
};
export const effortCaption=id=>effortLabels[id]||id;

export function modelOptions({settings,persist,onChange}){
  const effort=byId('reasoning-effort'), fast=byId('fast-speed');
  const prefs=settings.draftModelOptions||={};
  let catalog=new Map(), context, setting, availability, previousCatalog;
  function details(info){
    const efforts=new Map((info?.supportedReasoningEfforts||[]).map(item=>[item.reasoningEffort,item.description]));
    const priority=(info?.serviceTiers||[]).find(item=>item.id==='priority');
    return {efforts,priority,defaultEffort:info?.defaultReasoningEffort};
  }
  function update(key,model,busy,native,discussion){
    const resolved=model||native?.model||'';
    const savedKey=JSON.stringify([key,resolved]);
    const saved=prefs[savedKey]||{};
    const {efforts,priority,defaultEffort}=details(discussion||catalog.get(resolved));
    const staleEffort=Boolean(saved.effort&&!efforts.has(saved.effort));
    const staleFast=Boolean(saved.fast&&!priority);
    const inheriting=Boolean(native?.model&&(!model||model===native.model));
    const inheritedEffort=inheriting&&native.effort;
    const followingModel=inheriting?catalog.get(native.model)?.label:null;
    const signature=JSON.stringify([Boolean(discussion),model,saved.effort,defaultEffort,inheritedEffort,[...efforts]]);
    if(signature!==previousCatalog){
      previousCatalog=signature;
      effort.replaceChildren(new Option(discussion?'讨论默认 · 低':inheritedEffort?'跟随当前 · '+effortCaption(inheritedEffort):'跟随默认',''));
      if(staleEffort){
        const unavailable=new Option(effortCaption(saved.effort)+' · 暂不可用',saved.effort);
        unavailable.disabled=true;
        effort.add(unavailable);
      }
      for(const [value,description] of efforts){
        const caption=discussion?.controllerEfforts?.includes(value)?
          (value==='persistent'?'持续':effortCaption(value))+' · 主控':effortCaption(value);
        const option=new Option(caption,value);
        option.title=description||'';
        effort.add(option);
      }
    }
    effort.value=saved.effort||'';
    effort.disabled=busy||!resolved||!key||(!efforts.size&&!staleEffort);
    effort.title=efforts.get(saved.effort)||
      (staleEffort?'之前选择的档位已不可用，可改为跟随默认。':
        discussion?'讨论默认低推理，主控默认沿用原聊天。标有「主控」的档位请用主控处理。':
        resolved?(defaultEffort?'模型目录默认：'+effortCaption(defaultEffort):'目录未列出可选推理深度。'):'选择具体模型后查看可用推理深度。');
    fast.setAttribute('aria-pressed',String(Boolean(saved.fast)));
    fast.disabled=busy||!resolved||!key||(!priority&&!staleFast);
    fast.title=staleFast?'此模型当前未提供快速，可点击关闭。':
      priority?(saved.fast?'点击关闭快速，恢复标准速度。':'开启快速。')+' 快速可能增加额度用量。':
        resolved?'此模型未提供可用的快速档。':'选择具体模型后查看是否支持快速。';
    fast.setAttribute('aria-label',saved.fast?'快速已开启，点击切回标准速度':'快速已关闭，开启可能增加额度用量');
    context=savedKey;
    setting=saved;
    availability={followingModel,model:model||(saved.effort||saved.fast?resolved:null),effort:saved.effort||null,speed:saved.fast?'fast':'standard',
      summary:[saved.effort?effortCaption(saved.effort):discussion?'低推理':inheritedEffort?'跟随 '+effortCaption(inheritedEffort):'默认推理',saved.fast?'⚡ 快速':'标准速度'],
      hint:saved.fast?'快速已开启，可能增加额度用量。':'',
      error:staleEffort?'已保存的推理档位暂不可用，请重新选择。':staleFast?'已保存的快速档暂不可用，请关闭快速。':''};
    return availability;
  }
  function updatePreference(changes){
    prefs[context]={...setting,...changes};
    persist();
    onChange();
  }
  effort.addEventListener('change',()=>updatePreference({effort:effort.value||null}));
  fast.addEventListener('click',()=>updatePreference({fast:!setting.fast}));
  return {update,read:()=>({model:availability.model,effort:availability.effort,speed:availability.speed}),
    setCatalog:models=>{catalog=new Map(models.map(model=>[model.id,model]));}};
}
