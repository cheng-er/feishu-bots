import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSetupSnapshot } from "../../shared/provision.ts";
import { directoryFingerprint, profileFingerprint } from "../../server/paseo/provision-agent.ts";
const api = await import("../../server/bots/provision.ts") as Record<string, any>;

test("M3d-08 prepare validates latest snapshot and persists a directory plan without making it", async () => {
  assert.equal(typeof api.prepareProvision,"function");
  const root=await mkdtemp(join(tmpdir(),"m3d-prepare-"));
  try {
    const work=join(root,"work"); await mkdir(work);
    const profiles=[{id:"low",name:"Low",config:{provider:"codex",model:"m",thinkingOptionId:"low"}},{id:"high",name:"High",config:{provider:"codex",model:"m",thinkingOptionId:"high"}}];
    const dirs={version:1,directories:[{key:"work",name:"Work",path:work}],autoCreateRoot:root};
    const saved=createSetupSnapshot(profiles,dirs);
    const one=await api.prepareProvision({role:"Role",profile:"low",cwd:"work"},saved,profiles,dirs,"op1");
    assert.equal(one.cwd,work); assert.equal(one.profileFingerprint,profileFingerprint(profiles[0].config));
    assert.equal(one.directoryFingerprint,directoryFingerprint(dirs));
    const two=await api.prepareProvision({role:"Role",profile:"high",cwd:"__auto__"},saved,profiles,dirs,"op2");
    assert.notEqual(two.cwd,work); assert.equal(two.profileFingerprint,profileFingerprint(profiles[1].config));
    await assert.rejects(stat(two.cwd));
    await assert.rejects(api.prepareProvision({role:"Role",profile:"low",cwd:"work"},saved,profiles,{...dirs,directories:[]},"op1"));
    await rm(work,{recursive:true});
    await assert.rejects(api.prepareProvision({role:"Role",profile:"low",cwd:"work"},saved,profiles,dirs,"op1"));
  } finally {await rm(root,{recursive:true,force:true});}
});
