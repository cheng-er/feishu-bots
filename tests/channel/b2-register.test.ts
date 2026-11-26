import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";
import { SecretStore } from "../../server/store/secret-store.ts";
import { acceptProvision } from "../../server/bots/provision.ts";

const api = await import("../../server/channel/feishu/register-app.ts").catch(() => ({})) as Record<string, any>;
const input = { id:"op1", managerAppId:"cli_manager", managerOwnerOpenId:"owner", formMessageId:"form1", name:"Bot", description:"desc", profileId:"p", profileFingerprint:"fp", cwd:"/work" };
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
    assert.match(JSON.stringify(f.sent[0].card), /https:\/\/example.test\/private/); assert.match(JSON.stringify(f.sent[0].card), /120/);
    const op=f.store.get().operations.op1; assert.equal(op.appId,"cli_new"); assert.equal(op.creatorOpenId,"candidate"); assert.equal(op.confirmationMessageId,"confirm1");
    assert.deepEqual(await f.secrets("cli_new").read(),{appId:"cli_new",appSecret:secret});
    assert.equal(f.updated[0].id,"confirm1"); assert.doesNotMatch(JSON.stringify(f.updated[0].card), /open_url/);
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
