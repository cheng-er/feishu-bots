import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import * as manager from "../../server/bots/manager-menu.ts";
import {BotOperationsStore} from "../../server/store/bot-operations.ts";

const catalog=[{provider:"codex",label:"Codex",enabled:true,status:"ready",modes:[{id:"auto",label:"Ask"},{id:"full-access",label:"Full"}],models:[{id:"m",label:"Model",isDefault:true,thinkingOptions:[{id:"high",label:"High"}],defaultThinkingOptionId:"high"}]}];

test("B6-15 unavailable setup describes providers rather than obsolete profiles in both languages",async()=>{
 const root=await mkdtemp(join(tmpdir(),"b6-text-"));const store=new BotOperationsStore({root});await store.load();
 try{for(const locale of ["en","zh-CN"] as const){let sent:object|undefined;const w=manager.createManagerMenu({appId:"cli_manager",locale,store,identity:()=>({appId:"cli_manager",openId:"owner",verifiedAt:"time"}),config:async()=>{throw Error("missing");},catalog:async()=>catalog,send:async(_,card)=>{sent=card;return {messageId:"msg",chatId:"private"};},start:async()=>{},cancel:async()=>{}});
 await w.menu({eventKey:"new_bot",operatorOpenId:"owner"});const text=JSON.stringify(sent);assert.doesNotMatch(text,/profile|档位/i);assert.match(text,locale==="en"?/models or working directories/i:/模型或工作目录/);/* P022：文案改说「模型」，不再说「厂商」 */await w.stop();
 }}finally{await store.close();await rm(root,{recursive:true,force:true});}
});

test("B6-17 restart marks interrupted accepted setup for reconciliation without registration",async()=>{
 const root=await mkdtemp(join(tmpdir(),"b6-accepted-"));const store=new BotOperationsStore({root});await store.load();let calls=0;
 await store.update(s=>{s.operations.op={id:"op",managerAppId:"cli_manager",managerOwnerOpenId:"owner",managerVerifiedAt:"time",formMessageId:"msg",formChatId:"private",phase:"starting",name:"Bot",description:"",provider:"codex",model:"m",modeId:"auto",thinkingOptionId:"high",cwd:root};});
 const service=await manager.createSetupService({appId:"cli_manager",locale:"en",store,identity:()=>({appId:"cli_manager",openId:"owner",verifiedAt:"time"}),config:async()=>({directories:{version:1,directories:[]}}),catalog:async()=>catalog,send:async()=>({messageId:"msg",chatId:"private"}),update:async()=>{},secrets:()=>({} as any),registerApp:async()=>{calls++;throw Error("unexpected");}});
 try{const op=store.get().operations.op;assert.equal(op?.phase,"needs_reconciliation");assert.equal(op?.modeId,"auto");assert.equal(op?.thinkingOptionId,"high");assert.equal(calls,0);}
 finally{await service.stop();await store.close();await rm(root,{recursive:true,force:true});}
});

test("B6-18 aborted startup cannot reconcile a queued old generation",async()=>{
 const root=await mkdtemp(join(tmpdir(),"b6-abort-recover-"));const store=new BotOperationsStore({root});await store.load();
 await store.update(s=>{s.operations.op={id:"op",managerAppId:"cli_manager",managerOwnerOpenId:"owner",formMessageId:"msg",phase:"starting",name:"Bot",description:"",provider:"codex",model:"m",cwd:root};});
 const entered=Promise.withResolvers<void>(),gate=Promise.withResolvers<void>(),signal=new AbortController();const original=store.update.bind(store);
 store.update=async mutator=>{entered.resolve();await gate.promise;return original(mutator);};
 const starting=manager.createSetupService({appId:"cli_manager",locale:"en",store,signal:signal.signal,identity:()=>({appId:"cli_manager",openId:"owner",verifiedAt:"time"}),config:async()=>({directories:{version:1,directories:[]}}),catalog:async()=>catalog,send:async()=>({messageId:"msg",chatId:"private"}),update:async()=>{},secrets:()=>({} as any),registerApp:async()=>{throw Error("unexpected");}});
 try{await entered.promise;signal.abort();gate.resolve();await assert.rejects(starting);assert.equal(store.get().operations.op?.phase,"starting");}
 finally{gate.resolve();await store.close();await rm(root,{recursive:true,force:true});}
});

