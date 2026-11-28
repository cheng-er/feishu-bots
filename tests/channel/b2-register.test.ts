import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";
import { SecretStore } from "../../server/store/secret-store.ts";
import { acceptProvision } from "../../server/bots/provision.ts";

const api = await import("../../server/channel/feishu/register-app.ts").catch(() => ({})) as Record<string, any>;
const input = { id:"op1", managerAppId:"cli_manager", managerOwnerOpenId:"owner", formMessageId:"form1", name:"Bot", description:"desc", provider:"codex", model:"model", cwd:"/work" };
const secret = "test-only-secret";
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "b2-flow-"));
  const store = new BotOperationsStore({root}); await store.load(); await acceptProvision(store, input);
  const secretStores = new Map<string, SecretStore>();
  const secrets = (appId:string) => { let s=secretStores.get(appId); if(!s) { s=new SecretStore(join(root, appId)); secretStores.set(appId,s); } return s; };
  const sent:any[] = [], updated:any[] = [];
  const cards = { send: async (owner:string, card:unknown) => { sent.push({owner,card}); return "confirm1"; }, update: async (id:string, card:unknown) => { updated.push({id,card}); } };
  const close = async () => { for (const s of secretStores.values()) await s.close(); await store.close(); await rm(root,{recursive:true,force:true}); };
  return {root,store,secrets,cards,sent,updated,close};
}

test("B2-02 one registration sends SDK URL and expiry, persists credentials and updates the original card", async () => {
  assert.equal(typeof api.ProvisionRegistration, "function");
  const f=await fixture();
  try {
    let calls=0;
    const sdk = async (options:any) => { calls++; assert.equal(options.createOnly,true); assert.equal(options.appPreset.name,"Bot"); await options.onQRCodeReady({url:"https://example.test/private",expireIn:120}); return {client_id:"cli_new",client_secret:secret,user_info:{open_id:"candidate"}}; };
    const service = new api.ProvisionRegistration({store:f.store,registerApp:sdk,secrets:f.secrets,cards:f.cards,locale:"en",now:()=>new Date("2026-01-01T00:00:00Z")});
    const [a,b] = await Promise.all([service.start("op1"),service.start("op1")]);
    assert.equal(calls,1); assert.equal(a.phase,"verifying_owner"); assert.equal(b.phase,"verifying_owner");
    assert.equal(f.sent.length,1); assert.equal(f.sent[0].owner,"owner");
    assert.match(JSON.stringify(f.sent[0].card), /https:\/\/example.test\/private/); assert.match(JSON.stringify(f.sent[0].card), /Link expires in 2 min/); // P022：有效期按分钟显示
    const op=f.store.get().operations.op1; assert.equal(op.appId,"cli_new"); assert.equal(op.creatorOpenId,"candidate"); assert.equal(op.confirmationMessageId,"confirm1");
    assert.deepEqual(await f.secrets("cli_new").read(),{appId:"cli_new",appSecret:secret});
    assert.equal(f.updated[0].id,"confirm1"); assert.doesNotMatch(JSON.stringify(f.updated[0].card), /open_url/); assert.equal(f.updated[0].card.body.elements[0].text.content, "Your bot will send you a welcome message in a moment."); /* P022：m19 正在启动卡，正文改 plain_text */
    const disk=await readFile(join(f.root,"bot-operations.v1.json"),"utf8"); assert.ok(!disk.includes(secret)); assert.ok(!disk.includes("example.test/private"));
  } finally { await f.close(); }
});

test("B2-03 cancellation or expiry followed by late success preserves credentials and blocks another creation", async () => {
  assert.equal(typeof api.ProvisionRegistration,"function");
  for (const reason of ["cancel", "expire"]) {
    const f=await fixture();
    try {
      let finish:any, ready:any; const linkReady=new Promise<void>(r=>ready=r);
      const sdk=async (o:any)=>{ await o.onQRCodeReady({url:"https://example.test/private",expireIn:60}); ready(); return await new Promise(r=>finish=r); };
      const service=new api.ProvisionRegistration({store:f.store,registerApp:sdk,secrets:f.secrets,cards:f.cards,locale:"en",now:()=>new Date("2026-01-01T00:02:00Z")});
      const running=service.start("op1"); await linkReady;
      if(reason==="cancel") {
        await assert.rejects(service.cancel({operationId:"op1",managerAppId:"cli_manager",ownerOpenId:"intruder",messageId:"confirm1"}));
        await service.cancel({operationId:"op1",managerAppId:"cli_manager",ownerOpenId:"owner",messageId:"confirm1"});
      } else await service.expire("op1", new Date("2026-01-01T00:04:00Z"));
      assert.equal(f.store.get().operations.op1.phase,"needs_reconciliation");
      assert.equal((await acceptProvision(f.store,{...input,id:"other",formMessageId:"other"})).kind,"busy");
      finish({client_id:"cli_new",client_secret:secret}); await running;
      assert.equal(f.store.get().operations.op1.phase,"needs_reconciliation");
      assert.equal(f.store.get().operations.op1.appId,"cli_new"); assert.equal((await f.secrets("cli_new").read())?.appSecret,secret);
    } finally { await f.close(); }
  }
});

