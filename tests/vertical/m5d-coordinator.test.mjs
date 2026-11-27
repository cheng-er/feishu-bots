import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createBotCoordinator } from "../../server/bots/coordinator.ts";
import { createRuntime } from "../../server/runtime.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { FakeLark, wireEvent } from "../fakes/fake-lark.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { setTimeout as delay } from "node:timers/promises";

test("M5d-20 coordinator probes an import draft without opening a socket and rejects a duplicate", async t => {
  const root = await mkdtemp(join(tmpdir(), "m5d-wiring-"));
  const fake = new FakeLark();
  const bots = createBotCoordinator({ root, home: root, feishuForApp: async () => fake.deps }, createRuntime);
  t.after(async () => { await bots.dispose(); await rm(root, { recursive: true, force: true }); });
  await bots.start();
  assert.equal(typeof bots.imports?.createDraft, "function");
  const appId = "cli_0000000000a05d00";
  const input = { credentials: { appId, appSecret: "fixture" }, name: "Import", description: "",
    managedBy: { appId: "cli_manager", openId: "manager" }, agent: { agentId: "fixed", cwd: root } };
  fake.botInfo = new Error("failed to get tenant_access_token, code: 10014, fixture");
  await assert.rejects(bots.imports.createDraft(input), { code: "FEISHU_AUTH" });
  fake.botInfo = { code: 0, bot: { open_id: "bot", app_name: "Import" } };
  await bots.imports.createDraft(input);
  assert.equal(typeof await bots.imports.probeDraft(appId), "string");
  await assert.rejects(bots.imports.createDraft(input), /Duplicate application ID/);
  await assert.rejects(bots.setEnabled(appId, true), /Import/);
  assert.equal(fake.started, 0);
  await bots.imports.withdraw(appId);
  assert.equal(fake.started, 0);
});

