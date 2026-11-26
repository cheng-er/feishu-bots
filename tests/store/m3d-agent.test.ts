import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";
import { BotCatalogStore, AgentOwnership } from "../../server/store/bot-catalog.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { AUTO_DIRECTORY_KEY } from "../../shared/provision.ts";
import { directoryFingerprint, profileFingerprint } from "../../server/paseo/provision-agent.ts";
const api = await import("../../server/paseo/provision-agent.ts") as Record<string, any>;
const profile = { provider:"codex", model:"model", modeId:"auto", thinkingOptionId:"low", options:{fast:true} };
async function fixture() {
  const root = await mkdtemp(join(tmpdir(),"m3d-agent-"));
  const cwd=join(root,"work"); await mkdir(cwd);
  const operations=new BotOperationsStore({root}); const catalog=new BotCatalogStore({root}); const legacy=new StateStore({root});
  await operations.load(); await catalog.load(); await legacy.load();
  const directories={version:1 as const,directories:[{key:"work",name:"Work",path:cwd}]};
  await operations.update(d => { d.operations.op1={id:"op1",managerAppId:"cli_manager",managerOwnerOpenId:"manager",formMessageId:"form",phase:"verifying_owner",name:"Bot",description:"",profileId:"low",profileFingerprint:profileFingerprint(profile),directoryFingerprint:directoryFingerprint(directories),directoryKey:"work",cwd,appId:"cli_app"}; });
  const ownership=new AgentOwnership({operations,catalog,legacy});
  const cleanup=async()=>{await operations.close();await catalog.close();await legacy.close();await rm(root,{recursive:true,force:true});};
  const args={operations,ownership,verified:{operationId:"op1",appId:"cli_app",ownerOpenId:"owner"}, profile:{id:"low",config:profile}, directories, newId:()=>"agent-1"};
  return {root,cwd,operations,ownership,args,cleanup};
}
function host() {
  let record:any=null; let calls=0; let lost=false;
  return { get calls(){return calls}, set lost(v:boolean){lost=v}, set record(v:any){record=v}, get record(){return record},
    async read(){ return record ? {kind:"found",agent:record} : {kind:"absent"}; },
    async create(request:any) {calls++; record={id:request.agentId,cwd:request.cwd,config:request.config,background:true,archived:false,operationId:request.operationId,appId:request.appId,ownerOpenId:request.ownerOpenId}; if(lost) throw Error("response lost");} };
}
test("M3d-05 create reserves ID then verifies readback, response loss does not duplicate", async () => {
  assert.equal(typeof api.provisionAgent,"function"); const f=await fixture(); const h=host(); h.lost=true;
  try { const result=await api.provisionAgent({...f.args,host:h}); assert.equal(result.kind,"ready"); assert.equal(result.target.agentId,"agent-1"); assert.equal(h.calls,1); assert.equal(f.operations.get().operations.op1.plannedAgentId,"agent-1");
    const repeat=await api.provisionAgent({...f.args,host:h}); assert.equal(repeat.kind,"ready"); assert.equal(h.calls,1);
  } finally {await f.cleanup();}
});
test("M3d-06 restart and conflicts reconcile by the original ID and never blindly recreate", async () => {
  assert.equal(typeof api.provisionAgent,"function"); const f=await fixture(); const h=host();
  try { await f.ownership.updateOperations(d=>{const o=d.operations.op1;o.phase="creating_agent";o.plannedAgentId="agent-1";o.agentOwnerOpenId="owner";o.agentIdempotencyKey="key-1";});
    let result=await api.provisionAgent({...f.args,host:h}); assert.equal(result.kind,"needs_reconciliation"); assert.equal(h.calls,0);
    h.record={id:"agent-1",cwd:f.cwd,config:api.mapProfile(profile),background:true,archived:false,operationId:"other",appId:"cli_app",ownerOpenId:"owner"};
    result=await api.provisionAgent({...f.args,host:h}); assert.equal(result.kind,"needs_reconciliation"); assert.equal(h.calls,0);
    h.record.operationId="op1"; result=await api.provisionAgent({...f.args,host:h}); assert.equal(result.kind,"ready"); assert.equal(h.calls,0);
  } finally {await f.cleanup();}
});
test("M3d-07 mismatched identity, changed configuration, and occupied IDs cannot create", async () => {
  assert.equal(typeof api.provisionAgent,"function"); const f=await fixture(); const h=host();
  try { await assert.rejects(api.provisionAgent({...f.args,host:h,verified:{...f.args.verified,appId:"cli_other"}}));
    await assert.rejects(api.provisionAgent({...f.args,host:h,profile:{id:"low",config:{...profile,modeId:"changed"}}}));
    await f.ownership.updateLegacy(d=>{d.bindings.push({chatId:"chat",agentId:"agent-1",ownerOpenId:"legacy",boundAt:"time"});});
    await assert.rejects(api.provisionAgent({...f.args,host:h})); assert.equal(h.calls,0);
  } finally {await f.cleanup();}
});

