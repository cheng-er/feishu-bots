import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";
import { createSetupService } from "../../server/bots/manager-menu.ts";
const at="2026-01-01T00:00:00Z";
const catalog=[{provider:"codex",label:"Codex",enabled:true,status:"ready",modes:[{id:"auto",label:"Auto"}],models:[{id:"model",label:"Model",thinkingOptions:[]}]}];
async function select(service:any,msg:string,key:string){const a=(revision:number,formValue:unknown)=>({operatorOpenId:"owner",chatId:"private",messageId:msg,value:{action:"new_bot_submit",formId:"id",revision,direction:"next"},formValue});
 assert.equal((await service.action(a(0,{role:"Bot",directoryKey:key,providerModel:JSON.stringify(["codex","model"])}))).card.type,"raw");return service.action(a(1,{modeId:"auto"}));}

test("B4-08 menu to SDK sends confirmation and stores returned credentials once",async()=>{
 const root=await mkdtemp(join(tmpdir(),"b4-service-")),store=new BotOperationsStore({root});await store.load();let finish!:(v:any)=>void,calls=0,credential:any;const gate=new Promise(r=>{finish=r;}),sent:any[]=[],patched:any[]=[];
 const svc=await createSetupService({appId:"cli_manager",locale:"en",store,identity:()=>({appId:"cli_manager",openId:"owner",verifiedAt:at}),config:async()=>({directories:{version:1,directories:[{key:"work",name:"W",path:root}], autoCreateRoot: root}}),catalog:async()=>catalog,
 send:async(_,card)=>{sent.push(card);return {messageId:`msg${sent.length}`,chatId:"private"};},update:async(id,card)=>{patched.push({id,card});},secrets:()=>({read:async()=>null,write:async v=>{credential=v;}}),registerApp:async options=>{calls++;await options.onQRCodeReady({url:"https://example.test/setup",expireIn:60});return await gate as any;},randomId:()=>"id"});
 try{await svc.menu({eventKey:"new_bot",operatorOpenId:"owner"});assert.equal((await select(svc,"msg1","work")).toast.type,"info");for(let i=0;i<100&&store.get().operations.id?.confirmationMessageId!=="msg1";i++)await delay(10);
 assert.equal(sent.length,1);assert.equal(calls,1);assert.equal(store.get().operations.id.confirmationMessageId,"msg1");assert.equal(patched[0].id,"msg1");finish({client_id:"cli_created",client_secret:"fixture-secret",user_info:{open_id:"creator"}});
 for(let i=0;i<100&&store.get().operations.id.phase!=="verifying_owner";i++)await delay(10);assert.equal(store.get().operations.id.phase,"verifying_owner");assert.deepEqual(credential,{appId:"cli_created",appSecret:"fixture-secret"});for(let i=0;i<100&&patched.length<2;i++)await delay(10);assert.equal(patched[1].id,"msg1");
 }finally{finish({client_id:"cli_created",client_secret:"fixture-secret",user_info:{open_id:"creator"}});await svc.stop();await store.close();await rm(root,{recursive:true,force:true});}
});

test("B4-12 restart retries a failed withdrawal for a closed confirmation",async()=>{
 const root=await mkdtemp(join(tmpdir(),"b4-withdraw-")),store=new BotOperationsStore({root});await store.load();await store.update(d=>{d.operations.op={id:"op",managerAppId:"cli_manager",managerOwnerOpenId:"owner",managerVerifiedAt:at,formMessageId:"form",formChatId:"private",confirmationMessageId:"confirm",confirmationClosedReason:"cancelled",phase:"needs_reconciliation",name:"Bot",description:"",provider:"codex",model:"model",cwd:root};});let attempts=0;
 const svc=await createSetupService({appId:"cli_manager",locale:"en",store,identity:()=>({appId:"cli_manager",openId:"owner",verifiedAt:at}),config:async()=>({directories:{}}),catalog:async()=>catalog,send:async()=>({messageId:"unused",chatId:"private"}),update:async()=>{attempts++;if(attempts===1)throw Error("temporary");},secrets:()=>({read:async()=>null,write:async()=>{}}),registerApp:async()=>{throw Error("must not register");},sweepIntervalMs:10});
 try{for(let i=0;i<200&&attempts<2;i++)await delay(10);assert.equal(attempts,2);await delay(40);assert.equal(attempts,2);assert.equal(store.get().operations.op.phase,"needs_reconciliation");}finally{await svc.stop();await store.close();await rm(root,{recursive:true,force:true});}
});

test("B4-15 confirmation is withheld when the owner's verification generation changes",async()=>{
 const root=await mkdtemp(join(tmpdir(),"b4-identity-")),store=new BotOperationsStore({root});await store.load();let verifiedAt=at,sent=0,release!:()=>void,entered!:()=>void;const gate=new Promise<void>(r=>{release=r;}),sdkEntered=new Promise<void>(r=>{entered=r;});
 const svc=await createSetupService({appId:"cli_manager",locale:"en",store,identity:()=>({appId:"cli_manager",openId:"owner",verifiedAt}),config:async()=>({directories:{version:1,directories:[{key:"w",name:"W",path:root}], autoCreateRoot: root}}),catalog:async()=>catalog,send:async()=>({messageId:`msg${++sent}`,chatId:"private"}),update:async()=>{},secrets:()=>({read:async()=>null,write:async()=>{}}),registerApp:async options=>{entered();await gate;await options.onQRCodeReady({url:"https://example.test/confirm",expireIn:60});throw Error("pending");},randomId:()=>"id"});
 try{await svc.menu({eventKey:"new_bot",operatorOpenId:"owner"});assert.equal((await select(svc,"msg1","w")).toast.type,"info");await sdkEntered;verifiedAt="2026-01-02T00:00:00Z";release();for(let i=0;i<100&&store.get().operations.id.phase!=="needs_reconciliation";i++)await delay(10);await delay(50);assert.equal(sent,1);assert.equal(store.get().operations.id.phase,"needs_reconciliation");}
 finally{release();await svc.stop();await store.close();await rm(root,{recursive:true,force:true});}
});