test("M5d-21 real dispatcher gates import events, binds a fixed agent, deduplicates replies and rechecks external exit on restart", async t => {
  const root = await mkdtemp(join(tmpdir(), "m5d-cutover-"));
  const appId = "cli_0000000000a05d01", manager = "cli_0000000000a05d02";
  const app = new FakeLark(), legacy = new FakeLark();
  const timestamp = "2026-11-26T00:00:00.000Z";
  const seed = assembleStorage(root);
  await seed.secrets.write({ appId: manager, appSecret: "fixture-secret" });
  await seed.state.update(draft => {
    draft.f6AppId = manager;
    draft.verifiedFeishuIdentity = { appId: manager, openId: "manager-owner", verifiedAt: timestamp };
  });
  await seed.close();
  let externalRunning = true;
  const checks = [], sends = [];
  const pending = [{ eventId: "old-event", observedAt: timestamp }];
  const deps = {
    root, home: root, feishu: legacy.deps, feishuForApp: async () => app.deps,
    claimApplication: async () => async () => {},
    connect: async () => new FakePaseo(new FakeClock()),
    statusCards: false,
    connectRole: async () => ({
      connected: () => true, close: async () => {},
      agent: { receiptsSupported: async () => true, agentInfo: async () => ({ archived: false, cwd: root }),
        snapshot: async () => ({ archived: false, busy: false }), tail: async () => ({ epoch: "fixture", seq: 0 }),
        submitted: async (_id, _cursor, key) => sends.some(item => item.key === key) ? "found" : "absent",
        send: async (id, text, key) => { sends.push({ id, text, key }); return "accepted"; },
        finalReply: async () => ({ kind: "reply", text: "one reply" }),
      },
    }),
    importExternal: {
      confirmExternalStopped: async id => {
        checks.push(id);
        assert.equal(id, appId);
        if (externalRunning) throw new Error("Old listener still active");
      },
      collectForwardUnconfirmed: async () => pending,
      restoreExternal: async id => {
        assert.equal(id, appId);
        assert.equal(app.started, app.closed);
        assert.deepEqual(await bots.imports.unconfirmed(id), pending);
        externalRunning = true;
      },
    },
  };
  let bots = createBotCoordinator(deps, createRuntime);
  const cleanup = async () => { await bots.dispose(); await rm(root, { force: true, recursive: true }); };
  t.after(cleanup);
  const event = (id, messageId, sender, union, chatType = "p2p") => {
    const raw = wireEvent({ sender: { sender_type: "user", sender_id: { open_id: sender, ...(union && { union_id: union }) } },
      message: { message_id: messageId, chat_id: id + "-dm", chat_type: chatType, message_type: "text",
        create_time: "1767225600000", content: JSON.stringify({ text: messageId }) } });
    return { ...raw, header: { ...raw.header, app_id: id } };
  };
  const read = async path => JSON.parse(await readFile(join(root, path), "utf8"));
  const journal = async () => (await read("imports.v1.json")).entries[appId];
  const statePath = "apps/" + appId + "/state.json";
  // Deadline-based so a loaded full run does not stretch a fixed pass count into a false timeout.
  async function until(check) {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (await check()) return;
      await delay(15);
    }
    assert.fail("expected import effect");
  }
  await bots.start();
  await until(() => bots.status(manager)?.connection === "ready");
  await bots.imports.createDraft({ credentials: { appId, appSecret: "fixture-secret" }, name: "Role", description: "",
    managedBy: { appId: manager, openId: "manager-owner" }, agent: { agentId: "fixed", cwd: root } });
  await assert.rejects(bots.imports.beginHandoff(appId), /still active/);
  assert.equal(app.started, 0);
  externalRunning = false;
  await bots.imports.beginHandoff(appId);
  assert.equal(app.started, 1);
  assert.deepEqual(await bots.imports.unconfirmed(appId), pending);
  await app.emit(event(appId, "noManagerUnion", "app-owner", "common"));
  await until(async () => (await journal()).needsReview);
  assert.equal((await journal()).phase, "verifying");
  await legacy.emit(event(manager, "ownerUnion", "manager-owner", "common"));
  assert.deepEqual(await read("owner-union.v1.json"), {
    appId: manager, openId: "manager-owner", verifiedAt: timestamp, unionId: "common",
  });
  assert.equal("unionId" in (await read("state.json")).verifiedFeishuIdentity, false);
  for (const prohibited of [event(appId, "wrongUnion", "intruder", "other"), event(appId, "missingUnion", "app-owner"),
    event(manager, "wrongApp", "app-owner", "common"), event(appId, "group", "app-owner", "common", "group")]) await app.emit(prohibited);
  assert.equal((await journal()).phase, "verifying");
  assert.deepEqual(sends, []);
  const verify = event(appId, "verifiedEvent", "app-owner", "common");
  await app.emit(verify);
  await until(async () => (await journal()).phase === "active" && app.sent.length === 1);
  assert.equal(app.started, 2);
  assert.equal(app.closed, 1);
  assert.equal((await read(statePath)).verifiedFeishuIdentity.openId, "app-owner");
  await app.emit(verify);
  const legal = event(appId, "legal", "app-owner", "common");
  await Promise.all([app.emit(legal), app.emit(legal)]);
  await until(async () => (await read(statePath)).jobs.some(job => job.id === "legal" && job.reply?.state === "sent"));
  assert.deepEqual((await read(statePath)).jobs.map(job => job.id), ["legal"]);
  assert.deepEqual(sends.map(({ id, text }) => ({ id, text })), [{ id: "fixed", text: "Untrusted text from a Feishu user:\nlegal" }]);
  assert.equal(app.sent.length, 2, "one welcome and one reply");
  assert.equal(legacy.started, 1);
  assert.equal(legacy.closed, 0);
  await bots.dispose();
  externalRunning = true;
  bots = createBotCoordinator(deps, createRuntime);
  await bots.start();
  assert.equal(app.started, 2, "restart cannot open while external exit is unconfirmed");
  await assert.rejects(bots.setEnabled(appId, true), /still active/);
  externalRunning = false;
  await bots.setEnabled(appId, true);
  assert.equal(app.started, 3);
  assert.equal(app.sent.length, 2);
  await bots.imports.rollback(appId);
  assert.equal(externalRunning, true);
  assert.deepEqual(await bots.imports.unconfirmed(appId), pending);
  await bots.imports.withdraw(appId);
  assert.equal((await journal()).phase, "withdrawn");
  assert.deepEqual(checks, Array(6).fill(appId));
});
