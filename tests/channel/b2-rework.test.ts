import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";
import { SecretStore } from "../../server/store/secret-store.ts";
import { acceptProvision } from "../../server/bots/provision.ts";
import { ProvisionRegistration } from "../../server/channel/feishu/register-app.ts";

const input = { id:"op1", managerAppId:"cli_manager", managerOwnerOpenId:"owner", formMessageId:"form1", name:"Bot", description:"desc", profileId:"p", profileFingerprint:"fp", cwd:"/work" };
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "b2-r1-"));
  const store = new BotOperationsStore({root}); await store.load(); await acceptProvision(store,input);
  const secretStore = new SecretStore(join(root,"app"));
  const sent: unknown[] = [], updated: {id: string; card: unknown}[] = [];
  const cards = {send: async (_:string,card:unknown)=>{sent.push(card);return "confirm1";},update:async(id:string,card:unknown)=>{updated.push({id,card});}};
  const close = async()=>{await secretStore.close();await store.close();await rm(root,{recursive:true,force:true});};
  return {store,secretStore,sent,updated,cards,close};
}
const validCancel = {operationId:"op1",managerAppId:"cli_manager",ownerOpenId:"owner",messageId:"confirm1"};
const expired = new Date("2026-01-01T00:01:01Z");

test("B2-返工1-R1a SDK failure after link permits only authorized cancellation while remaining blocked", async()=>{
  const f=await fixture();
  try {
    let calls=0;
    const svc=new ProvisionRegistration({store:f.store,secrets:()=>f.secretStore,cards:f.cards,locale:"en",now:()=>new Date("2026-01-01T00:00:00Z"),registerApp:async(o)=>{calls++;await o.onQRCodeReady({url:"https://example.test/link",expireIn:60});throw new Error("unknown");}});
    const op=await svc.start("op1"); assert.equal(op.phase,"needs_reconciliation"); assert.equal(op.confirmationMessageId,"confirm1");
    for (const bad of [{...validCancel,managerAppId:"cli_other"},{...validCancel,ownerOpenId:"other"},{...validCancel,messageId:"other"}]) await assert.rejects(svc.cancel(bad));
    assert.equal(f.updated.length,0);
    await assert.doesNotReject(svc.cancel(validCancel));
    const current=f.store.get().operations.op1;
    assert.equal(current.phase,"needs_reconciliation");assert.equal(current.confirmationClosedReason,"cancelled");assert.equal(current.errorCode,"REGISTRATION_UNKNOWN");
    assert.equal(f.updated.at(-1)?.id,"confirm1");assert.doesNotMatch(JSON.stringify(f.updated.at(-1)?.card),/open_url/);
    assert.equal((await acceptProvision(f.store,{...input,id:"op2",formMessageId:"other"})).kind,"busy");
    await assert.rejects(svc.start("op1"));assert.equal(calls,1);
    await assert.rejects(svc.cancel(validCancel));
  } finally {await f.close();}
});

test("B2-返工1-R1b SDK failure after link allows expiry only after deadline", async()=>{
  const f=await fixture();
  try {
    const svc=new ProvisionRegistration({store:f.store,secrets:()=>f.secretStore,cards:f.cards,locale:"en",now:()=>new Date("2026-01-01T00:00:00Z"),registerApp:async(o)=>{await o.onQRCodeReady({url:"https://example.test/link",expireIn:60});throw new Error("unknown");}});
    await svc.start("op1");await assert.rejects(svc.expire("op1",new Date("2026-01-01T00:00:59Z")));assert.equal(f.updated.length,0);
    await assert.doesNotReject(svc.expire("op1",expired));
    const op=f.store.get().operations.op1;assert.equal(op.phase,"needs_reconciliation");assert.equal(op.confirmationClosedReason,"expired");assert.equal(op.errorCode,"REGISTRATION_UNKNOWN");
    assert.equal(f.updated.at(-1)?.id,"confirm1");assert.doesNotMatch(JSON.stringify(f.updated.at(-1)?.card),/open_url/);await assert.rejects(svc.expire("op1",expired));
  } finally {await f.close();}
});

