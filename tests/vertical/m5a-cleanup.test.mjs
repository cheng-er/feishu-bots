import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createRoleRuntime } from "../../server/runtime.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { FakeLark } from "../fakes/fake-lark.ts";
import { claimBotLease } from "../../server/bots/coordinator.ts";

test("M5a-25 role stop respects the deadline and retains the lease until old work closes", { timeout: 8000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "m5a-cleanup-"));
  const appId = "cli_0000000000000555", owner = "owner", boundAt = "2026-01-01T00:00:00.000Z";
  const storage = assembleStorage(root, appId), lark = new FakeLark(), gate = Promise.withResolvers();
  let closes = 0, claims = 0, releases = 0;
  const runtime = createRoleRuntime({ appId, name: "fixture", description: "", origin: "import", enabled: true,
    managedBy: { appId, openId: owner }, target: { agentId: "agent", ownerOpenId: owner, boundAt, cwd: root } }, storage, {
    home: root, claimApplication: async () => { claims++; return async () => { releases++; }; },
    feishuForApp: async () => lark.deps,
    connectRole: async () => ({ connected: () => true, close: async () => { if (++closes === 1) await gate.promise; },
      agent: { receiptsSupported: async () => true, snapshot: async () => ({ archived: false, busy: false }) } }),
  });
  t.after(async () => { gate.resolve(); await runtime.dispose(); await rm(root, { recursive: true, force: true }); });
  await storage.secrets.write({ appId, appSecret: "fixture" });
  await storage.state.update(state => { state.f6AppId = appId; state.verifiedFeishuIdentity = { appId, openId: owner, verifiedAt: boundAt }; });
  await runtime.start();
  const started = performance.now();
  const stopped = runtime.stop();
  const result = await Promise.race([stopped.then(() => "stopped"), delay(1800).then(() => "timeout")]);
  assert.equal(result, "stopped");
  assert.ok(performance.now() - started < 1800);
  assert.equal(releases, 0);
  const restart = runtime.start();
  await delay(30);
  assert.equal(claims, 1, "restart cannot overlap the old application lease");
  gate.resolve();
  await restart;
  assert.equal(releases, 1);
  assert.equal(claims, 2);
});

test("M5a-26 failed close retains lease and blocks restart until stop retries", async t => {
  const root = await mkdtemp(join(tmpdir(), "m5a-close-failure-"));
  const appId = "cli_0000000000000556", owner = "owner", boundAt = "2026-01-01T00:00:00.000Z";
  const storage = assembleStorage(root, appId), lark = new FakeLark();
  let closes = 0, claims = 0, releases = 0;
  const runtime = createRoleRuntime({ appId, name: "fixture", description: "", origin: "import", enabled: true,
    managedBy: { appId, openId: owner }, target: { agentId: "agent", ownerOpenId: owner, boundAt, cwd: root } }, storage, {
    home: root, claimApplication: async () => { claims++; const release = await claimBotLease("app:" + appId); return async () => { await release(); releases++; }; },
    feishuForApp: async () => lark.deps,
    connectRole: async () => ({ connected: () => true, close: async () => { if (++closes === 1) throw new Error("close failed"); },
      agent: { receiptsSupported: async () => true, snapshot: async () => ({ archived: false, busy: false }) } }),
  });
  t.after(async () => { await runtime.dispose(); await rm(root, { recursive: true, force: true }); });
  await storage.secrets.write({ appId, appSecret: "fixture" });
  await storage.state.update(state => { state.f6AppId = appId; state.verifiedFeishuIdentity = { appId, openId: owner, verifiedAt: boundAt }; });
  await runtime.start();
  await assert.rejects(runtime.stop(), /close failed/);
  assert.equal(releases, 0);
  await assert.rejects(claimBotLease("app:" + appId), { code: "EADDRINUSE" });
  await assert.rejects(runtime.start(), /close failed/);
  assert.equal(claims, 1, "failed cleanup must prevent a new claim");
  await runtime.stop();
  assert.equal(releases, 1);
  const takeover = await claimBotLease("app:" + appId);
  await runtime.stop();
  await assert.rejects(claimBotLease("app:" + appId), { code: "EADDRINUSE" });
  await takeover();
  await runtime.start();
  assert.equal(claims, 2);
});

