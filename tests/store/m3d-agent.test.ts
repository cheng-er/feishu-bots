import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";
import { BotCatalogStore, AgentOwnership } from "../../server/store/bot-catalog.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { profileFingerprint } from "../../server/paseo/provision-agent.ts";
const api = await import("../../server/paseo/provision-agent.ts") as Record<string, any>;
const profile = { provider:"codex", model:"model", modeId:"auto", thinkingOptionId:"low", options:{fast:true} };
async function fixture() {
  const root = await mkdtemp(join(tmpdir(),"m3d-agent-"));
  const cwd=join(root,"work"); await mkdir(cwd);
  const operations=new BotOperationsStore({root}); const catalog=new BotCatalogStore({root}); const legacy=new StateStore({root});
  await operations.load(); await catalog.load(); await legacy.load();
  await operations.update(d => { d.operations.op1={id:"op1",managerAppId:"cli_manager",managerOwnerOpenId:"manager",formMessageId:"form",phase:"verifying_owner",name:"Bot",description:"",profileId:"low",profileFingerprint:profileFingerprint(profile),cwd,appId:"cli_app"}; });
  const ownership=new AgentOwnership({operations,catalog,legacy});
  const cleanup=async()=>{await operations.close();await catalog.close();await legacy.close();await rm(root,{recursive:true,force:true});};
  const args={operations,ownership,verified:{operationId:"op1",appId:"cli_app",ownerOpenId:"owner"}, profile:{id:"low",config:profile}, directories:{version:1,directories:[{key:"work",name:"Work",path:cwd}]}, newId:()=>"agent-1"};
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
