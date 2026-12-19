const draft=document.getElementById('draft');
let previousWidth=0,previousValue;

export function fitComposerDraft(){
  const width=draft.clientWidth;
  if(!width||width===previousWidth&&draft.value===previousValue)return;
  previousWidth=width;
  previousValue=draft.value;
  const scrollTop=draft.scrollTop;
  draft.style.flex='none';
  draft.style.blockSize='0px';
  const measured=draft.scrollHeight+'px';
  draft.style.blockSize=measured;
  draft.style.setProperty('--draft-content',measured);
  draft.style.removeProperty('flex');
  draft.scrollTop=scrollTop;
}

new ResizeObserver(fitComposerDraft).observe(draft);
