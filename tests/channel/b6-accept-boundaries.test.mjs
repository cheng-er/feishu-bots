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
    stamp:"owner-generation-1", started:[], sent:[], reads:0,
    directories:{version:1,directories:[{key:"w",name:"Work",path:root}], autoCreateRoot: root},
  };
  const wizard=createManagerMenu({
    appId:"cli_manager",locale:"en",store,
    identity:()=>({appId:"cli_manager",openId:"owner",verifiedAt:f.stamp}),
    config:async()=>({directories:f.directories}),
    catalog:async()=>{f.reads++; if(f.latestGate) await f.latestGate; return f.providers;},
    send:async(_owner,card)=>{f.sent.push(card);return {messageId:"msg"+f.sent.length,chatId:"private"};},
    start:async id=>f.started.push(id), cancel:async()=>{},
    randomId:()=> "id"+(++sequence), now:()=>f.current,
  });
  t.after(async()=>{await wizard.stop(); await store.close(); await rm(root,{recursive:true,force:true});});
  const act=(revision,formValue={},direction="next",messageId="msg1")=>wizard.action({
    operatorOpenId:"owner",chatId:"private",messageId,
    value:{action:"new_bot_submit",formId:"id1",revision,direction},formValue,
  });
  await wizard.menu({eventKey:"new_bot",operatorOpenId:"owner"});
  return {...f,state:f,act,async drain(){await new Promise(r=>setTimeout(r,100));}};
}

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