test("M5a-27 failed startup cleanup can be retried without losing the lease", async t => {
  const root = await mkdtemp(join(tmpdir(), "m5a-start-cleanup-"));
  const appId = "cli_0000000000000557", owner = "owner", boundAt = "2026-01-01T00:00:00.000Z";
  const storage = assembleStorage(root, appId), lark = new FakeLark();
  let closes = 0, releases = 0;
  const runtime = createRoleRuntime({ appId, name: "fixture", description: "", origin: "import", enabled: true,
    managedBy: { appId, openId: owner }, target: { agentId: "agent", ownerOpenId: owner, boundAt, cwd: root } }, storage, {
    home: root, claimApplication: async () => async () => { releases++; }, feishuForApp: async () => lark.deps,
    connectRole: async () => ({ connected: () => true, close: async () => { if (++closes === 1) throw new Error("close failed"); },
      agent: { receiptsSupported: async () => { throw new Error("startup failed"); } } }),
  });
  t.after(async () => { try { await runtime.dispose(); } catch {} await rm(root, { recursive: true, force: true }); });
  await storage.secrets.write({ appId, appSecret: "fixture" });
  await storage.state.update(state => { state.f6AppId = appId; state.verifiedFeishuIdentity = { appId, openId: owner, verifiedAt: boundAt }; });
  await assert.rejects(runtime.start(), /close failed/);
  assert.equal(releases, 0);
  await runtime.stop();
  assert.equal(closes, 2);
  assert.equal(releases, 1);
});

for (const outcome of ["resolve", "reject"]) test(`M5a-28 late ${outcome} of startup cannot replace next role generation`, async t => {
  const root = await mkdtemp(join(tmpdir(), "m5a-late-start-"));
  const appId = outcome === "resolve" ? "cli_0000000000000558" : "cli_0000000000000559";
  const owner = "owner", boundAt = "2026-01-01T00:00:00.000Z";
  const storage = assembleStorage(root, appId), lark = new FakeLark(), gate = Promise.withResolvers(), entered = Promise.withResolvers();
  let connections = 0, closes = 0, releases = 0;
  const runtime = createRoleRuntime({ appId, name: "fixture", description: "", origin: "import", enabled: true,
    managedBy: { appId, openId: owner }, target: { agentId: "agent", ownerOpenId: owner, boundAt, cwd: root } }, storage, {
    home: root, claimApplication: async () => async () => { releases++; }, feishuForApp: async () => lark.deps,
    connectRole: async () => { const first = ++connections === 1;
      return { connected: () => true, close: async () => { closes++; },
        agent: { receiptsSupported: async () => true, snapshot: async () => {
          if (first) { entered.resolve(); await gate.promise; }
          return { archived: false, busy: false };
        } } }; },
  });
  t.after(async () => { gate.resolve(); await runtime.dispose(); await rm(root, { recursive: true, force: true }); });
  await storage.secrets.write({ appId, appSecret: "fixture" });
  await storage.state.update(state => { state.f6AppId = appId; state.verifiedFeishuIdentity = { appId, openId: owner, verifiedAt: boundAt }; });
  const first = runtime.start(); await entered.promise;
  const stopping = runtime.stop(); const restart = runtime.start();
  if (outcome === "resolve") gate.resolve(); else gate.reject(new Error("late failure"));
  await Promise.all([first, stopping, restart]);
  assert.equal(connections, 2);
  assert.equal(lark.started, 1, "the retired startup must not open a socket");
  assert.equal(closes, 1);
  assert.equal(releases, 1);
  assert.equal(runtime.status().hostConnected, true);
});

test("M5a-R1-04 hung startup respects stop deadline and cannot open retired socket", {timeout:8000}, async t => {
  const root = await mkdtemp(join(tmpdir(), "m5a-start-timeout-"));
  const appId = "cli_0000000000000560", storage = assembleStorage(root, appId), lark = new FakeLark();
  const gate = Promise.withResolvers(), entered = Promise.withResolvers();
  let releases = 0, closes = 0;
  const runtime = createRoleRuntime({ appId, target:null }, storage, {
    home:root, claimApplication:async()=>async()=>{releases++}, feishuForApp:async()=>lark.deps,
    connectRole:async()=>{entered.resolve(); await gate.promise; return {connected:()=>true,close:async()=>{closes++}}},
  });
  t.after(async()=>{gate.resolve(); await runtime.dispose(); await rm(root,{recursive:true,force:true})});
  await storage.secrets.write({appId,appSecret:"fixture"}); await storage.state.update(s=>{s.f6AppId=appId});
  const starting = runtime.start(); await entered.promise;
  const start = performance.now(); await runtime.stop();
  assert.ok(performance.now()-start<1800); assert.equal(releases,0); assert.equal(lark.started,0);
  gate.resolve(); await starting; await runtime.start();
  assert.equal(closes,1); assert.equal(releases,1); assert.equal(lark.started,1);
});
