import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';

const src=await readFile(new URL('./site/workspace-store.js',import.meta.url));
const {workspaceStore}=await import('data:text/javascript;base64,'+src.toString('base64'));

function fixture(options={}){
  const replies=[],label={},warning={hidden:true,querySelector:()=>label};
  const retry={addEventListener:(name,handler)=>{retry[name]=handler;}},notice={hidden:true};
  const preferences={postMessage:text=>new Promise((resolve,reject)=>replies.push({text,resolve,reject}))};
  globalThis.window={workspacePreferences:{},webkit:{messageHandlers:{preferences}},...options};
  globalThis.document={getElementById:id=>({'save-warning':warning,'save-retry':retry})[id],
    querySelectorAll:()=>[notice],querySelector:()=>null};
  const store=workspaceStore('synthetic');
  function save(text){
    store.settings.drafts={item:text};
    return store.persist();
  }
  const close=()=>window.workspaceCloseStatus();
  return {store,replies,warning,notice,label,retry,save,close};
}

test('a late success cannot clear the warning for a more recent rejected save',async()=>{
  const {replies,warning,notice,label,save,close}=fixture();
  const early=save('第一份'),recent=save('第二份');
  replies[1].resolve('too-large');
  assert.equal(await recent,false);
  replies[0].resolve('saved');
  assert.equal(await early,true);
  assert.match(label.textContent,/16 MiB/);
  assert.equal(warning.hidden,false);
  assert.equal(notice.hidden,false);
  assert.equal(await close(),'too-large');
});

test('quit waits for the newest pending snapshot and does not add a save',async()=>{
  const {replies,warning,save,close}=fixture();
  const first=save('A');
  let done=false;
  const pending=close().then(status=>{done=true;return status;});
  const second=save('B');
  replies[0].resolve('saved');
  assert.equal(await first,true);
  await Promise.resolve();
  assert.equal(done,false);
  replies[1].reject(new Error('disk unavailable'));
  assert.equal(await second,false);
  assert.equal(await pending,'unavailable');
  assert.equal(replies.length,2);
  assert.equal(warning.hidden,false);
});

test('a late rejection cannot undo the latest acknowledged edit',async()=>{
  const {replies,warning,save,close}=fixture();
  const early=save('旧稿'),last=save('末次修改 🪴');
  assert.equal(JSON.parse(replies[1].text).drafts.item,'末次修改 🪴');
  replies[1].resolve('saved');
  assert.equal(await last,true);
  replies[0].resolve('unavailable');
  assert.equal(await early,false);
  assert.equal(await close(),'saved');
  assert.equal(warning.hidden,true);
});

test('manual retry persists the current data and clears both notices only after the acknowledgment',async()=>{
  const {store,replies,warning,notice,retry,save,close}=fixture();
  const first=save('临时稿');
  replies[0].reject(new Error('disk unavailable'));
  assert.equal(await first,false);
  store.settings.drafts.item='重试前又编辑了';
  const pending=retry.click();
  assert.equal(JSON.parse(replies[1].text).drafts.item,'重试前又编辑了');
  assert.equal(notice.hidden,false);
  replies[1].resolve('saved');
  assert.equal(await pending,true);
  assert.equal(await close(),'saved');
  assert.equal(notice.hidden,true);
  assert.equal(warning.hidden,true);
});

test('an unreadable original stays untouched, and a newly entered draft blocks quit',async()=>{
  const {replies,warning,retry,save,close}=fixture({workspacePreferencesReadable:false});
  assert.equal(retry.hidden,true);
  assert.equal(warning.hidden,false);
  assert.equal(await close(),'saved');
  assert.equal(await save('不能覆盖原件'),false);
  assert.equal(await close(),'unreadable');
  assert.equal(replies.length,0);
});
