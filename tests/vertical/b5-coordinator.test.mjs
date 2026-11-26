import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setImmediate as turn } from "node:timers/promises";
import { assembleStorage } from "../../server/store/paths.ts";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";
import { createBotCoordinator } from "../../server/bots/coordinator.ts";
import { FakeLark, wireEvent } from "../fakes/fake-lark.ts";
const manager = "cli_0000000000000001", app = "cli_0000000000000002", opId = "00000000-0000-4000-8000-000000000001";
const verifiedAt = "2026-01-01T00:00:00.000Z";

test("B5-08 pending operation never starts a catalog role that already has a dispatch target", async t => {
  const root = await mkdtemp(join(tmpdir(), "b5-conflict-"));
  const storage = assembleStorage(root, app);
  await storage.secrets.write({ appId: app, appSecret: "fixture-secret" });
  await storage.state.load();
  await storage.state.update(s => { s.f6AppId = app; s.verifiedFeishuIdentity = { appId: app, openId: "creator", verifiedAt }; });
  await storage.close();
  await writeFile(join(root, "bots.v2.json"), JSON.stringify({ version: 2, legacy: null, apps: { [app]: {
    appId: app, name: "test", description: "", origin: "register", enabled: true,
    managedBy: { appId: manager, openId: "manager" }, target: { agentId: "agent", cwd: root, ownerOpenId: "creator", boundAt: verifiedAt },
  } } }));
  const ops = new BotOperationsStore({ root }); await ops.load();
  await ops.update(d => { d.operations[opId] = { id: opId, managerAppId: manager, managerOwnerOpenId: "manager", managerVerifiedAt: verifiedAt, formMessageId: "form", phase: "verifying_owner", name: "test", description: "", profileId: "p", profileFingerprint: "fp", cwd: root, appId: app }; }); await ops.close();
  const fake = new FakeLark();
  const legacy = { start: async () => {}, dispose: async () => {}, status: () => ({ state: "running" }), connectionStatus: () => ({ appId: manager, connection: "ready" }) };
  const coordinator = createBotCoordinator({ root, home: root, feishuForApp: async () => fake.deps,
    connectRole: async () => ({ connected: () => true, close: async () => {} }), claimApplication: async () => async () => {} }, () => legacy);
  t.after(async () => { await coordinator.dispose(); await rm(root, { recursive: true, force: true }); });
  await coordinator.start();
  assert.equal(coordinator.status(app)?.repair, "identity");
  assert.equal(fake.started, 0);
});

for (const fail of [false, true]) test(`B5-stop pending provisioning ${fail ? "rejects" : "succeeds"} after disposal starts`, async t => {
  const root = await mkdtemp(join(tmpdir(), "b5-stop-"));
  const legacyStorage = assembleStorage(root), roleStorage = assembleStorage(root, app);
  await legacyStorage.state.load();
  await legacyStorage.state.update(s => { s.f6AppId = manager; s.verifiedFeishuIdentity = { appId: manager, openId: "manager", verifiedAt }; });
  await roleStorage.secrets.write({ appId: app, appSecret: "fixture-secret" });
  await legacyStorage.close(); await roleStorage.close();
  const ops = new BotOperationsStore({ root }); await ops.load();
  await ops.update(d => { d.operations[opId] = { id: opId, managerAppId: manager, managerOwnerOpenId: "manager", managerVerifiedAt: verifiedAt, formMessageId: "form", phase: "verifying_owner", name: "test", description: "", profileId: "p", profileFingerprint: "fp", cwd: root, appId: app, creatorOpenId: "creator", agentOwnerOpenId: "creator" }; }); await ops.close();
  let enteredResolve, releaseResolve;
  const entered = new Promise(resolve => { enteredResolve = resolve; });
  const gate = new Promise(resolve => { releaseResolve = resolve; });
  const fake = new FakeLark();
  const legacy = { start: async () => {}, dispose: async () => {}, status: () => ({ state: "running" }), connectionStatus: () => ({ appId: manager, connection: "ready" }), takeProvisionStorage: () => undefined };
  const coordinator = createBotCoordinator({ root, home: root, feishuForApp: async () => { enteredResolve(); await gate; if (fail) throw new Error("late failure"); return fake.deps; }, connectRole: async () => ({ connected: () => true, close: async () => {} }), claimApplication: async () => async () => {} }, () => legacy);
  t.after(async () => { releaseResolve(); await coordinator.dispose(); await rm(root, { recursive: true, force: true }); });
  const start = coordinator.start();
  await entered;
  const stop = coordinator.dispose();
  releaseResolve();
  await Promise.all([start, stop]);
  assert.equal(fake.started, 0, "stopped coordinator must not open a late connection");
});

