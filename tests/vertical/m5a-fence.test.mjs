import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { FakeLark } from "../fakes/fake-lark.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { createRoleRuntime } from "../../server/runtime.ts";
test("M5a-R1-02 stop deadline fences pending state.json publish", async t => {
  const appId = "cli_0000000000000507";
  const root = await mkdtemp(join(tmpdir(), "m5a-review-fence-"));
  const storage = assembleStorage(root, appId), lark = new FakeLark();
  const runtime = createRoleRuntime({ appId, target: null }, storage, {
    home: root, claimApplication: async () => async () => {}, feishuForApp: async () => lark.deps,
    connectRole: async () => ({ connected: () => true, close: async () => {} }),
  });
  await storage.secrets.write({ appId, appSecret: "fixture" });
  await storage.state.update(state => { state.f6AppId = appId; });
  const destination = join(storage.root, "state.json");
  const before = await readFile(destination, "utf8");
  await runtime.start();
  const publish = Promise.withResolvers(), entered = Promise.withResolvers();
  const originalRename = fsPromises.rename;
  fsPromises.rename = async (from, to) => {
    if (to === destination) { entered.resolve(); await publish.promise; }
    return originalRename(from, to);
  };
  syncBuiltinESMExports();
  t.after(async () => { publish.resolve(); fsPromises.rename = originalRename; syncBuiltinESMExports();
    await runtime.dispose(); await rm(root, {recursive:true, force:true}); });
  const writing = storage.state.update(state => { state.f6AppId = null; }).then(() => "written", () => "rejected");
  await entered.promise;
  const started = performance.now();
  await runtime.stop();
  const stopMilliseconds = Math.round(performance.now() - started);
  assert.ok(stopMilliseconds < 1800);
  assert.equal(await readFile(destination, "utf8"), before);
  publish.resolve();
  const lateResult = await writing;
  const changedAfterStop = await readFile(destination, "utf8") !== before;
  console.log({ stopMilliseconds, lateResult, changedAfterStop });
  assert.equal(changedAfterStop, false, "old in-flight rename must be revoked by the stop deadline");
  assert.equal(lateResult, "rejected");
  await runtime.start();
  await storage.state.update(state => { state.f6AppId = null; });
  assert.notEqual(await readFile(destination, "utf8"), before, "new generation can publish after cleanup");
});

test("M5a-R2-04a slow temporary-file unlink cannot extend stop past the outside deadline", {timeout:8000}, async t => {
  const appId = "cli_0000000000000591", root = await mkdtemp(join(tmpdir(),"m5a-revoke-"));
  const storage=assembleStorage(root,appId), lark=new FakeLark();
  const runtime=createRoleRuntime({appId,target:null},storage,{
    home:root, claimApplication:async()=>async()=>{}, feishuForApp:async()=>lark.deps,
    connectRole:async()=>({connected:()=>true,close:async()=>{}})
  });
  await storage.secrets.write({appId,appSecret:"fixture"});
  await storage.state.update(state=>{state.f6AppId=appId});
  await runtime.start();
  const destination=join(storage.root,"state.json");
  const renameGate=Promise.withResolvers(), renameEntered=Promise.withResolvers();
  const unlinkGate=Promise.withResolvers(), unlinkEntered=Promise.withResolvers();
  const unlinked = Promise.withResolvers();
  let source;
  const origRename=fsPromises.rename, origRm=fsPromises.rm;
  fsPromises.rename=async(from,to)=>{
    if(to===destination){ source=from; renameEntered.resolve(); await renameGate.promise; }
    return origRename(from,to);
  };
  fsPromises.rm=async(path,...opts)=>{
    if(path===source){ unlinkEntered.resolve(); await unlinkGate.promise; }
    try { return await origRm(path, ...opts); } finally { if (path === source) unlinked.resolve(); }
  };
  syncBuiltinESMExports();
  t.after(async()=>{renameGate.resolve();unlinkGate.resolve();fsPromises.rename=origRename;fsPromises.rm=origRm;syncBuiltinESMExports();
    await runtime.dispose(); await rm(root,{force:true,recursive:true});});
  const writing=storage.state.update(state=>{state.f6AppId=null}).catch(()=>{});
  await renameEntered.promise;
  const began=performance.now();
  const stop=runtime.stop();
  const boundary=await Promise.race([stop.then(()=>"returned"),new Promise(resolve=>setTimeout(()=>resolve("still pending"),1800))]);
  console.log("unlink deadline", {boundary, elapsed:Math.round(performance.now()-began)});
  await unlinkEntered.promise;
  try {
    assert.equal(boundary, "returned");
  } finally {
    unlinkGate.resolve();
    await stop;
    await unlinked.promise;
    renameGate.resolve();
    await writing;
  }
});

test("M5a-R2-04b one EBUSY from the fence can be retried after the old rename settles", {timeout:8000}, async t => {
  const appId="cli_0000000000000592", root=await mkdtemp(join(tmpdir(),"m5a-r1-unlink-"));
  const storage=assembleStorage(root,appId), lark=new FakeLark();
  let releases=0, attempts=0;
  const runtime=createRoleRuntime({appId,target:null},storage,{
    home:root, claimApplication:async()=>async()=>{ releases++; }, feishuForApp:async()=>lark.deps,
    connectRole:async()=>({connected:()=>true,close:async()=>{}})
  });
  await storage.secrets.write({appId,appSecret:"fixture"});
  await storage.state.update(state=>{state.f6AppId=appId});
  await runtime.start();
  const destination=join(storage.root,"state.json");
  const renameGate=Promise.withResolvers(), renameEntered=Promise.withResolvers();
  let source;
  const origRename=fsPromises.rename, origRm=fsPromises.rm;
  fsPromises.rename=async(from,to)=>{
    if(to===destination){ source=from; renameEntered.resolve(); await renameGate.promise; }
    return origRename(from,to);
  };
  fsPromises.rm=async(path,...opts)=>{
    if(path===source && ++attempts===1) throw Object.assign(new Error("one transient EBUSY"),{code:"EBUSY"});
    return origRm(path,...opts);
  };
  syncBuiltinESMExports();
  t.after(async()=>{renameGate.resolve();fsPromises.rename=origRename;fsPromises.rm=origRm;syncBuiltinESMExports();
    await storage.close(); await rm(root,{force:true,recursive:true});});
  const writing=storage.state.update(state=>{state.f6AppId=null}).catch(()=>{});
  await renameEntered.promise;
  const firstStop = await runtime.stop().then(() => "returned", error => error.code);
  assert.equal(releases, 0);
  renameGate.resolve(); await writing;
  await new Promise(resolve=>setTimeout(resolve,80));
  const retry=await runtime.stop().then(()=> "closed",error => error.code);
  const start=await runtime.start().then(()=> "started", error => error.code);
  console.log("unlink retry", {retry,start,releases,attempts});
  assert.equal(retry,"closed","stop must retry after a transient unlink failure");
  assert.equal(firstStop, "returned");
  assert.equal(releases,1);
  assert.equal(start,"started");
});
