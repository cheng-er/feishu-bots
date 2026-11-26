import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSetupSnapshot } from "../../shared/provision.ts";
import { prepareProvision, acceptProvision } from "../../server/bots/provision.ts";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";
import { BotCatalogStore, AgentOwnership } from "../../server/store/bot-catalog.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { provisionAgent, type AgentReadback, type ProvisionAgentHost } from "../../server/paseo/provision-agent.ts";

const profile={id:"low",name:"Low",config:{provider:"codex",model:"model"}};
test("B3-返工2 R07 selected directory key isolates distinct Unicode names with identical lowercase", {skip:process.platform!=="win32"}, async()=>{
  const root=await mkdtemp(join(tmpdir(),"b3-r07-"));
  const k=join(root,"K"), kelvin=join(root,"\u212a");
  const operations=new BotOperationsStore({root}); const catalog=new BotCatalogStore({root}); const legacy=new StateStore({root});
  try {
    await mkdir(k); await mkdir(kelvin);
    assert.notEqual(await realpath(k),await realpath(kelvin)); assert.equal(k.toLowerCase(),kelvin.toLowerCase());
    await operations.load();await catalog.load();await legacy.load();
    const ownership=new AgentOwnership({operations,catalog,legacy});
    const dirs={version:1 as const,directories:[{key:"kelvin",name:"Kelvin",path:kelvin},{key:"latin",name:"Latin",path:k}]};
    const planned=await prepareProvision({role:"Bot",profile:"low",cwd:"latin"},createSetupSnapshot([profile],dirs),[profile],dirs,"op1");
    await acceptProvision(operations,{id:"op1",managerAppId:"cli_manager",managerOwnerOpenId:"manager",formMessageId:"form",description:"",...planned});
    await operations.update(d=>{d.operations.op1.phase="verifying_owner";d.operations.op1.appId="cli_app";});
    await rm(kelvin,{recursive:true}); let agent:AgentReadback|undefined; let creates=0;
    const host:ProvisionAgentHost={async read(){return agent?{kind:"found",agent}:{kind:"absent"};},async create(request){creates++;agent={id:request.agentId,cwd:request.cwd,config:request.config,background:true,archived:false,operationId:request.operationId,appId:request.appId,ownerOpenId:request.ownerOpenId};}};
    let result:Awaited<ReturnType<typeof provisionAgent>>|undefined;
    await assert.doesNotReject(async()=>{result=await provisionAgent({operations,ownership,host,verified:{operationId:"op1",appId:"cli_app",ownerOpenId:"owner"},profile,directories:dirs,newId:()=>"agent-1"});});
    assert.equal(result?.kind,"ready"); assert.equal(creates,1); assert.equal(operations.get().operations.op1.directoryKey,"latin");
    await mkdir(kelvin);
    await ownership.updateOperations(d=>{d.operations.op1.directoryKey="kelvin";});
    await assert.rejects(provisionAgent({operations,ownership,host,verified:{operationId:"op1",appId:"cli_app",ownerOpenId:"owner"},profile,directories:dirs}),/Directory configuration changed/);
    assert.equal(creates,1); assert.equal(operations.get().operations.op1.phase,"needs_reconciliation");
    await ownership.updateOperations(d=>{delete d.operations.op1.directoryKey;});
    await assert.rejects(provisionAgent({operations,ownership,host,verified:{operationId:"op1",appId:"cli_app",ownerOpenId:"owner"},profile,directories:dirs}),/Ambiguous legacy directory/);
    assert.equal(creates,1);
    await ownership.updateOperations(d=>{d.operations.op1.directoryKey="missing";});
    await assert.rejects(provisionAgent({operations,ownership,host,verified:{operationId:"op1",appId:"cli_app",ownerOpenId:"owner"},profile,directories:dirs}),/Directory configuration changed/);
    assert.equal(creates,1);
  } finally {await operations.close();await catalog.close();await legacy.close();await rm(root,{recursive:true,force:true});}
});

test("B3-返工2 automatic directory selection survives persistence even when a preset names the same path", async()=>{
  const root=await mkdtemp(join(tmpdir(),"b3-auto-key-"));
  let operations=new BotOperationsStore({root}); const catalog=new BotCatalogStore({root}); const legacy=new StateStore({root});
  try {
    await operations.load();await catalog.load();await legacy.load();
    const {planAutoDirectory}=await import("../../server/store/provision-directory.ts");
    const autoPath=await planAutoDirectory(root,"Bot","op1");
    const dirs={version:1 as const,directories:[{key:"preset",name:"Preset",path:autoPath}],autoCreateRoot:root};
    const planned=await prepareProvision({role:"Bot",profile:"low",cwd:"__auto__"},createSetupSnapshot([profile],dirs),[profile],dirs,"op1");
    await acceptProvision(operations,{id:"op1",managerAppId:"cli_manager",managerOwnerOpenId:"manager",formMessageId:"form",description:"",...planned});
    await operations.update(d=>{d.operations.op1.phase="verifying_owner";d.operations.op1.appId="cli_app";});
    await operations.close();operations=new BotOperationsStore({root});await operations.load();
    assert.equal(operations.get().operations.op1.directoryKey,"__auto__");
    const ownership=new AgentOwnership({operations,catalog,legacy}); let agent:AgentReadback|undefined;let creates=0;
    const host:ProvisionAgentHost={async read(){return agent?{kind:"found",agent}:{kind:"absent"};},async create(request){creates++;agent={id:request.agentId,cwd:request.cwd,config:request.config,background:true,archived:false,operationId:request.operationId,appId:request.appId,ownerOpenId:request.ownerOpenId};}};
    const result=await provisionAgent({operations,ownership,host,verified:{operationId:"op1",appId:"cli_app",ownerOpenId:"owner"},profile,directories:dirs,newId:()=>"agent-1"});
    assert.equal(result.kind,"ready");assert.equal(creates,1);
  } finally {await operations.close();await catalog.close();await legacy.close();await rm(root,{recursive:true,force:true});}
});