test("B6-11 form draft survives service restart and keeps selected provider",async()=>{
 const root=await mkdtemp(join(tmpdir(),"b6-restart-"));const store=new BotOperationsStore({root});await store.load();
 const ports={appId:"cli_manager",locale:"en" as const,store,identity:()=>({appId:"cli_manager",openId:"owner",verifiedAt:"time"}),config:async()=>({directories:{version:1,directories:[{key:"w",name:"Work",path:root}], autoCreateRoot: root}}),catalog:async()=>catalog,send:async()=>({messageId:"msg",chatId:"private"}),start:async()=>{},cancel:async()=>{},randomId:()=>"id"};
 let w=manager.createManagerMenu(ports);
 const act=(revision:number,formValue:object)=>({operatorOpenId:"owner",chatId:"private",messageId:"msg",value:{action:"new_bot_submit",formId:"id",revision,direction:"next"},formValue});
 try{await w.menu({eventKey:"new_bot",operatorOpenId:"owner"});const step2=await w.action(act(0,{role:"Bot",directoryKey:"w",providerModel:JSON.stringify(["codex","m"])}));assert.match(JSON.stringify(step2.card?.data),/full-access/);await w.stop();await store.close();
 const reopened=new BotOperationsStore({root});await reopened.load();w=manager.createManagerMenu({...ports,store:reopened});
 const back=await w.action({operatorOpenId:"owner",chatId:"private",messageId:"msg",value:{action:"new_bot_submit",formId:"id",revision:1,direction:"back"},formValue:{}});assert.equal(back.card?.type,"raw");assert.match(JSON.stringify(back.card?.data),/Codex/);
 await w.stop();await reopened.close();
 }finally{await w.stop();await store.close();await rm(root,{recursive:true,force:true});}
});

test("B6-12 interrupted validation allows an old callback to reopen selection without creating",async()=>{
 const root=await mkdtemp(join(tmpdir(),"b6-pending-"));let store=new BotOperationsStore({root});await store.load();let n=0,entered!:()=>void,release!:()=>void;const gate=new Promise<void>(r=>{release=r;}),ready=new Promise<void>(r=>{entered=r;});let starts=0;
 const ports={appId:"cli_manager",locale:"en" as const,store,identity:()=>({appId:"cli_manager",openId:"owner",verifiedAt:"time"}),config:async()=>({directories:{version:1,directories:[{key:"w",name:"Work",path:root}], autoCreateRoot: root}}),catalog:async()=>{if(++n>2){entered();await gate;}return catalog;},send:async()=>({messageId:"msg",chatId:"private"}),start:async()=>{starts++;},cancel:async()=>{},randomId:()=>"id"};
 let w=manager.createManagerMenu(ports);const act=(revision:number,formValue:object)=>({operatorOpenId:"owner",chatId:"private",messageId:"msg",value:{action:"new_bot_submit",formId:"id",revision,direction:"next"},formValue});
 try{await w.menu({eventKey:"new_bot",operatorOpenId:"owner"});await w.action(act(0,{role:"Bot",directoryKey:"w",providerModel:JSON.stringify(["codex","m"])}));const final=act(1,{thinkingOptionId:"high",modeId:"auto"});await w.action(final);await ready;const stopping=w.stop();release();await stopping;await store.close();
 store=new BotOperationsStore({root});await store.load();w=manager.createManagerMenu({...ports,store});const result=await w.action(final);assert.equal(result.card?.type,"raw");assert.match(JSON.stringify(result.card?.data),/restart/);assert.equal(starts,0);assert.equal(Object.keys(store.get().operations).length,0);
 }finally{release();await w.stop();await store.close();await rm(root,{recursive:true,force:true});}
});

test("B6-13 failed draft persistence does not advance the form or acknowledge the next screen",async()=>{
 const root=await mkdtemp(join(tmpdir(),"b6-write-"));const store=new BotOperationsStore({root});await store.load();
 const w=manager.createManagerMenu({appId:"cli_manager",locale:"en",store,identity:()=>({appId:"cli_manager",openId:"owner",verifiedAt:"time"}),config:async()=>({directories:{version:1,directories:[{key:"w",name:"Work",path:root}], autoCreateRoot: root}}),catalog:async()=>catalog,send:async()=>({messageId:"msg",chatId:"private"}),start:async()=>{},cancel:async()=>{},randomId:()=>"id"});
 const input={operatorOpenId:"owner",chatId:"private",messageId:"msg",value:{action:"new_bot_submit",formId:"id",revision:0,direction:"next"},formValue:{role:"Bot",directoryKey:"w",providerModel:JSON.stringify(["codex","m"])}};
 try{await w.menu({eventKey:"new_bot",operatorOpenId:"owner"});const original=store.update.bind(store);store.update=async()=>{throw Error("disk failed");};
 await assert.rejects(w.action(input),/disk failed/);assert.equal(store.get().wizardForms?.id.step,1);
 store.update=original;const response=await w.action(input);assert.equal(response.card?.type,"raw");assert.match(JSON.stringify(response.card?.data),/full-access/);
 }finally{await w.stop();await store.close();await rm(root,{recursive:true,force:true});}
});

