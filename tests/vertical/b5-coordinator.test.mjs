import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { assembleStorage } from "../../server/store/paths.ts";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";
import { createBotCoordinator } from "../../server/bots/coordinator.ts";
import { FakeLark, wireEvent } from "../fakes/fake-lark.ts";
const manager = "cli_0000000000000001", app = "cli_0000000000000002", opId = "00000000-0000-4000-8000-000000000001";
const verifiedAt = "2026-01-01T00:00:00.000Z";

test("B5-04 coordinator starts a pending role in verification mode and binds only new-app DM sender", async t => {
  const root = await mkdtemp(join(tmpdir(), "b5-coordinator-"));
  const legacyStorage = assembleStorage(root), roleStorage = assembleStorage(root, app);
  await legacyStorage.state.load();
  await legacyStorage.state.update(s => { s.f6AppId = manager; s.verifiedFeishuIdentity = { appId: manager, openId: "manager", verifiedAt }; });
  await roleStorage.secrets.write({ appId: app, appSecret: "fixture-secret" });
  await legacyStorage.close(); await roleStorage.close();
  const ops = new BotOperationsStore({ root }); await ops.load();
  await ops.update(d => { d.operations[opId] = { id: opId, managerAppId: manager, managerOwnerOpenId: "manager", managerVerifiedAt: verifiedAt, formMessageId: "form", phase: "verifying_owner", name: "test", description: "", profileId: "p", profileFingerprint: "fp", cwd: root, appId: app, creatorOpenId: "creator" }; }); await ops.close();
  const fake = new FakeLark(), sent = [];
  let setupLease = assembleStorage(root, app);
  const legacy = { start: async () => {}, dispose: async () => {}, status: () => ({ state: "running" }), connectionStatus: () => ({ appId: manager, connection: "ready" }),
    takeProvisionStorage: () => { const lease = setupLease; setupLease = undefined; return lease; }, sendProvisionChallenge: async (_op, text) => sent.push(text) };
  const coordinator = createBotCoordinator({ root, home: root, feishuForApp: async () => fake.deps,
    connectRole: async () => ({ connected: () => true, close: async () => {} }), claimApplication: async () => async () => {} }, () => legacy);
  t.after(async () => { await coordinator.dispose(); await rm(root, { recursive: true, force: true }); });
  await coordinator.start();
  assert.equal(typeof coordinator.refreshProvisioning, "function");
  await coordinator.refreshProvisioning();
  assert.equal(coordinator.status(app).mode, "verification");
  assert.equal(sent.length, 1);
  const event = (type, owner, id) => wireEvent({ message: { message_id: id, chat_id: "chat", chat_type: type, create_time: "1700000000000", message_type: "text", content: JSON.stringify({ text: sent[0] }) }, sender: { sender_type: "user", sender_id: { open_id: owner } } });
  await fake.emit(event("group", "creator", "group"));
  await fake.emit(event("p2p", "wrong", "wrong"));
  await fake.emit(event("p2p", "creator", "good"));
  await coordinator.dispose();
  const saved = assembleStorage(root, app); await saved.state.load();
  assert.equal(saved.state.get().verifiedFeishuIdentity?.openId, "creator");
  assert.equal(saved.state.get().feishuIdentityChallenge, null); await saved.close();
  const reopened = createBotCoordinator({ root, home: root, feishuForApp: async () => fake.deps,
    connectRole: async () => ({ connected: () => true, close: async () => {} }), claimApplication: async () => async () => {} }, () => legacy);
  try {
    await reopened.start();
    assert.equal(reopened.status(app).mode, "verification");
    assert.equal(sent.length, 1, "verified state survives restart without issuing another challenge");
  } finally { await reopened.dispose(); }
});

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
  await ops.update(d => { d.operations[opId] = { id: opId, managerAppId: manager, managerOwnerOpenId: "manager", managerVerifiedAt: verifiedAt, formMessageId: "form", phase: "verifying_owner", name: "test", description: "", profileId: "p", profileFingerprint: "fp", cwd: root, appId: app, creatorOpenId: "creator" }; }); await ops.close();
  let enteredResolve, releaseResolve;
  const entered = new Promise(resolve => { enteredResolve = resolve; });
  const gate = new Promise(resolve => { releaseResolve = resolve; });
  const fake = new FakeLark(), sent = [];
  const legacy = { start: async () => {}, dispose: async () => {}, status: () => ({ state: "running" }), connectionStatus: () => ({ appId: manager, connection: "ready" }), takeProvisionStorage: () => undefined, sendProvisionChallenge: async (_op, text) => sent.push(text) };
  const coordinator = createBotCoordinator({ root, home: root, feishuForApp: async () => { enteredResolve(); await gate; if (fail) throw new Error("late failure"); return fake.deps; }, connectRole: async () => ({ connected: () => true, close: async () => {} }), claimApplication: async () => async () => {} }, () => legacy);
  t.after(async () => { releaseResolve(); await coordinator.dispose(); await rm(root, { recursive: true, force: true }); });
  const start = coordinator.start();
  await entered;
  const stop = coordinator.dispose();
  releaseResolve();
  await Promise.all([start, stop]);
  assert.equal(sent.length, 0, "stopped coordinator must not send after pending startup completes");
});
