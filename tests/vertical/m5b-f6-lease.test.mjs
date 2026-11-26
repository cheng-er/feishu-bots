import assert from "node:assert/strict";
import {mkdtemp,readFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {assembleStorage} from "../../server/store/paths.ts";
import {createRoleRuntime} from "../../server/runtime.ts";
import {FakeLark} from "../fakes/fake-lark.ts";

test("M5b-F6-07 startup never recovers an operation before acquiring the application lease",async t=>{
  const root=await mkdtemp(join(tmpdir(),"m5b-f6-lease-")),appId="cli_0000000000000751",owner="owner",now="2026-01-01T00:00:00.000Z";
  const storage=assembleStorage(root,appId),lark=new FakeLark(),id="10000000-0000-4000-8000-000000000001";
  await storage.secrets.write({appId,appSecret:"fixture"});
  await storage.state.update(state=>{state.f6AppId=appId;state.verifiedFeishuIdentity={appId,openId:owner,verifiedAt:now};
    state.groupCreations.push({id,uuid:id,appId,agentId:"agent",openId:owner,name:"fixture",chatId:null,external:null,state:"creating",code:null,createdAt:now,updatedAt:now,revision:1,createAttempts:1,retryNotBefore:null});});
  const path=join(storage.root,"state.json"),before=await readFile(path,"utf8");
  const runtime=createRoleRuntime({appId,name:"test",description:"",origin:"import",enabled:true,managedBy:{appId,openId:owner},target:{agentId:"agent",ownerOpenId:owner,boundAt:now,cwd:root}},storage,{
    home:root,claimApplication:async()=>{throw Error("lease unavailable");},feishuForApp:async()=>lark.deps,
  });
  t.after(async()=>{await runtime.dispose();await rm(root,{recursive:true,force:true});});
  await runtime.start();
  assert.equal(await readFile(path,"utf8"),before);
});
