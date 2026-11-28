import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";
import { createManagerMenu } from "../../server/bots/manager-menu.ts";
const verifiedAt="2026-01-01T00:00:00Z";
const catalog=[{provider:"codex",label:"Codex",enabled:true,status:"ready",modes:[{id:"auto",label:"Auto"}],models:[{id:"model",label:"Model",thinkingOptions:[]}]}];
const event=(revision:number,formValue:unknown,extra:Record<string,unknown>={})=>({operatorOpenId:"owner",chatId:"private",messageId:"msg",value:{action:"new_bot_submit",formId:"id",revision,direction:"next"},formValue,...extra});
const first=event(0,{role:"Bot",directoryKey:"work",providerModel:JSON.stringify(["codex","model"])});
const second=event(1,{modeId:"auto"});
async function fixture(){const root=await mkdtemp(join(tmpdir(),"b4-wizard-")),store=new BotOperationsStore({root});await store.load();return {root,store,close:async()=>{await store.close();await rm(root,{recursive:true,force:true});}};}

test("B4-01 authenticated menu and form accept once while registration blocks",async()=>{
 const f=await fixture();let calls=0,sent=0,release!:()=>void;const gate=new Promise<void>(r=>{release=r;});
 const menu=createManagerMenu({appId:"cli_manager",locale:"en",store:f.store,identity:()=>({appId:"cli_manager",openId:"owner",verifiedAt}),config:async()=>({directories:{version:1,directories:[{key:"work",name:"W",path:f.root}], autoCreateRoot: f.root}}),catalog:async()=>catalog,
  send:async()=>{sent++;return {messageId:"msg",chatId:"private"};},start:async()=>{calls++;await gate;},cancel:async()=>{},randomId:()=>"id"});
 try{await menu.menu({eventKey:"new_bot",operatorOpenId:"other"});assert.equal(sent,0);await menu.menu({eventKey:"new_bot",operatorOpenId:"owner"});assert.equal(sent,1);
  assert.equal((await menu.action({...first,chatId:"group"})).toast?.type,"error");assert.equal((await menu.action({...first,operatorOpenId:"other"})).toast?.type,"error");assert.equal((await menu.action({...first,messageId:"old"})).toast?.type,"error");
  assert.equal((await menu.action(first)).card?.type,"raw");const [a,b]=await Promise.all([menu.action(second),menu.action(second)]);assert.equal(a.toast?.type,"info");assert.equal(b.toast?.type,"info");
  for(let i=0;i<100&&!calls;i++)await new Promise(r=>setTimeout(r,10));assert.equal(calls,1);assert.equal(Object.keys(f.store.get().operations).length,1);
 }finally{release();await menu.stop();await f.close();}
});

// P024: the wizard has no folder choice any more, so a tampered directoryKey is ignored: the draft uses the auto folder.
test("B6-返工1-05 tampered directory is ignored and never reaches the operation",async()=>{
 const f=await fixture();let starts=0;const menu=createManagerMenu({appId:"cli_manager",locale:"en",store:f.store,identity:()=>({appId:"cli_manager",openId:"owner",verifiedAt}),config:async()=>({directories:{version:1,directories:[{key:"work",name:"W",path:f.root}], autoCreateRoot: f.root}}),catalog:async()=>catalog,send:async()=>({messageId:"msg",chatId:"private"}),start:async()=>{starts++;},cancel:async()=>{},randomId:()=>"id"});
 try{await menu.menu({eventKey:"new_bot",operatorOpenId:"owner"});const response=await menu.action(event(0,{role:"Bot",directoryKey:"/tampered",providerModel:JSON.stringify(["codex","model"])}));assert.doesNotMatch(JSON.stringify(response.card?.data),/tampered/);assert.equal(f.store.get().wizardForms?.id?.draft.directoryKey,"__auto__");assert.equal(starts,0);assert.deepEqual(Object.keys(f.store.get().operations),[]);}
 finally{await menu.stop();await f.close();}
});