for (const failure of ["write", "conflict"] as const) {
  test(`B2-返工1-R2 ${failure} after expiry withdraws the original card and preserves failure`, async()=>{
    const f=await fixture();
    try {
      if(failure==="conflict") await f.secretStore.write({appId:"cli_new",appSecret:"previous-secret"});
      let calls=0; let now=new Date("2026-01-01T00:00:00Z");
      const secrets=()=>({read:()=>f.secretStore.read(),write:async()=>{throw new Error("disk failure");}});
      const svc=new ProvisionRegistration({store:f.store,secrets,cards:f.cards,locale:"en",now:()=>now,registerApp:async(o)=>{calls++;await o.onQRCodeReady({url:"https://example.test/link",expireIn:60});now=expired;return {client_id:"cli_new",client_secret:"new-secret"};}});
      const result=await svc.start("op1");
      assert.equal(result.phase,"needs_reconciliation");assert.equal(result.appId,"cli_new");assert.equal(result.confirmationClosedReason,"expired");assert.equal(result.errorCode,failure==="write"?"CREDENTIAL_SAVE_UNKNOWN":"CREDENTIAL_CONFLICT");
      assert.equal(f.updated.at(-1)?.id,"confirm1");assert.doesNotMatch(JSON.stringify(f.updated.at(-1)?.card),/open_url/);
      assert.equal((await acceptProvision(f.store,{...input,id:"op2",formMessageId:"other"})).kind,"busy");await assert.rejects(svc.start("op1"));assert.equal(calls,1);
      if(failure==="conflict") assert.equal((await f.secretStore.read())?.appSecret,"previous-secret");
    } finally {await f.close();}
  });
}

test("B2-返工1-R2 delayed card delivery is withdrawn after an expired credential write failure", async()=>{
  const f=await fixture();
  let release:()=>void=()=>{};
  try {
    let sentStarted!:()=>void, writeStarted!:()=>void;
    const sending=new Promise<void>(r=>{sentStarted=r;});
    const writing=new Promise<void>(r=>{writeStarted=r;});
    const gate=new Promise<void>(r=>{release=r;});
    const cards={...f.cards,send:async(owner:string,card:unknown)=>{sentStarted();await gate;return f.cards.send(owner,card);}};
    let now=new Date("2026-01-01T00:00:00Z"),settled=false;
    const svc=new ProvisionRegistration({store:f.store,cards,locale:"en",now:()=>now,secrets:()=>({read:()=>f.secretStore.read(),write:async()=>{writeStarted();throw new Error("disk failure");}}),registerApp:async(o)=>{o.onQRCodeReady({url:"https://example.test/link",expireIn:60});await sending;now=expired;return {client_id:"cli_new",client_secret:"new-secret"};}});
    const running=svc.start("op1").then(value=>{settled=true;return value;});
    await writing;await new Promise<void>(r=>setImmediate(r));
    assert.equal(settled,false);release();
    const result=await running;
    assert.equal(result.phase,"needs_reconciliation");assert.equal(result.confirmationClosedReason,"expired");assert.equal(result.errorCode,"CREDENTIAL_SAVE_UNKNOWN");
    assert.equal(f.updated.at(-1)?.id,"confirm1");assert.doesNotMatch(JSON.stringify(f.updated.at(-1)?.card),/open_url/);
  } finally {release();await f.close();}
});

test("B2-返工1-R2 card update failure surfaces without overwriting credential failure", async()=>{
  const f=await fixture();
  try {
    let now=new Date("2026-01-01T00:00:00Z");
    const cards={...f.cards,update:async()=>{throw new Error("delivery failed");}};
    const svc=new ProvisionRegistration({store:f.store,cards,locale:"en",now:()=>now,secrets:()=>({read:()=>f.secretStore.read(),write:async()=>{throw new Error("disk failure");}}),registerApp:async(o)=>{await o.onQRCodeReady({url:"https://example.test/link",expireIn:60});now=expired;return {client_id:"cli_new",client_secret:"new-secret"};}});
    await assert.rejects(svc.start("op1"));
    const result=f.store.get().operations.op1;assert.equal(result.phase,"needs_reconciliation");assert.equal(result.confirmationClosedReason,"expired");assert.equal(result.errorCode,"CREDENTIAL_SAVE_UNKNOWN");assert.equal(result.appId,"cli_new");
  } finally {await f.close();}
});