test("B2-04 restart and unknown SDK result never start a second registration", async () => {
  assert.equal(typeof api.ProvisionRegistration.prototype.recover,"function");
  const f=await fixture();
  try {
    let calls=0;
    const svc=new api.ProvisionRegistration({store:f.store,registerApp:async()=>{ calls++; throw new Error("uncertain network response"); },secrets:f.secrets,cards:f.cards,locale:"en"});
    assert.equal((await svc.start("op1")).phase,"needs_reconciliation");
    const restarted=new api.ProvisionRegistration({store:f.store,registerApp:async()=>{ calls++; throw new Error("must not call"); },secrets:f.secrets,cards:f.cards,locale:"en"});
    assert.equal((await restarted.recover("op1")).phase,"needs_reconciliation");
    await assert.rejects(restarted.start("op1")); assert.equal(calls,1);
    assert.equal((await acceptProvision(f.store,{...input,id:"other",formMessageId:"other"})).kind,"busy");
  } finally { await f.close(); }
});

test("B2-05 credential write uncertainty retains same app and requires reconciliation", async () => {
  assert.equal(typeof api.ProvisionRegistration.prototype.recover,"function");
  for(const persisted of [false,true]) {
    const f=await fixture();
    try {
      let calls=0;
      const faulty=(appId:string)=>({read:()=>f.secrets(appId).read(),write:async (value:any)=>{if(persisted) await f.secrets(appId).write(value); throw new Error("write uncertain");}});
      const svc=new api.ProvisionRegistration({store:f.store,registerApp:async()=>{calls++; return {client_id:"cli_new",client_secret:secret};},secrets:faulty,cards:f.cards,locale:"en"});
      const stopped=await svc.start("op1"); assert.equal(stopped.phase,"needs_reconciliation"); assert.equal(stopped.appId,"cli_new");
      const restarted=new api.ProvisionRegistration({store:f.store,registerApp:async()=>{calls++; throw new Error("must not call");},secrets:f.secrets,cards:f.cards,locale:"en"});
      const recovered=await restarted.recover("op1");
      assert.equal(recovered.phase,"needs_reconciliation");
      await assert.rejects(restarted.start("op1")); assert.equal(calls,1);
    } finally { await f.close(); }
  }
});

test("B2-06 restart after pending link or saving phase requires reconciliation", async () => {
  assert.equal(typeof api.ProvisionRegistration.prototype.recover,"function");
  for(const phase of ["awaiting_confirmation","saving_credentials"]) {
    const f=await fixture();
    try {
      await f.store.update(d=>{d.operations.op1.phase=phase; if(phase==="saving_credentials") d.operations.op1.appId="cli_new";});
      const svc=new api.ProvisionRegistration({store:f.store,registerApp:async()=>{throw new Error("must not call");},secrets:f.secrets,cards:f.cards,locale:"en"});
      assert.equal((await svc.recover("op1")).phase,"needs_reconciliation");
      await assert.rejects(svc.start("op1"));
    } finally { await f.close(); }
  }
});

test("B2-07 success after deadline is held for reconciliation even if expiry timer has not fired", async () => {
  const f=await fixture();
  try {
    let time=new Date("2026-01-01T00:00:00Z");
    const svc=new api.ProvisionRegistration({store:f.store,secrets:f.secrets,cards:f.cards,locale:"en",now:()=>time,
      registerApp:async(o:any)=>{await o.onQRCodeReady({url:"https://example.test/private",expireIn:60}); time=new Date("2026-01-01T00:01:01Z"); return {client_id:"cli_new",client_secret:secret};}});
    const result=await svc.start("op1");
    assert.equal(result.phase,"needs_reconciliation"); assert.equal(result.confirmationClosedReason,"expired");
    assert.equal((await f.secrets("cli_new").read())?.appSecret,secret);
    assert.ok(f.updated.length>0); assert.doesNotMatch(JSON.stringify(f.updated.at(-1).card),/open_url/);
  } finally { await f.close(); }
});