test("B4-05 accepted operation records private chat for authenticated replay",async()=>{
 const f=await fixture();let started=0;const ports={appId:"cli_manager",locale:"en" as const,store:f.store,identity:()=>({appId:"cli_manager",openId:"owner",verifiedAt}),config:async()=>({directories:{version:1,directories:[{key:"work",name:"W",path:f.root}], autoCreateRoot: f.root}}),catalog:async()=>catalog,send:async()=>({messageId:"msg",chatId:"private"}),start:async()=>{started++;},cancel:async()=>{},randomId:()=>"id"};
 const menu=createManagerMenu(ports);try{await menu.menu({eventKey:"new_bot",operatorOpenId:"owner"});await menu.action(first);await menu.action(second);for(let i=0;i<100&&!started;i++)await new Promise(r=>setTimeout(r,10));
 assert.equal(f.store.get().operations.id.formChatId,"private");assert.equal(f.store.get().operations.id.directoryKey,"__auto__");/* P024：一律自动新建目录 */const restart=createManagerMenu(ports);assert.equal((await restart.action(second)).toast?.type,"info");assert.equal((await restart.action({...second,chatId:"group"})).toast?.type,"error");await restart.stop();
 }finally{await menu.stop();await f.close();}
});

test("B4-07 cancel checks private chat, manager identity and original confirmation message",async()=>{
 const f=await fixture();let calls=0;try{await f.store.update(d=>{d.operations.op={id:"op",managerAppId:"cli_manager",managerOwnerOpenId:"owner",managerVerifiedAt:verifiedAt,formMessageId:"form",formChatId:"private",confirmationMessageId:"confirm",phase:"awaiting_confirmation",name:"Bot",description:"",provider:"codex",model:"model",cwd:f.root};});
 const menu=createManagerMenu({appId:"cli_manager",locale:"en",store:f.store,identity:()=>({appId:"cli_manager",openId:"owner",verifiedAt}),config:async()=>({directories:{}}),catalog:async()=>[],send:async()=>({messageId:"unused",chatId:"private"}),start:async()=>{},cancel:async()=>{calls++;}});
 const a={operatorOpenId:"owner",chatId:"private",messageId:"confirm",value:{action:"new_bot_cancel",operationId:"op"}};
 assert.equal((await menu.action({...a,chatId:"group"})).toast?.type,"error");assert.equal((await menu.action({...a,messageId:"wrong"})).toast?.type,"error");assert.equal((await menu.action({...a,operatorOpenId:"other"})).toast?.type,"error");assert.equal(calls,0);assert.equal((await menu.action(a)).toast?.type,"info");assert.equal(calls,1);await menu.stop();
 }finally{await f.close();}
});

test("B4-10 old form cannot be submitted after owner identity generation changes",async()=>{
 const f=await fixture();let at=verifiedAt,sent=0;const menu=createManagerMenu({appId:"cli_manager",locale:"en",store:f.store,identity:()=>({appId:"cli_manager",openId:"owner",verifiedAt:at}),config:async()=>({directories:{version:1,directories:[{key:"work",name:"W",path:f.root}], autoCreateRoot: f.root}}),catalog:async()=>catalog,send:async()=>{sent++;return {messageId:"msg",chatId:"private"};},start:async()=>{},cancel:async()=>{},randomId:()=>"id"});
 try{await menu.menu({eventKey:"new_bot",operatorOpenId:"owner"});at="2026-01-02T00:00:00Z";assert.equal((await menu.action(first)).toast?.type,"error");assert.equal(sent,1);assert.equal(Object.keys(f.store.get().operations).length,0);}finally{await menu.stop();await f.close();}
});

test("B4-14 missing setup options send an explicit failure card to the verified owner",async()=>{
 const f=await fixture();const sent:object[]=[];const menu=createManagerMenu({appId:"cli_manager",locale:"en",store:f.store,identity:()=>({appId:"cli_manager",openId:"owner",verifiedAt}),config:async()=>{throw Error("missing");},catalog:async()=>catalog,send:async(_,card)=>{sent.push(card);return {messageId:"msg",chatId:"private"};},start:async()=>{},cancel:async()=>{}});
 try{await menu.menu({eventKey:"new_bot",operatorOpenId:"owner"});assert.match(JSON.stringify(sent),/Can’t create bots right now/);/* P022：读不到配置卡标题 */assert.equal(Object.keys(f.store.get().operations).length,0);}finally{await menu.stop();await f.close();}
});
