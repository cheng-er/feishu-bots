import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWizardSnapshot } from "../../shared/provision.ts";
import { directoryFingerprint } from "../../server/paseo/provision-agent.ts";
import { prepareWizardProvision } from "../../server/bots/provision.ts";

test("M3d-08 prepare validates live choices and persists a directory plan without making it",async()=>{
 const root=await mkdtemp(join(tmpdir(),"m3d-prepare-"));try{
  const work=join(root,"work");await mkdir(work);const dirs={version:1,directories:[{key:"work",name:"Work",path:work}],autoCreateRoot:root};
  const providers=[{provider:"codex",label:"Codex",enabled:true,status:"ready",modes:[{id:"auto",label:"Auto"}],models:[{id:"m",label:"Model",thinkingOptions:[{id:"low",label:"Low"},{id:"high",label:"High"}]}]}];
  const saved=createWizardSnapshot(providers,dirs);const input={role:"Role",directoryKey:"work",provider:"codex",model:"m",thinkingOptionId:"low",modeId:"auto"};
  const one=await prepareWizardProvision(input,saved,"op1");assert.equal(one.cwd,work);assert.equal(one.thinkingOptionId,"low");assert.equal(one.directoryFingerprint,directoryFingerprint(dirs));
  const two=await prepareWizardProvision({...input,directoryKey:"__auto__",thinkingOptionId:"high"},saved,"op2");assert.notEqual(two.cwd,work);assert.equal(two.thinkingOptionId,"high");await assert.rejects(stat(two.cwd));
  await assert.rejects(prepareWizardProvision({...input,model:"missing"},saved,"op1"));await rm(work,{recursive:true});await assert.rejects(prepareWizardProvision(input,saved,"op1"));
 }finally{await rm(root,{recursive:true,force:true});}
});