test('B5 coordinator binds creator and recovers owner after restart without a challenge', async t => {
 const root=await mkdtemp(join(tmpdir(),'b5-restart-')); const legacyStorage=assembleStorage(root), roleStorage=assembleStorage(root,app);
 await legacyStorage.state.load(); await legacyStorage.state.update(s=>{s.f6AppId=manager;s.verifiedFeishuIdentity={appId:manager,openId:'manager',verifiedAt};}); await roleStorage.secrets.write({appId:app,appSecret:'fixture-secret'}); await legacyStorage.close(); await roleStorage.close();
 const ops=new BotOperationsStore({root}); await ops.load(); await ops.update(d=>{d.operations[opId]={id:opId,managerAppId:manager,managerOwnerOpenId:'manager',managerVerifiedAt:verifiedAt,formMessageId:'form',phase:'verifying_owner',name:'test',description:'',profileId:'p',profileFingerprint:'fp',cwd:root,appId:app,creatorOpenId:'creator',agentOwnerOpenId:'creator'};}); await ops.close();
 const legacy={start:async()=>{},dispose:async()=>{},status:()=>({state:'running'}),connectionStatus:()=>({appId:manager,connection:'ready'}),takeProvisionStorage:()=>undefined};
 const make=()=>createBotCoordinator({root,home:root,feishuForApp:async()=>new FakeLark().deps,connectRole:async()=>({connected:()=>true,close:async()=>{}}),claimApplication:async()=>async()=>{}},()=>legacy);
 let coordinator=make(); t.after(async()=>{await coordinator.dispose();await rm(root,{recursive:true,force:true});});
 await coordinator.start(); assert.equal(coordinator.status(app).mode,"verified"); await coordinator.dispose(); coordinator=make(); await coordinator.start(); assert.equal(coordinator.status(app).mode,"verified"); await coordinator.dispose();
 const saved=assembleStorage(root,app); await saved.state.load(); assert.equal(saved.state.get().verifiedFeishuIdentity.openId,'creator'); assert.equal(saved.state.get().feishuIdentityChallenge,null); await saved.close();
});



import { StateStore } from "../../server/store/state-store.ts";
import { readFile } from "node:fs/promises";

const fixture = async t => {
  const root = await mkdtemp(join(tmpdir(), "b5-review-fixture-"));
  t.after(() => rm(root,{recursive:true,force:true}));
  const legacyStorage = assembleStorage(root), roleStorage = assembleStorage(root, app);
  await legacyStorage.state.update(s => {
    s.f6AppId=manager;
    s.verifiedFeishuIdentity={appId:manager,openId:"manager",verifiedAt};
  });
  await roleStorage.secrets.write({appId:app,appSecret:"fixture-secret"});
  await legacyStorage.close(); await roleStorage.close();
  const ops = new BotOperationsStore({root});
  await ops.load();
  await ops.update(d => { d.operations[opId]={id:opId,managerAppId:manager,
    managerOwnerOpenId:"manager",managerVerifiedAt:verifiedAt,formMessageId:"form",
    phase:"verifying_owner",name:"test",description:"",profileId:"p",profileFingerprint:"fp",
    cwd:root,appId:app,creatorOpenId:"creator",agentOwnerOpenId:"creator"}; });
  await ops.close();
  const legacy = {start:async()=>{},dispose:async()=>{},status:()=>({state:"running"}),
    connectionStatus:()=>({appId:manager,connection:"ready"}),takeProvisionStorage:()=>undefined};
  return {root, statePath:join(root,"apps",app,"state.json"), make: (feishuForApp, clock) =>
    createBotCoordinator({root,home:root,feishuForApp,clock,
      connectRole:async()=>({connected:()=>true,close:async()=>{}}),
      claimApplication:async()=>async()=>{}},()=>legacy)};
};

for (const fail of [false,true]) test("review handoff old adapter " + (fail ? "rejection" : "success"), async t => {
  const f = await fixture(t);
  const oldFake = new FakeLark(), newFake = new FakeLark();
  const entered = Promise.withResolvers(), gate = Promise.withResolvers();
  const old = f.make(async () => { entered.resolve(); await gate.promise;
    if (fail) throw new Error("late fixture failure"); return oldFake.deps; });
  const overlapping = f.make(async () => newFake.deps);
  const next = f.make(async () => newFake.deps);
  const starting = old.start();
  try {
    await entered.promise;
    const before = await readFile(f.statePath,"utf8");
    const stopping=old.dispose();
    await assert.rejects(overlapping.start(), {code:"EADDRINUSE"});
    gate.resolve();
    await Promise.all([starting,stopping]);
    assert.equal(oldFake.started,0);
    assert.equal(await readFile(f.statePath,"utf8"),before);
    await next.start();
    assert.equal(next.status(app).connection,"ready");
    assert.equal(newFake.started,1);
    assert.equal(await readFile(f.statePath,"utf8"),before);
  } finally { gate.resolve(); await Promise.all([starting,old.dispose(),overlapping.dispose(),next.dispose()]); }
});

