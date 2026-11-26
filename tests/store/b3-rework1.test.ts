import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AUTO_DIRECTORY_KEY, createSetupSnapshot } from "../../shared/provision.ts";
import { prepareProvision, acceptProvision } from "../../server/bots/provision.ts";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";
import { BotCatalogStore, AgentOwnership } from "../../server/store/bot-catalog.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { directoryFingerprint, profileFingerprint, provisionAgent } from "../../server/paseo/provision-agent.ts";
import type { ProvisionAgentHost, AgentReadback } from "../../server/paseo/provision-agent.ts";

const profile = { id:"low", name:"Low", config:{provider:"codex",model:"model",thinkingOptionId:"low"} };
async function fixture() {
  const root=await mkdtemp(join(tmpdir(),"b3-fix-")); const cwd=join(root,"work"); await mkdir(cwd);
  let operations=new BotOperationsStore({root}); const catalog=new BotCatalogStore({root}); const legacy=new StateStore({root});
  await operations.load(); await catalog.load(); await legacy.load();
  let ownership=new AgentOwnership({operations,catalog,legacy});
  const dirs={version:1 as const,directories:[{key:"work",name:"Work",path:cwd}]};
  const verified={operationId:"op1",appId:"cli_app",ownerOpenId:"owner"};
  async function reopen() {
    await operations.close(); await catalog.close(); await legacy.close();
    operations=new BotOperationsStore({root}); await operations.load();
    const nextCatalog=new BotCatalogStore({root}); const nextLegacy=new StateStore({root}); await nextCatalog.load(); await nextLegacy.load();
    const nextOwnership=new AgentOwnership({operations,catalog:nextCatalog,legacy:nextLegacy});
    return {operations, ownership:nextOwnership, close:async()=>{await operations.close();await nextCatalog.close();await nextLegacy.close();}};
  }
  async function seed() {await operations.update(d=>{d.operations.op1={id:"op1",managerAppId:"cli_manager",managerOwnerOpenId:"manager",formMessageId:"form",phase:"creating_agent",name:"Bot",description:"",profileId:profile.id,profileFingerprint:profileFingerprint(profile.config),directoryFingerprint:directoryFingerprint(dirs),directoryKey:"work",cwd,appId:"cli_app",plannedAgentId:"agent-1",agentIdempotencyKey:"key-1",agentOwnerOpenId:"owner"};});}
  return {root,cwd,dirs,verified,operations,ownership,seed,reopen,close:async()=>{await operations.close();await catalog.close();await legacy.close();await rm(root,{recursive:true,force:true});}};
}

test("B3-返工1 R01 reads reserved ID before rejecting changed directory configuration", async()=>{
  const f=await fixture(); const reads:string[]=[]; let creates=0;
  try { await f.seed(); const r=await f.reopen();
    try { const host:ProvisionAgentHost={async read(id){reads.push(id);return {kind:"unknown"};},async create(){creates++;}};
      const changed={...f.dirs,directories:[{...f.dirs.directories[0],name:"Changed"}]};
      await assert.rejects(provisionAgent({operations:r.operations,ownership:r.ownership,host,verified:f.verified,profile,directories:changed}));
      assert.deepEqual(reads,["agent-1"]); assert.equal(creates,0); assert.equal(r.operations.get().operations.op1.phase,"needs_reconciliation");
    } finally {await r.close();}
  } finally {await f.close();}
});

test("B3-返工1 R05 reads reserved ID before rejecting a removed directory", async()=>{
  const f=await fixture(); const reads:string[]=[]; let creates=0;
  try {await f.seed(); await rm(f.cwd,{recursive:true}); const r=await f.reopen();
    try {const host:ProvisionAgentHost={async read(id){reads.push(id);return {kind:"unknown"};},async create(){creates++;}};
      await assert.rejects(provisionAgent({operations:r.operations,ownership:r.ownership,host,verified:f.verified,profile,directories:f.dirs}));
      assert.deepEqual(reads,["agent-1"]); assert.equal(creates,0); assert.equal(r.operations.get().operations.op1.phase,"needs_reconciliation");
    } finally {await r.close();}
  } finally {await f.close();}
});