for (const failure of ["write", "conflict"] as const) {
  test(`B2-返工2 late receipt withdraws only once after ${failure}`, async()=>{
    const f=await fixture();
    let release:()=>void=()=>{};
    try {
      if(failure==="conflict") await f.secretStore.write({appId:"cli_new",appSecret:"previous-secret"});
      let onSent!:()=>void;const sent=new Promise<void>(r=>{onSent=r;});
      const gate=new Promise<void>(r=>{release=r;});
      let attempts=0, calls=0, now=new Date("2026-01-01T00:00:00Z");
      const cards={send:async(owner:string,card:unknown)=>{await f.cards.send(owner,card);onSent();await gate;return "confirm1";},update:async(id:string,card:unknown)=>{attempts++;if(attempts>1) throw new Error("second update rate limited");await f.cards.update(id,card);}};
      const svc=new ProvisionRegistration({store:f.store,cards,locale:"en",now:()=>now,secrets:()=>({read:()=>f.secretStore.read(),write:async()=>{throw new Error("disk failure");}}),registerApp:async(o)=>{calls++;o.onQRCodeReady({url:"https://example.test/link",expireIn:60});await sent;now=expired;return {client_id:"cli_new",client_secret:"new-secret"};}});
      const outcome=svc.start("op1").then(value=>({value,error:undefined}),error=>({value:undefined,error}));
      const expected=failure==="write"?"CREDENTIAL_SAVE_UNKNOWN":"CREDENTIAL_CONFLICT";
      for(let i=0;i<1000 && f.store.get().operations.op1.errorCode!==expected;i++) await new Promise<void>(r=>setTimeout(r,5));
      assert.equal(f.store.get().operations.op1.errorCode,expected);
      release();
      const result=await outcome;
      assert.equal(result.error,undefined);assert.equal(attempts,1);
      assert.equal(result.value?.phase,"needs_reconciliation");assert.equal(result.value?.confirmationClosedReason,"expired");assert.equal(result.value?.errorCode,expected);assert.equal(result.value?.appId,"cli_new");
      assert.equal(f.updated.at(-1)?.id,"confirm1");assert.doesNotMatch(JSON.stringify(f.updated.at(-1)?.card),/open_url/);
      assert.equal((await acceptProvision(f.store,{...input,id:"op2",formMessageId:"other"})).kind,"busy");await assert.rejects(svc.start("op1"));assert.equal(calls,1);
    } finally {release();await f.close();}
  });
}

test("B2-返工2 late receipt reports a genuine first withdrawal failure", async()=>{
  const f=await fixture();let release:()=>void=()=>{};
  try {
    let onSent!:()=>void;const sent=new Promise<void>(r=>{onSent=r;});const gate=new Promise<void>(r=>{release=r;});
    let attempts=0,now=new Date("2026-01-01T00:00:00Z");
    const cards={send:async(owner:string,card:unknown)=>{await f.cards.send(owner,card);onSent();await gate;return "confirm1";},update:async()=>{attempts++;throw new Error("withdrawal failed");}};
    const svc=new ProvisionRegistration({store:f.store,cards,locale:"en",now:()=>now,secrets:()=>({read:()=>f.secretStore.read(),write:async()=>{throw new Error("disk failure");}}),registerApp:async(o)=>{o.onQRCodeReady({url:"https://example.test/link",expireIn:60});await sent;now=expired;return {client_id:"cli_new",client_secret:"new-secret"};}});
    const outcome=svc.start("op1").then(value=>({value,error:undefined}),error=>({value:undefined,error}));
    for(let i=0;i<1000 && f.store.get().operations.op1.errorCode!=="CREDENTIAL_SAVE_UNKNOWN";i++) await new Promise<void>(r=>setTimeout(r,5));
    assert.equal(f.store.get().operations.op1.errorCode,"CREDENTIAL_SAVE_UNKNOWN");release();
    const result=await outcome;assert.ok(result.error);assert.equal(attempts,1);
    const op=f.store.get().operations.op1;assert.equal(op.phase,"needs_reconciliation");assert.equal(op.errorCode,"CREDENTIAL_SAVE_UNKNOWN");assert.equal(op.confirmationClosedReason,"expired");assert.equal(op.appId,"cli_new");
  } finally {release();await f.close();}
});