test("M3d-09 recovery never recreates a removed automatic working directory", async () => {
  const f=await fixture(); const h=host();
  try {
    const path=await (await import("../../server/store/provision-directory.ts")).planAutoDirectory(f.root,"Bot","op1");
    const dirs={version:1,directories:[],autoCreateRoot:f.root};
    await f.operations.update(d=>{d.operations.op1.cwd=path;d.operations.op1.directoryFingerprint=directoryFingerprint(dirs);d.operations.op1.directoryKey=AUTO_DIRECTORY_KEY;});
    const args={...f.args,directories:dirs,host:h};
    assert.equal((await api.provisionAgent(args)).kind,"ready");
    await rm(path,{recursive:true});
    await assert.rejects(api.provisionAgent(args));
    await assert.rejects((await import("node:fs/promises")).stat(path));
    assert.equal(h.calls,1);
  } finally {await f.cleanup();}
});

test("M3d-10 unknown lookup and mismatching readback stop, concurrent calls cannot create twice", async () => {
  const f=await fixture(); let calls=0; let release!:()=>void; let started!:()=>void;
  const waiting=new Promise<void>(resolve=>{started=resolve;}); const gate=new Promise<void>(resolve=>{release=resolve;});
  const h={ async read(){ started(); await gate; return {kind:"unknown" as const}; }, async create(){calls++;} };
  try {
    const first=api.provisionAgent({...f.args,host:h}); await waiting;
    await assert.rejects(api.provisionAgent({...f.args,host:h}),/already running/);
    release(); assert.equal((await first).kind,"needs_reconciliation"); assert.equal(calls,0);
    const bad={async read(){return {kind:"found" as const,agent:{id:"agent-1",cwd:f.cwd,config:api.mapProfile(profile),background:false,archived:false,operationId:"op1",appId:"cli_app",ownerOpenId:"owner"}};},async create(){calls++;}};
    assert.equal((await api.provisionAgent({...f.args,host:bad})).kind,"needs_reconciliation"); assert.equal(calls,0);
  } finally {release();await f.cleanup();}
});

test("M3d-11 a preexisting host ID, archived agent, or wrong configuration never becomes a binding", async () => {
  const f=await fixture(); const h=host();
  try {
    h.record={id:"agent-1",cwd:f.cwd,config:api.mapProfile(profile),background:true,archived:false,operationId:"foreign",appId:"cli_app",ownerOpenId:"owner"};
    assert.equal((await api.provisionAgent({...f.args,host:h})).kind,"needs_reconciliation"); assert.equal(h.calls,0);
    h.record.operationId="op1"; h.record.archived=true;
    assert.equal((await api.provisionAgent({...f.args,host:h})).kind,"needs_reconciliation");
    h.record.archived=false; h.record.config={provider:"codex/other"};
    assert.equal((await api.provisionAgent({...f.args,host:h})).kind,"needs_reconciliation");
    h.record.config=api.mapProfile(profile); h.record.cwd=f.root;
    assert.equal((await api.provisionAgent({...f.args,host:h})).kind,"needs_reconciliation"); assert.equal(h.calls,0);
  } finally {await f.cleanup();}
});

test("M3d-12 changed directory configuration is rejected even when the old path still appears", async () => {
  const f=await fixture(); const h=host();
  try {
    const changed={...f.args.directories,directories:[{...f.args.directories.directories[0],name:"changed"}]};
    await assert.rejects(api.provisionAgent({...f.args,directories:changed,host:h})); assert.equal(h.calls,0);
  } finally {await f.cleanup();}
});
