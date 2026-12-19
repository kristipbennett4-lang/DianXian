import {icon} from './ui-icons.js';

for(const element of document.querySelectorAll('[data-icon]')){
  const graphic=icon(element.dataset.icon);
  if(graphic)element.prepend(graphic);
}
