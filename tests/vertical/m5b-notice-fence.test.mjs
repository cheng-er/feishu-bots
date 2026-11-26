import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { NoticeStore } from "../../server/store/event-inbox.ts";
import { createNoticeManager } from "../../server/notices/manager.ts";
import { createRoleRuntime } from "../../server/runtime.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { FakeLark } from "../fakes/fake-lark.ts";

test("M5b-G6-10 compatibility notices retain their asynchronous Windows rename path", async t => {
  const root=await mkdtemp(join(tmpdir(),"m5b-g6-legacy-")), file=join(root,"notices.json");
  const appId="cli_0000000000000743",boundAt="2026-01-01T00:00:00.000Z";
  const binding={agentId:"agent",chatId:"group",ownerOpenId:"owner",boundAt};
  const declaration={version:1,appId,bindings:[{bindingId:"test",agentId:"agent",chatId:"group",boundAt}],roleSlots:[],capabilities:[{bindingId:"test",capability:"notify"}],routes:[],producers:[]};
  const gate=Promise.withResolvers(), entered=Promise.withResolvers(), rename=fsPromises.rename;
  const source={sendCard:async()=>{entered.resolve();await gate.promise;return {kind:"sent",messageId:"test"};}};
  let asyncRenames=0;
  fsPromises.rename=async(from,to)=>{if(to===file)asyncRenames++;return rename(from,to);};syncBuiltinESMExports();
  const manager=createNoticeManager({root,clock:{now:()=>new Date().toISOString(),setTimeout,clearTimeout},declaration:()=>declaration,
    readSession:()=>({kind:"ready",appId,generation:1,source,bindings:[binding]})});
  t.after(async()=>{gate.resolve();await manager.closeAndDrain();fsPromises.rename=rename;syncBuiltinESMExports();await rm(root,{recursive:true,force:true});});
  await manager.resume();
  const result=await manager.submitTool({agentId:"agent",background:false,input:{requestId:"10000000-0000-4000-8000-000000000011",text:"fixture"}});
  assert.equal(result.status,"queued");
  assert.ok(asyncRenames>0,"compatibility path uses asynchronous rename");
  await entered.promise;
});

test("M5b-G6-07 revocation during queue publication prevents any notice record or send", async t => {
  const root=await mkdtemp(join(tmpdir(),"m5b-g6-revoke-")), file=join(root,"notices.json");
  const appId="cli_0000000000000742", boundAt="2026-01-01T00:00:00.000Z";
  const binding={agentId:"agent",chatId:"group",ownerOpenId:"owner",boundAt};
  const declaration={version:1,appId,bindings:[{bindingId:"test",agentId:"agent",chatId:"group",boundAt}],roleSlots:[],capabilities:[{bindingId:"test",capability:"notify"}],routes:[],producers:[]};
  let current=[binding], sends=0;
  const source={sendCard:async()=>{sends++;return {kind:"sent",messageId:"test"};}};
  const manager=createNoticeManager({root,fenceWrites:true,clock:{now:()=>new Date().toISOString(),setTimeout,clearTimeout},declaration:()=>declaration,
    readSession:()=>({kind:"ready",appId,generation:1,source,bindings:current})});
  await manager.resume();
  const entered=Promise.withResolvers(), gate=Promise.withResolvers(), open=fsPromises.open;
  fsPromises.open=async(path,...args)=>{const handle=await open(path,...args);if(String(path).startsWith(file+".")){
    const close=handle.close.bind(handle);handle.close=async()=>{await close();entered.resolve();await gate.promise;};}return handle;};
  syncBuiltinESMExports();
  t.after(async()=>{gate.resolve();fsPromises.open=open;syncBuiltinESMExports();await manager.closeAndDrain();await rm(root,{recursive:true,force:true});});
  const pending=manager.submitTool({agentId:"agent",background:false,input:{requestId:"10000000-0000-4000-8000-000000000001",text:"fixture"}});
  await entered.promise;
  current=[];
  gate.resolve();
  const result=await pending;
  assert.equal(result.status,"rejected");
  assert.equal(manager.counts().items,0);
  assert.equal(sends,0);
  await assert.rejects(readFile(file,"utf8"),{code:"ENOENT"});
  fsPromises.open=open;syncBuiltinESMExports();
  current=[binding];
  const accepted=await manager.submitTool({agentId:"agent",background:false,input:{requestId:"10000000-0000-4000-8000-000000000002",text:"fixture"}});
  assert.equal(accepted.status,"queued");
  for(let i=0;i<100 && sends===0;i++)await new Promise(resolve=>setTimeout(resolve,5));
  assert.equal(sends,1);
});