test("review stopped binding writes no state file", {timeout:8000}, async t => {
  const f=await fixture(t);
  const fake=new FakeLark(), entered=Promise.withResolvers(), gate=Promise.withResolvers();
  const raw=StateStore.prototype.update;
  let pause=true;
  const old=f.make(async()=>fake.deps);
  StateStore.prototype.update=function(mutator) {
    if (pause) {
      pause=false;
      entered.resolve();
      return gate.promise.then(()=>raw.call(this,mutator));
    }
    return raw.call(this,mutator);
  };
  const starting=old.start();
  try {
    await entered.promise;
    const stopping=old.dispose();
    gate.resolve();
    await Promise.all([starting,stopping]);
    assert.equal(fake.started,0);
    await assert.rejects(readFile(f.statePath),{code:"ENOENT"});
  } finally { gate.resolve(); StateStore.prototype.update=raw; await Promise.all([starting,old.dispose()]); }
});

test("review disabled role is not started by a queued refresh", {timeout:8000}, async t => {
  const f=await fixture(t);
  const fake=new FakeLark(), entered=Promise.withResolvers(), gate=Promise.withResolvers();
  const raw=StateStore.prototype.update;
  let pause=true;
  const coordinator=f.make(async()=>fake.deps);
  StateStore.prototype.update=function(mutator) {
    if (pause) {
      pause=false;
      entered.resolve();
      return gate.promise.then(()=>raw.call(this,mutator));
    }
    return raw.call(this,mutator);
  };
  const starting=coordinator.start();
  try {
    await entered.promise;
    await coordinator.setEnabled(app,false);
    gate.resolve();
    await starting;
    const catalog=JSON.parse(await readFile(join(f.root,"bots.v2.json"),"utf8"));
    assert.equal(catalog.apps[app].enabled,false);
    assert.equal(fake.started,0,"disabled app must not open a websocket");
  } finally { gate.resolve(); StateStore.prototype.update=raw; await Promise.all([starting,coordinator.dispose()]); }
});


test("review manager rebind during provisioning prevents late start", {timeout:8000}, async t => {
  const f=await fixture(t);
  const fake=new FakeLark(), entered=Promise.withResolvers(), gate=Promise.withResolvers();
  const raw=StateStore.prototype.update;
  let pause=true;
  const coordinator=f.make(async()=>fake.deps);
  StateStore.prototype.update=function(mutator) {
    if (pause) {
      pause=false;
      entered.resolve();
      return gate.promise.then(()=>raw.call(this,mutator));
    }
    return raw.call(this,mutator);
  };
  const starting=coordinator.start();
  try {
    await entered.promise;
    // Change the live manager view returned by the coordinator's StateStore.
    const previous=StateStore.prototype.get;
    StateStore.prototype.get=function() {
      const snapshot=previous.call(this);
      if (snapshot.verifiedFeishuIdentity?.appId===manager) {
        snapshot.verifiedFeishuIdentity.verifiedAt="2026-01-02T00:00:00.000Z";
      }
      return snapshot;
    };
    try {
      gate.resolve();
      await starting;
      const stored=JSON.parse(await readFile(f.statePath,"utf8"));
      assert.equal(stored.verifiedFeishuIdentity,null);
      assert.equal(fake.started,0,"old manager generation must not start an unverified socket");
    } finally { StateStore.prototype.get=previous; }
  } finally { gate.resolve(); StateStore.prototype.update=raw; await Promise.all([starting,coordinator.dispose()]); }
});


test("review restart between catalog commit and identity commit promotes runtime mode", {timeout:8000}, async t => {
  const f=await fixture(t);
  await writeFile(join(f.root,"bots.v2.json"),JSON.stringify({version:2,legacy:null,apps:{[app]:{
    appId:app,name:"test",description:"",origin:"register",enabled:true,target:null,
    managedBy:{appId:manager,openId:"manager"}
  }}}));
  const fake=new FakeLark(), coordinator=f.make(async()=>fake.deps);
  try {
    await coordinator.start();
    const persisted=JSON.parse(await readFile(f.statePath,"utf8"));
    assert.equal(persisted.verifiedFeishuIdentity.openId,"creator");
    assert.equal(coordinator.status(app)?.mode,"verified");
  } finally { await coordinator.dispose(); }
});

function pausePublication(path) {
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const open = fs.open;
  fs.open = async (temporary, ...args) => {
    const handle = await open(temporary, ...args);
    if (typeof temporary === "string" && temporary.startsWith(path + ".") && temporary.endsWith(".tmp")) {
      const close = handle.close.bind(handle);
      handle.close = async () => {
        await close();
        entered.resolve();
        await gate.promise;
      };
    }
    return handle;
  };
  syncBuiltinESMExports();
  return { entered: entered.promise, release: gate.resolve, restore() {
    fs.open = open;
    syncBuiltinESMExports();
  } };
}

