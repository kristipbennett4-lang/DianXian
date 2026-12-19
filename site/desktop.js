// Top-level desktop commands never submit messages or replace a sheet's focus.
export function wireDesktop(settings,persist) {
  const $=id=>document.getElementById(id);
  const frame=document.querySelector('.frame'), sidebar=$('workspace-sidebar'), toggle=$('sidebar-toggle');
  const search=$('sidebar-query'), searchToggle=$('sidebar-search-toggle');
  const guide=$('guide');
  for(const button of guide.querySelectorAll('[data-guide-action]')){
    button.addEventListener('click',()=>{
      guide.close();
      const detail=button.dataset.guideAction;
      if(detail==='find')$('find-chat').click();
      else window.dispatchEvent(new CustomEvent('workspace-command',{detail}));
    });
  }
  function showSidebar(open, save=true) {
    if(!open&&sidebar.contains(document.activeElement))toggle.focus({preventScroll:true});
    sidebar.hidden=!open;
    frame.classList.toggle('sidebar-collapsed',!open);
    toggle.setAttribute('aria-expanded',String(open));
    const label=open?'收起侧边栏':'显示侧边栏';
    toggle.setAttribute('aria-label',label);
    toggle.title=label+'（⌘\\）';
    if(save){
      settings.sidebarCollapsed=!open;
      persist();
    }
  }
  showSidebar(settings.sidebarCollapsed!==true,false);
  toggle.addEventListener('click',()=>showSidebar(sidebar.hidden));
  search.addEventListener('keydown',event=>{
    if(event.key==='Escape'&&!event.isComposing){
      event.preventDefault();
      searchToggle.click();
      searchToggle.focus({preventScroll:true});
    }
  });
  for(const id of ['chat-mode','project-mode','map-mode']){
    $(id).addEventListener('click',()=>{
      settings.desktopMode=id.split('-')[0];settings.projectViewVersion=1;
      persist();
    });
  }
  window.addEventListener('workspace-command',({detail:action})=>{
    if(frame.inert||document.querySelector('dialog[open]')||document.documentElement.matches('[data-dot-press],[data-sidebar-dragging],[data-resizing-panes]'))return;
    if(action==='guide'){
      guide.querySelector('[data-guide-action=find]').disabled=$('find-chat').hidden||$('find-chat').disabled;
      guide.querySelector('[data-guide-action=map-mode]').disabled=$('map-mode').disabled;
      guide.querySelector('[data-guide-action=project-mode]').disabled=$('project-mode').disabled;
      guide.showModal();
      guide.querySelector('.guide-columns').scrollTop=0;
    }else if(action==='search'){
      if(sidebar.hidden)showSidebar(true);
      if($('sidebar-search').hidden)searchToggle.click();
      search.focus();
      search.select();
    }else if(action==='new'){
      const button=document.querySelector('[data-nav-key="new"]');
      if(button?.disabled) {
        if(sidebar.hidden)showSidebar(true);
        $('status').textContent='请先选择一个可以新建聊天的本机项目。';
      }else button?.click();
    }else if(['chat-mode','project-mode','map-mode','refresh','sidebar-toggle'].includes(action)){
      $(action).click();
    }
  });
}
