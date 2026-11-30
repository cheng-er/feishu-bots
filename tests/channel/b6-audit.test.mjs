import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createManagerMenu } from "../../server/bots/manager-menu.ts";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";

const fixtureCatalog = [
  {provider:"codex",label:"Codex",enabled:true,status:"ready",modes:[{id:"auto",label:"Auto"}],models:[{id:"custom1",label:"Custom",thinkingOptions:[]},{id:"custom2",label:"Chosen by host",isDefault:true,thinkingOptions:[]}]},
  {provider:"grok",label:"Grok",enabled:true,status:"available",models:[{id:"grok1",label:"Grok Model"}],modes:[]},
];

async function fixture(t) {
  const root=await mkdtemp(join(tmpdir(),"b6-audit-"));
  const store=new BotOperationsStore({root}); await store.load();
  let sequence=0;
  const f={
    store, root, current:0, providers:fixtureCatalog, latestGate:null,
    stamp:"owner-generation-1", started:[], sent:[], updates:[], reads:0,
    directories:{version:1,directories:[{key:"w",name:"Work",path:root}], autoCreateRoot: root},
  };
  const wizard=createManagerMenu({
    appId:"cli_manager",locale:"en",store,
    identity:()=>({appId:"cli_manager",openId:"owner",verifiedAt:f.stamp}),
    config:async()=>({directories:f.directories}),
    catalog:async()=>{f.reads++; if(f.latestGate) await f.latestGate; return f.providers;},
    send:async(_owner,card)=>{f.sent.push(card);return {messageId:"msg"+f.sent.length,chatId:"private"};},
    update:async(messageId,card)=>{f.updates.push({messageId,card});},
    start:async id=>f.started.push(id), cancel:async()=>{},
    randomId:()=> "id"+(++sequence), now:()=>f.current,
  });
  t.after(async()=>{await wizard.stop(); await store.close(); await rm(root,{recursive:true,force:true});});
  const act=(revision,formValue={},direction="next",messageId="msg1")=>wizard.action({
    operatorOpenId:"owner",chatId:"private",messageId,
    value:{action:"new_bot_submit",formId:"id1",revision,direction},formValue,
  });
  await wizard.menu({eventKey:"new_bot",operatorOpenId:"owner"});
  return {...f,state:f,act,expireForms:()=>wizard.expireForms(),async drain(){await new Promise(r=>setTimeout(r,100));}};
}

test("AUD-02 model default is isDefault and Grok does not require thinking or permissions",async t=>{
  const f=await fixture(t);
  const pm=f.sent[0].body.elements.find(item=>item.name==="providerModel");
  assert.equal(pm.initial_option,JSON.stringify(["codex","custom2"]));
  const second=await f.act(0,{role:"Bot",directoryKey:"w",providerModel:JSON.stringify(["grok","grok1"])});
  const elements=second.card.data.body.elements.find(item=>item.tag==="form").elements;
  assert.equal(elements.some(item=>item.tag==="select_static"&&item.name==="modeId"),false);
  assert.equal(elements.some(item=>item.tag==="select_static"&&item.name==="thinkingOptionId"),false);
  const fields=elements.filter(item=>item.tag==="column_set").at(-1).columns.flatMap(c=>c.elements).map(item=>item.name);
  assert.deepEqual(fields,["create"]);
  assert.equal((await f.act(1,{})).toast.type,"info");
  await f.drain();
  assert.equal(f.started.length,1);
  const operation=f.store.get().operations.id2;
  assert.equal(operation.provider,"grok");
  assert.equal(operation.model,"grok1");
  assert.equal(operation.modeId,undefined);
  assert.equal(operation.thinkingOptionId,undefined);
});

test("AUD-03 intermediate step rejects a model removed after opening",async t=>{
  const f=await fixture(t);
  f.state.providers=[{...fixtureCatalog[0],models:[fixtureCatalog[0].models[1]]},fixtureCatalog[1]];
  const response=await f.act(0,{role:"Bot",directoryKey:"w",providerModel:JSON.stringify(["codex","custom1"])});
  assert.equal(Object.keys(f.store.get().operations).length,0);
  assert.match(JSON.stringify(response.card?.data),/"direction":"restart"/);
});

test("B6-返工1-03 new unshown model cannot be forged into an old step",async t=>{
 const f=await fixture(t);
 f.state.providers=[{...fixtureCatalog[0],models:[...fixtureCatalog[0].models,{id:"new-model",label:"New",thinkingOptions:[]}]},fixtureCatalog[1]];
 const response=await f.act(0,{role:"Bot",directoryKey:"w",providerModel:JSON.stringify(["codex","new-model"])});assert.match(JSON.stringify(response.card?.data),/restart/);
 assert.deepEqual(Object.keys(f.store.get().operations),[]);assert.equal(f.started.length,0);
});

test("AUD-04 final validation cannot accept after crossing expiry",async t=>{
  const f=await fixture(t);
  await f.act(0,{role:"Bot",directoryKey:"w",providerModel:JSON.stringify(["codex","custom2"])});
  const gate=Promise.withResolvers();
  f.state.latestGate=gate.promise;
  f.state.current=30*60_000-1;
  try {
    assert.equal((await f.act(1,{modeId:"auto"})).toast.type,"info");
    f.state.current++;
  } finally { gate.resolve(); }
  await f.drain();
  assert.deepEqual({operations:Object.keys(f.store.get().operations),starts:f.started},{operations:[],starts:[]});
});