function withLiveManager(root, feishuForApp) {
  let state;
  let closedHosts = 0;
  const coordinator = createBotCoordinator({
    root, home: root, feishuForApp,
    connectRole: async () => ({ connected: () => true, close: async () => { closedHosts++; } }),
    claimApplication: async () => async () => {},
  }, deps => ({
    start: async () => { state = (await deps.prepareStorage()).state; },
    dispose: async () => {},
    status: () => ({ state: "running" }),
    connectionStatus: () => ({ appId: manager, connection: "ready" }),
    takeProvisionStorage: () => undefined,
  }));
  return { coordinator, closedHosts: () => closedHosts, rebind: () => state.update(draft => {
    draft.verifiedFeishuIdentity.verifiedAt = "2026-01-02T00:00:00.000Z";
  }) };
}

for (const invalidate of ["stop", "rebind", "stop during migration"]) {
  test(`B5-返工2 R1 ${invalidate} prevents publication of a staged catalog entry`, { timeout: 8000 }, async t => {
    const { root } = await fixture(t);
    const path = join(root, "bots.v2.json");
    const before = JSON.stringify({ version: 2, legacy: { layout: "root" }, apps: {} });
    if (invalidate !== "stop during migration") await writeFile(path, before);
    const fake = new FakeLark();
    const { coordinator, rebind } = withLiveManager(root, async () => fake.deps);
    const pause = pausePublication(path);
    const starting = coordinator.start();
    let stopping;
    try {
      await pause.entered;
      if (invalidate.startsWith("stop")) {
        stopping = coordinator.dispose();
        await turn();
      } else await rebind();
      pause.release();
      await Promise.all([starting, stopping]);
      assert.equal(fake.started, 0);
      if (invalidate === "stop during migration") await assert.rejects(readFile(path), { code: "ENOENT" });
      else assert.equal(await readFile(path, "utf8"), before);
    } finally {
      pause.release();
      try { await Promise.all([starting, coordinator.dispose()]); }
      finally { pause.restore(); }
    }
  });
}

test("B5-返工2 R2 rebind prevents publication of a staged creator identity", { timeout: 8000 }, async t => {
  const { root, statePath } = await fixture(t);
  const fake = new FakeLark();
  const { coordinator, rebind } = withLiveManager(root, async () => fake.deps);
  const pause = pausePublication(statePath);
  const starting = coordinator.start();
  try {
    await pause.entered;
    await rebind();
    pause.release();
    await starting;
    assert.equal(fake.started, 0);
    await assert.rejects(readFile(statePath), { code: "ENOENT" });
  } finally {
    pause.release();
    try { await Promise.all([starting, coordinator.dispose()]); }
    finally { pause.restore(); }
  }
});

for (const boundary of ["adapter", "channel bot info", "socket start", "disable during adapter"]) {
  test(`B5-返工2 R3 invalidates startup at ${boundary}`, { timeout: 8000 }, async t => {
    const { root } = await fixture(t);
    const fake = new FakeLark();
    const entered = Promise.withResolvers();
    const gate = Promise.withResolvers();
    const pause = async () => {
      entered.resolve();
      await gate.promise;
    };
    let reads = 0;
    const adapter = {
      ...fake.deps,
      createClient: (...args) => {
        const client = fake.deps.createClient(...args);
        return { ...client, request: async request => {
          if (boundary === "channel bot info" && ++reads === 2) await pause();
          return client.request(request);
        } };
      },
      createWSClient: options => {
        const socket = fake.deps.createWSClient(options);
        return { ...socket, start: async args => {
          await socket.start(args);
          if (boundary === "socket start") await pause();
        } };
      },
    };
    const { coordinator, rebind, closedHosts } = withLiveManager(root, async () => {
      if (boundary.endsWith("adapter")) await pause();
      return adapter;
    });
    const starting = coordinator.start();
    let disabling;
    try {
      await entered.promise;
      if (boundary === "disable during adapter") {
        disabling = coordinator.setEnabled(app, false);
        await turn();
      } else await rebind();
      gate.resolve();
      await Promise.all([starting, disabling]);
      if (boundary === "socket start") {
        assert.equal(fake.started, 1);
        assert.ok(fake.closed > 0);
      } else assert.equal(fake.started, 0);
      assert.equal(coordinator.status(app).connection, "stopped");
      assert.equal(closedHosts(), ["channel bot info", "socket start"].includes(boundary) ? 1 : 0);
    } finally {
      gate.resolve();
      await Promise.all([starting, disabling, coordinator.dispose()]);
    }
  });
}