test("M5b-G6-01 notice publication has no asynchronous rename across the stop fence", async t => {
  const root = await mkdtemp(join(tmpdir(), "m5b-notice-fence-"));
  const file = join(root, "notices.json");
  const store = new NoticeStore({ root });
  await store.load();
  const rename = fsPromises.rename;
  let asyncRenames = 0;
  fsPromises.rename = async (from, to) => { if (to === file) asyncRenames++; return rename(from, to); };
  syncBuiltinESMExports();
  t.after(async () => { fsPromises.rename = rename; syncBuiltinESMExports(); await rm(root, {recursive:true,force:true}); });
  await store.update(data => { data.events = []; });
  const before = await readFile(file, "utf8");
  assert.equal(asyncRenames, 0, "publication must be synchronous with the fence check");
  await store.close();
  await assert.rejects(store.update(data => { data.events = []; }));
  assert.equal(await readFile(file, "utf8"), before);
  const reopened = new NoticeStore({ root });
  await reopened.load();
  assert.deepEqual(reopened.get().events, []);
  await reopened.close();
});

test("M5b-G6-06 role keeps application lease while notice cleanup is pending", {timeout:8000}, async t => {
  const root = await mkdtemp(join(tmpdir(), "m5b-g6-lease-"));
  const appId = "cli_0000000000000741", owner = "owner", boundAt = "2026-01-01T00:00:00.000Z";
  const storage = assembleStorage(root, appId), lark = new FakeLark();
  const gate = Promise.withResolvers(), entered = Promise.withResolvers();
  const originalDrain = NoticeStore.prototype.drain;
  t.mock.method(NoticeStore.prototype, "drain", async function() { entered.resolve(); await gate.promise; return originalDrain.call(this); });
  let claims = 0, releases = 0;
  const runtime = createRoleRuntime({ appId, name:"fixture", description:"", origin:"import", enabled:true,
    managedBy:{appId,openId:owner}, target:{agentId:"agent",ownerOpenId:owner,boundAt,cwd:root} }, storage, {
    home:root, claimApplication:async()=>{claims++;return async()=>{releases++;};}, feishuForApp:async()=>lark.deps,
    connectRole:async()=>({connected:()=>true,close:async()=>{},agent:{receiptsSupported:async()=>true,snapshot:async()=>({archived:false,busy:false})}}),
  });
  t.after(async()=>{gate.resolve();await runtime.dispose();await rm(root,{recursive:true,force:true});});
  await storage.secrets.write({appId,appSecret:"fixture"});
  await storage.state.update(state=>{state.f6AppId=appId;state.verifiedFeishuIdentity={appId,openId:owner,verifiedAt:boundAt};});
  await runtime.start();
  const stopping=runtime.stop();
  await entered.promise;
  await stopping;
  assert.equal(releases,0);
  const restarting=runtime.start();
  await new Promise(resolve=>setTimeout(resolve,30));
  assert.equal(claims,1);
  gate.resolve();
  await restarting;
  assert.equal(releases,1);
  assert.equal(claims,2);
});

test("M5b-G6-03 role cleanup fences immediately and waits for its old write chain", async t => {
  const root = await mkdtemp(join(tmpdir(), "m5b-notice-drain-"));
  t.after(() => rm(root, {recursive:true,force:true}));
  const store = new NoticeStore({root});
  await store.load();
  const gate = Promise.withResolvers(), entered = Promise.withResolvers();
  const drain = store.drain.bind(store);
  store.drain = async () => { entered.resolve(); await gate.promise; await drain(); };
  t.after(() => gate.resolve());
  const manager = createNoticeManager({root,store,clock:{now:()=>new Date().toISOString(),setTimeout,clearTimeout},readSession:()=>({kind:"stopped"})});
  const cleanup = manager.closeAndDrain();
  await entered.promise;
  await assert.rejects(store.update(data => {data.events = [];}));
  assert.equal(await Promise.race([cleanup.then(()=>"released"),new Promise(resolve=>setTimeout(()=>resolve("held"),30))]),"held");
  gate.resolve();
  await cleanup;
});

test("M5b-G6-02 a stopped notice write cannot publish a prepared temporary file", async t => {
  const root = await mkdtemp(join(tmpdir(), "m5b-notice-stop-"));
  const file = join(root, "notices.json");
  const store = new NoticeStore({ root });
  await store.load();
  await store.update(data => { data.events = []; });
  const before = await readFile(file, "utf8");
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const open = fsPromises.open;
  fsPromises.open = async (path, ...args) => {
    const handle = await open(path, ...args);
    if (String(path).startsWith(file + ".")) {
      const close = handle.close.bind(handle);
      handle.close = async () => { await close(); entered.resolve(); await release.promise; };
    }
    return handle;
  };
  syncBuiltinESMExports();
  t.after(async () => { release.resolve(); fsPromises.open = open; syncBuiltinESMExports(); await rm(root, {recursive:true,force:true}); });
  const writing = store.update(data => { data.events = []; }).then(() => "published", () => "rejected");
  await entered.promise;
  await store.close();
  release.resolve();
  assert.equal(await writing, "rejected");
  assert.equal(await readFile(file, "utf8"), before);
  await store.drain();
});