test("B2-08 operation write failures never trigger a new registration and preserve reconcilable state", async () => {
  for (const failureAt of [1,2]) {
    const f=await fixture();
    try {
      let writes=0,calls=0;
      const store={get:()=>f.store.get(),update:async(fn:any)=>{writes++; if(writes===failureAt) throw new Error("disk write failed"); return f.store.update(fn);}};
      const svc=new api.ProvisionRegistration({store,secrets:f.secrets,cards:f.cards,locale:"en",registerApp:async()=>{calls++;return {client_id:"cli_new",client_secret:secret};}});
      await assert.rejects(svc.start("op1"));
      assert.equal(calls,failureAt===1?0:1);
      const phase=f.store.get().operations.op1.phase; assert.equal(phase,failureAt===1?"starting":"needs_reconciliation");
      if(failureAt===2) await assert.rejects(svc.start("op1"));
      assert.equal(calls,failureAt===1?0:1);
    } finally { await f.close(); }
  }
});

test("B2-09 recovery after late success with uncertain secret write keeps reconciliation", async () => {
  const f=await fixture();
  try {
    let finish:any, ready:any; const linkReady=new Promise<void>(r=>ready=r);
    const faulty=(id:string)=>({read:()=>f.secrets(id).read(),write:async(v:any)=>{await f.secrets(id).write(v);throw new Error("uncertain");}});
    const svc=new api.ProvisionRegistration({store:f.store,secrets:faulty,cards:f.cards,locale:"en",registerApp:async(o:any)=>{await o.onQRCodeReady({url:"https://example.test/private",expireIn:60});ready();return await new Promise(r=>finish=r);}});
    const running=svc.start("op1");await linkReady;
    await svc.cancel({operationId:"op1",managerAppId:"cli_manager",ownerOpenId:"owner",messageId:"confirm1"});
    finish({client_id:"cli_new",client_secret:secret});await running;
    const restart=new api.ProvisionRegistration({store:f.store,secrets:f.secrets,cards:f.cards,locale:"en",registerApp:async()=>{throw new Error("must not call");}});
    const recovered=await restart.recover("op1");assert.equal(recovered.phase,"needs_reconciliation");assert.equal(recovered.confirmationClosedReason,"cancelled");
  } finally {await f.close();}
});

test("B2-10 SDK need not await link callback: credentials persist while card delivery is pending", async () => {
  const f=await fixture();
  try {
    let release:any, persisted:any; const stored=new Promise<void>(r=>persisted=r);
    const cards={...f.cards,send:async(owner:string,card:unknown)=>{await new Promise(r=>release=r);return f.cards.send(owner,card);}};
    const secrets=(id:string)=>({read:()=>f.secrets(id).read(),write:async(v:any)=>{await f.secrets(id).write(v);persisted();}});
    const svc=new api.ProvisionRegistration({store:f.store,secrets,cards,locale:"en",registerApp:async(o:any)=>{o.onQRCodeReady({url:"https://example.test/private",expireIn:120}); return {client_id:"cli_new",client_secret:secret,user_info:{open_id:"candidate"}};}});
    const running=svc.start("op1");
    await Promise.race([stored,new Promise((_,reject)=>setTimeout(()=>reject(new Error("credentials delayed by card delivery")),2000))]);
    assert.equal((await f.secrets("cli_new").read())?.appSecret,secret);
    release(); await running;
    assert.equal(f.store.get().operations.op1.phase,"verifying_owner");
    assert.equal(f.updated.at(-1).id,"confirm1"); assert.match(JSON.stringify(f.updated.at(-1).card),/Confirmed\. Starting your bot/); // P022：确认后的卡改为「正在启动」
  } finally {await f.close();}
});

test("B2-12 recovery must not trust a pre-existing credential after interruption before conflict check", async () => {
  const f=await fixture();
  try {
    await f.secrets("cli_new").write({appId:"cli_new",appSecret:"old-credential"});
    await f.store.update(d=>{d.operations.op1.phase="saving_credentials";d.operations.op1.appId="cli_new";});
    const svc=new api.ProvisionRegistration({store:f.store,secrets:f.secrets,cards:f.cards,locale:"en",registerApp:async()=>{throw new Error("must not call");}});
    assert.equal((await svc.recover("op1")).phase,"needs_reconciliation");
    assert.equal((await f.secrets("cli_new").read())?.appSecret,"old-credential");
  } finally {await f.close();}
});