test("B3-返工1 R02 Windows directory case variation survives preparation and provisioning", {skip:process.platform!=="win32"}, async()=>{
  const f=await fixture(); let calls=0; let saved:AgentReadback|undefined; const reads:string[]=[];
  try {const dirs={...f.dirs,directories:[{...f.dirs.directories[0],path:f.cwd.toUpperCase()}]};
    const planned=await prepareProvision({role:"Bot",profile:"low",cwd:"work"},createSetupSnapshot([profile],dirs),[profile],dirs,"op1");
    await acceptProvision(f.operations,{id:"op1",managerAppId:"cli_manager",managerOwnerOpenId:"manager",formMessageId:"form",description:"",...planned});
    await f.operations.update(d=>{d.operations.op1.phase="verifying_owner";d.operations.op1.appId="cli_app";});
    const host:ProvisionAgentHost={async read(id){reads.push(id);return saved ? {kind:"found",agent:saved} : {kind:"absent"};},async create(request){calls++;const op=f.operations.get().operations.op1;assert.equal(request.idempotencyKey,op.agentIdempotencyKey);assert.equal(request.agentId,op.plannedAgentId);saved={id:request.agentId,cwd:request.cwd,config:request.config,background:true,archived:false,operationId:request.operationId,appId:request.appId,ownerOpenId:request.ownerOpenId};}};
    const result=await provisionAgent({operations:f.operations,ownership:f.ownership,host,verified:f.verified,profile,directories:dirs,newId:()=>"agent-1"});
    assert.equal(result.kind,"ready"); assert.equal(calls,1); assert.deepEqual(reads,["agent-1","agent-1"]);
  } finally {await f.close();}
});

test("B3-返工1 recovery keeps mismatched profiles pending after reading the reserved agent", async()=>{
  const f=await fixture(); const reads:string[]=[]; let creates=0;
  try {await f.seed(); const host:ProvisionAgentHost={async read(id){reads.push(id);return {kind:"found",agent:{id:"agent-1",cwd:f.cwd,config:{provider:"codex/model",thinkingOptionId:"low"},background:true,archived:false,operationId:"op1",appId:"cli_app",ownerOpenId:"owner"}};},async create(){creates++;}};
    await assert.rejects(provisionAgent({operations:f.operations,ownership:f.ownership,host,verified:f.verified,profile:{...profile,config:{...profile.config,thinkingOptionId:"high"}},directories:f.dirs}),/Profile changed/);
    assert.deepEqual(reads,["agent-1"]); assert.equal(creates,0); assert.equal(f.operations.get().operations.op1.phase,"needs_reconciliation");
  } finally {await f.close();}
});

test("B3-返工1 incomplete persisted reservations are read and marked for reconciliation", async()=>{
  const f=await fixture(); const reads:string[]=[]; let creates=0;
  try {await f.seed();await f.operations.update(d=>{delete d.operations.op1.agentIdempotencyKey;delete d.operations.op1.agentOwnerOpenId;});
    const host:ProvisionAgentHost={async read(id){reads.push(id);return {kind:"unknown"};},async create(){creates++;}};
    await assert.rejects(provisionAgent({operations:f.operations,ownership:f.ownership,host,verified:f.verified,profile,directories:f.dirs}),/Incomplete reservation/);
    assert.deepEqual(reads,["agent-1"]); assert.equal(creates,0); assert.equal(f.operations.get().operations.op1.phase,"needs_reconciliation");
  } finally {await f.close();}
});

test("B3-返工1 R05 automatic directory removal after creation reads the original ID and persists pending", async()=>{
  const f=await fixture(); const reads:string[]=[]; let creates=0; let agent:AgentReadback|undefined;
  try {
    const {planAutoDirectory}=await import("../../server/store/provision-directory.ts");
    const path=await planAutoDirectory(f.root,"Bot","op1");
    const dirs={version:1 as const,directories:[],autoCreateRoot:f.root};
    await f.operations.update(d=>{d.operations.op1={id:"op1",managerAppId:"cli_manager",managerOwnerOpenId:"manager",formMessageId:"form",phase:"verifying_owner",name:"Bot",description:"",profileId:profile.id,profileFingerprint:profileFingerprint(profile.config),directoryFingerprint:directoryFingerprint(dirs),directoryKey:AUTO_DIRECTORY_KEY,cwd:path,appId:"cli_app"};});
    const host:ProvisionAgentHost={async read(id){reads.push(id);return agent?{kind:"found",agent}:{kind:"absent"};},async create(request){creates++;agent={id:request.agentId,cwd:request.cwd,config:request.config,background:true,archived:false,operationId:request.operationId,appId:request.appId,ownerOpenId:request.ownerOpenId};}};
    assert.equal((await provisionAgent({operations:f.operations,ownership:f.ownership,host,verified:f.verified,profile,directories:dirs,newId:()=>"agent-1"})).kind,"ready");
    await rm(path,{recursive:true}); reads.length=0; const r=await f.reopen();
    try {await assert.rejects(provisionAgent({operations:r.operations,ownership:r.ownership,host,verified:f.verified,profile,directories:dirs}));
      assert.deepEqual(reads,["agent-1"]); assert.equal(creates,1); assert.equal(r.operations.get().operations.op1.phase,"needs_reconciliation");
    } finally {await r.close();}
  } finally {await f.close();}
});
