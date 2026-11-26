import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import * as provision from "../../server/bots/provision.ts";
import * as shared from "../../shared/provision.ts";
import * as agent from "../../server/paseo/provision-agent.ts";
import {BotOperationsStore} from "../../server/store/bot-operations.ts";

const providers=[{provider:"codex",label:"Codex",enabled:true,status:"ready",modes:[{id:"auto",label:"Ask"},{id:"full-access",label:"Full"}],models:[{id:"m1",label:"Model",isDefault:true,thinkingOptions:[{id:"high",label:"High"}],defaultThinkingOptionId:"high"}]}];

test("B6-04 acceptance stores exact model choices without profile metadata",async()=>{
  const api=provision as Record<string,any>; assert.equal(typeof api.prepareWizardProvision,"function");
  const root=await mkdtemp(join(tmpdir(),"b6-prepare-")); const store=new BotOperationsStore({root}); await store.load();
  try {
    const dirs={version:1,directories:[{key:"work",name:"Work",path:root}]};const snapshot=(shared as any).createWizardSnapshot(providers,dirs);
    const input={role:"Bot",directoryKey:"work",provider:"codex",model:"m1",thinkingOptionId:"high",modeId:"auto"};
    const data=await api.prepareWizardProvision(input,snapshot,"op1");
    const result=await api.acceptProvision(store,{...data,id:"op1",managerAppId:"cli_manager",managerOwnerOpenId:"owner",formMessageId:"form",description:""});
    assert.equal(result.operation.provider,"codex");assert.equal(result.operation.model,"m1");assert.equal(result.operation.thinkingOptionId,"high");assert.equal(result.operation.modeId,"auto");
    assert.equal(Object.hasOwn(result.operation,"profileId"),false);assert.equal(Object.hasOwn(result.operation,"profileFingerprint"),false);
    await store.close();const reopened=new BotOperationsStore({root});await reopened.load();assert.equal(reopened.get().operations.op1.modeId,"auto");await reopened.close();
  }finally{await store.close();await rm(root,{recursive:true,force:true});}
});

test("B6-05 agent config uses stored provider and choices",()=>{
  const map=(agent as Record<string,any>).selectionAgentConfig;assert.equal(typeof map,"function");
  assert.deepEqual(map({provider:"codex",model:"m1",thinkingOptionId:"high",modeId:"auto"}),{provider:"codex/m1",thinkingOptionId:"high",modeId:"auto"});
  assert.deepEqual(map({provider:"opencode",model:"opencode/big-pickle"}),{provider:"opencode/opencode/big-pickle"});
});