test("B6-10 submitting withdraws the original form buttons while validation is pending",async()=>{
 const root=await mkdtemp(join(tmpdir(),"b6-withdraw-"));const store=new BotOperationsStore({root});await store.load();let count=0,release!:()=>void;const gate=new Promise<void>(r=>{release=r;});
 const w=manager.createManagerMenu({appId:"cli_manager",locale:"en",store,identity:()=>({appId:"cli_manager",openId:"owner",verifiedAt:"time"}),config:async()=>({directories:{version:1,directories:[{key:"w",name:"Work",path:root}], autoCreateRoot: root}}),catalog:async()=>{if(++count>2)await gate;return catalog;},send:async()=>({messageId:"msg",chatId:"private"}),start:async()=>{},cancel:async()=>{},randomId:()=>"id"});
 try {await w.menu({eventKey:"new_bot",operatorOpenId:"owner"});const act=(revision:number,formValue:object)=>({operatorOpenId:"owner",chatId:"private",messageId:"msg",value:{action:"new_bot_submit",formId:"id",revision,direction:"next"},formValue});
 await w.action(act(0,{role:"Bot",directoryKey:"w",providerModel:JSON.stringify(["codex","m"])}));const response=await w.action(act(1,{thinkingOptionId:"high",modeId:"auto"}));
 assert.equal(response.card?.type,"raw");assert.doesNotMatch(JSON.stringify(response.card?.data),/new_bot_submit|callback/);assert.equal(Object.keys(store.get().operations).length,0);
 }finally{release();await w.stop();await store.close();await rm(root,{recursive:true,force:true});}
});

test("B6-06 two steps update the same card and validate live before accepting",async()=>{
  const root=await mkdtemp(join(tmpdir(),"b6-wizard-"));const store=new BotOperationsStore({root});await store.load();
  let source:any=catalog, calls=0;let sent:any[]=[];let started=0;let release!:()=>void;const gate=new Promise<void>(r=>{release=r;});
  const wizard=(manager as Record<string,any>).createManagerMenu({appId:"cli_manager",locale:"en",store,
    identity:()=>({appId:"cli_manager",openId:"owner",verifiedAt:"time"}),config:async()=>({directories:{version:1,directories:[{key:"w",name:"Work",path:root}], autoCreateRoot: root}}),
    catalog:async()=>{calls++; if(calls>2) await gate; return source;},send:async(_:string,card:any)=>{sent.push(card);return {messageId:`msg${sent.length}`,chatId:"private"};},
    start:async()=>{started++;},cancel:async()=>{},randomId:()=>"id"});
  try {
    await wizard.menu({eventKey:"new_bot",operatorOpenId:"owner"});assert.equal(sent.length,1);
    const act=(revision:number,formValue:any,direction="next")=>({operatorOpenId:"owner",chatId:"private",messageId:"msg1",value:{action:"new_bot_submit",formId:"id",revision,direction},formValue});
    const two=await wizard.action(act(0,{role:"Bot",directoryKey:"w",providerModel:JSON.stringify(["codex","m"])}));assert.equal(two.card.type,"raw");assert.match(JSON.stringify(two.card.data),/full-access/);
    assert.equal((await wizard.action(act(0,{role:"Bot",directoryKey:"w",providerModel:JSON.stringify(["codex","m"])}))).toast.type,"error");
    const response=await wizard.action(act(1,{thinkingOptionId:"high",modeId:"auto"}));assert.equal(response.toast.type,"info");
    assert.equal(Object.keys(store.get().operations).length,0);assert.equal(started,0);
    source=[];release();
    for(let i=0;i<100&&sent.length<2;i++) await new Promise(r=>setTimeout(r,10));
    assert.equal(sent.length,2);assert.match(JSON.stringify(sent[1]),/new_bot_submit/);assert.equal(started,0);assert.equal(Object.keys(store.get().operations).length,0);
    assert.ok(calls>=2);
  }finally{release();await wizard.stop?.();await store.close();await rm(root,{recursive:true,force:true});}
});