test("AUD-05 expired form replaces original buttons and repeated delivery stays closed",async t=>{
  const f=await fixture(t);
  f.state.current=30*60_000;
  const fields={role:"Bot",directoryKey:"w",provider:"codex"};
  const first=await f.act(0,fields);
  const replay=await f.act(0,fields);
  assert.equal(Object.keys(f.store.get().operations).length,0);
  assert.equal(first.card?.type,"raw");
  assert.doesNotMatch(JSON.stringify(first.card?.data),/callback/);
  assert.deepEqual(replay.card,first.card);
});

test("B6-返工1-04 idle expiry persists closure and patches original message once",async t=>{
  const f=await fixture(t);f.state.current=30*60_000;
  await f.expireForms();await f.expireForms();
  assert.equal(f.updates.length,1);assert.equal(f.updates[0].messageId,"msg1");
  assert.doesNotMatch(JSON.stringify(f.updates[0].card),/callback/);
  assert.equal(f.store.get().wizardForms.id1.closed,true);
  assert.equal(f.store.get().wizardForms.id1.withdrawn,true);
});

test("B6-返工1-04b failed withdrawal remains closed and retries original message",async t=>{
  const root=await mkdtemp(join(tmpdir(),"b6-withdraw-retry-"));const store=new BotOperationsStore({root});await store.load();let now=0,attempts=0,failed=true;
  const ports={appId:"cli_manager",locale:"en",store,now:()=>now,identity:()=>({appId:"cli_manager",openId:"owner",verifiedAt:"stamp"}),catalog:async()=>fixtureCatalog,config:async()=>({directories:{version:1,directories:[{key:"w",name:"Work",path:root}], autoCreateRoot: root}}),send:async()=>({messageId:"original",chatId:"private"}),update:async(id,card)=>{attempts++;assert.equal(id,"original");assert.doesNotMatch(JSON.stringify(card),/callback/);if(failed)throw Error("patch failed");},start:async()=>{},cancel:async()=>{},randomId:()=>"id"};
  let wizard=createManagerMenu(ports);
  try{await wizard.menu({eventKey:"new_bot",operatorOpenId:"owner"});now=30*60_000;await assert.rejects(wizard.expireForms(),/patch failed/);
    assert.equal(store.get().wizardForms.id.closed,true);assert.notEqual(store.get().wizardForms.id.withdrawn,true);
    await wizard.stop();failed=false;wizard=createManagerMenu(ports);await wizard.expireForms();await wizard.expireForms();
    assert.equal(attempts,2);assert.equal(store.get().wizardForms.id.withdrawn,true);
  }finally{await wizard.stop();await store.close();await rm(root,{recursive:true,force:true});}
});

test("AUD-06 revoked and renewed verification generation during live lookup cannot accept",async t=>{
  for (const stamp of ["", "owner-generation-2"]) {
    const f=await fixture(t);
    await f.act(0,{role:"Bot",directoryKey:"w",providerModel:JSON.stringify(["codex","custom2"])});
    const gate=Promise.withResolvers();
    f.state.latestGate=gate.promise;
    try {
      assert.equal((await f.act(1,{modeId:"auto"})).toast.type,"info");
      f.state.stamp=stamp;
    } finally { gate.resolve(); }
    await f.drain();
    assert.deepEqual(Object.keys(f.store.get().operations),[]);
    assert.equal(f.started.length,0);
    assert.equal(f.sent.length,1);
  }
});

test("AUD-07 directory change before acceptance prevents registration",async t=>{
  const f=await fixture(t);
  await f.act(0,{role:"Bot",directoryKey:"w",providerModel:JSON.stringify(["codex","custom2"])});
  f.state.directories={version:1,directories:[{key:"w",name:"Changed",path:f.root}], autoCreateRoot: f.root};
  assert.equal((await f.act(1,{modeId:"auto"})).toast.type,"info");
  await f.drain();
  assert.deepEqual(Object.keys(f.store.get().operations),[]);
  assert.equal(f.started.length,0);
  assert.match(JSON.stringify(f.updates[0]?.card),/"direction":"restart"/);
});



test("AUD-08 revocation while acceptance is queued leaves no durable operation",async t=>{
  const f=await fixture(t);
  await f.act(0,{role:"Bot",directoryKey:"w",providerModel:JSON.stringify(["codex","custom2"])});
  const entered=Promise.withResolvers();
  const release=Promise.withResolvers();
  const finished=Promise.withResolvers();
  const update=f.store.update.bind(f.store);
  let updates=0;
  f.store.update=async mutator=>{
    if(++updates!==2)return update(mutator);
    entered.resolve();
    try {
      await release.promise;
      return await update(mutator);
    } finally { finished.resolve(); }
  };
  try {
    assert.equal((await f.act(1,{modeId:"auto"})).toast.type,"info");
    await entered.promise;
    f.state.stamp="owner-generation-2";
  } finally { release.resolve(); }
  await finished.promise;
  assert.deepEqual(f.started,[]);
  assert.deepEqual(Object.keys(f.store.get().operations),[]);
});

test("B6-返工1-01 queued acceptance crossing the deadline creates nothing",async t=>{
 const f=await fixture(t);await f.act(0,{role:"Bot",directoryKey:"w",providerModel:JSON.stringify(["codex","custom2"])});
 const entered=Promise.withResolvers(),release=Promise.withResolvers(),finished=Promise.withResolvers();const update=f.store.update.bind(f.store);let n=0;
 f.store.update=async mutator=>{if(++n!==2)return update(mutator);entered.resolve();try{await release.promise;return await update(mutator);}finally{finished.resolve();}};
 f.state.current=30*60_000-1;
 try{assert.equal((await f.act(1,{modeId:"auto"})).toast.type,"info");await entered.promise;f.state.current++;}finally{release.resolve();}
 await finished.promise;await f.drain();assert.deepEqual(Object.keys(f.store.get().operations),[]);assert.deepEqual(f.started,[]);
});