test("B6-07 previous step, valid submission, durable selection and no duplicate registration",async()=>{
  const root=await mkdtemp(join(tmpdir(),"b6-success-"));const store=new BotOperationsStore({root});await store.load();
  let sent:any[]=[];let started=0;const wizard=(manager as Record<string,any>).createManagerMenu({appId:"cli_manager",locale:"en",store,
    identity:()=>({appId:"cli_manager",openId:"owner",verifiedAt:"time"}),config:async()=>({directories:{version:1,directories:[{key:"w",name:"Work",path:root}], autoCreateRoot: root}}),catalog:async()=>catalog,
    send:async(_:string,card:any)=>{sent.push(card);return {messageId:"msg",chatId:"private"};},start:async()=>{started++;},cancel:async()=>{},randomId:()=>"id"});
  try{
    await wizard.menu({eventKey:"new_bot",operatorOpenId:"owner"});
    const act=(revision:number,formValue:any,direction="next")=>({operatorOpenId:"owner",chatId:"private",messageId:"msg",value:{action:"new_bot_submit",formId:"id",revision,direction},formValue});
    assert.equal((await wizard.action(act(0,{role:"Bot",directoryKey:"w",providerModel:JSON.stringify(["codex","m"])}))).card.type,"raw");
    assert.equal((await wizard.action(act(1,{},"back"))).card.type,"raw");
    assert.equal((await wizard.action(act(2,{role:"Bot",directoryKey:"w",providerModel:JSON.stringify(["codex","m"])}))).card.type,"raw");
    assert.equal((await wizard.action(act(3,{thinkingOptionId:"high",modeId:"full-access"}))).toast.type,"info");
    for(let i=0;i<100&&started===0;i++) await new Promise(r=>setTimeout(r,10));
    assert.equal(started,1);const op=store.get().operations.id;
    assert.equal(op.provider,"codex");assert.equal(op.model,"m");assert.equal(op.thinkingOptionId,"high");assert.equal(op.modeId,"full-access");
    assert.equal((await wizard.action(act(3,{thinkingOptionId:"high",modeId:"full-access"}))).toast.type,"info");assert.equal(started,1);
  } finally{await wizard.stop();await store.close();await rm(root,{recursive:true,force:true});}
});

test("B6-08 stop aborts a stalled catalog read and ignores a late result",async()=>{
 const root=await mkdtemp(join(tmpdir(),"b6-stop-"));const store=new BotOperationsStore({root});await store.load();let release!:()=>void,started!:()=>void;const gate=new Promise<void>(r=>{release=r;}),entered=new Promise<void>(r=>{started=r;});let sent=0;
 const wizard=await (manager as Record<string,any>).createSetupService({appId:"cli_manager",locale:"en",store,identity:()=>({appId:"cli_manager",openId:"owner",verifiedAt:"time"}),config:async()=>({directories:{version:1,directories:[{key:"w",name:"Work",path:root}], autoCreateRoot: root}}),catalog:async()=>{started();await gate;return catalog;},send:async()=>{sent++;return {messageId:"msg",chatId:"private"};},update:async()=>{},secrets:()=>({}),registerApp:async()=>{throw Error("unexpected");}});
 try {const opening=wizard.menu({eventKey:"new_bot",operatorOpenId:"owner"});await entered;await Promise.race([wizard.stop(),new Promise((_,reject)=>setTimeout(()=>reject(Error("stop blocked")),500))]);release();await opening;assert.equal(sent,0);}
 finally{release();await store.close();await rm(root,{recursive:true,force:true});}
});
test("B6-09 duplicate final clicks while live revalidation is blocked receive the same acknowledgement",async()=>{
 const root=await mkdtemp(join(tmpdir(),"b6-replay-"));const store=new BotOperationsStore({root});await store.load();let n=0,release!:()=>void;const gate=new Promise<void>(r=>{release=r;});let starts=0;
 const w=(manager as Record<string,any>).createManagerMenu({appId:"cli_manager",locale:"en",store,identity:()=>({appId:"cli_manager",openId:"owner",verifiedAt:"time"}),config:async()=>({directories:{version:1,directories:[{key:"w",name:"Work",path:root}], autoCreateRoot: root}}),catalog:async()=>{if(++n>2)await gate;return catalog;},send:async()=>({messageId:"msg",chatId:"private"}),start:async()=>{starts++;},cancel:async()=>{},randomId:()=>"id"});
 try{await w.menu({eventKey:"new_bot",operatorOpenId:"owner"});const action=(revision:number,formValue:any)=>({operatorOpenId:"owner",chatId:"private",messageId:"msg",value:{action:"new_bot_submit",formId:"id",revision,direction:"next"},formValue});
 await w.action(action(0,{role:"Bot",directoryKey:"w",providerModel:JSON.stringify(["codex","m"])}));const a=action(1,{thinkingOptionId:"high",modeId:"auto"});
 const [first,second]=await Promise.all([w.action(a),w.action(a)]);assert.equal(first.toast.type,"info");assert.equal(second.toast.type,"info");release();for(let i=0;i<100&&!starts;i++)await new Promise(r=>setTimeout(r,10));assert.equal(starts,1);
 }finally{release();await w.stop();await store.close();await rm(root,{recursive:true,force:true});}
});
