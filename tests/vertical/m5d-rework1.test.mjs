import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createBotCoordinator } from "../../server/bots/coordinator.ts";
import { ImportAppService } from "../../server/bots/import-app.ts";
import { createRuntime } from "../../server/runtime.ts";
import { BotCatalogStore } from "../../server/store/bot-catalog.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLark, wireEvent } from "../fakes/fake-lark.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";

const appId = "cli_0000000000b05d01";
const managerId = "cli_0000000000b05d02";
const siblingId = "cli_0000000000b05d03";
const now = "2026-11-26T00:00:00.000Z";
const forward = { eventId: "forward", observedAt: now };

function event(id, messageId, { owner = "app-owner", union, chatType = "p2p", chatId = "dm", text = messageId } = {}) {
  const raw = wireEvent({ sender: { sender_type: "user", sender_id: { open_id: owner, ...(union ? { union_id: union } : {}) } },
    message: { message_id: messageId, chat_id: chatId, chat_type: chatType, message_type: "text",
      content: JSON.stringify({ text }), create_time: "1767225600000" } });
  return { ...raw, header: { ...raw.header, app_id: id } };
}

async function until(effect, description) {
  for (let attempt = 0; attempt < 150; attempt++) {
    if (await effect()) return;
    await delay(15);
  }
  assert.fail(description);
}

async function fixture(t, { union = "shared", archived = false, finalReply, sibling = false, restore, seedImport, beforeRoleSnapshot } = {}) {
  const root = await mkdtemp(join(tmpdir(), "m5d-rework1-"));
  const app = new FakeLark(), manager = new FakeLark(), other = new FakeLark();
  const legacy = new FakePaseo(new FakeClock());
  const opens = [], releases = [], sends = [];
  const seed = assembleStorage(root);
  await seed.secrets.write({ appId: managerId, appSecret: "fixture" });
  await seed.state.update(state => {
    state.f6AppId = managerId;
    state.verifiedFeishuIdentity = { appId: managerId, openId: "manager-owner", verifiedAt: now,
      ...(union ? { unionId: union } : {}) };
    state.bindings.push({ chatId: "legacy-group", agentId: "v1-agent", ownerOpenId: "manager-owner", boundAt: now });
  });
  await seed.close();
  await seedImport?.(root);
  if (sibling) {
    // An independently configured pre-M5d role has no handoff journal dependency.
    const storage = assembleStorage(root, siblingId);
    await storage.secrets.write({ appId: siblingId, appSecret: "fixture" });
    await storage.state.update(state => {
      state.f6AppId = siblingId;
      state.verifiedFeishuIdentity = { appId: siblingId, openId: "app-owner", verifiedAt: now };
    });
    await storage.close();
    await writeFile(join(root, "bots.v2.json"), JSON.stringify({ version: 2, legacy: { layout: "root" }, apps: {
      [siblingId]: { appId: siblingId, name: "Independent role", description: "", origin: "import",
        enabled: true, managedBy: { appId: managerId, openId: "manager-owner" },
        target: { agentId: "independent", cwd: root, ownerOpenId: "app-owner", boundAt: now } },
    } }));
  }
  const read = async path => JSON.parse(await readFile(join(root, path), "utf8"));
  const journal = async () => (await read("imports.v1.json")).entries[appId];
  const deps = {
    root, home: root, feishu: manager.deps, feishuForApp: async id => id === siblingId ? other.deps : app.deps,
    claimApplication: async id => {
      opens.push(id);
      return async () => { releases.push(id); };
    },
    connect: async () => legacy,
    statusCards: false,
    connectRole: async () => ({
      connected: () => true, close: async () => {},
      agent: { receiptsSupported: async () => true, agentInfo: async () => ({ archived, cwd: root }),
        snapshot: async () => {
          await beforeRoleSnapshot?.(root);
          return { archived: false, busy: false };
        },
        tail: async () => ({ epoch: "fixture", seq: 0 }),
        submitted: async () => "absent",
        send: async (agentId, text) => { sends.push({ agentId, text }); return "accepted"; },
        finalReply: finalReply ?? (async () => ({ kind: "reply", text: "fixture reply" })),
      },
    }),
    importExternal: { confirmExternalStopped: async () => {}, collectForwardUnconfirmed: async () => [forward],
      restoreExternal: async () => {
        assert.equal(app.started, app.closed);
        await restore?.(await journal());
      } },
  };
  const create = () => createBotCoordinator(deps, createRuntime);
  let bots = create();
  t.after(async () => { await bots.dispose(); await rm(root, { recursive: true, force: true }); });
  await bots.start();
  await until(() => bots.status(managerId)?.connection === "ready", "manager ready");
  await bots.imports.createDraft({ credentials: { appId, appSecret: "fixture" }, name: "Import", description: "",
    managedBy: { appId: managerId, openId: "manager-owner" }, agent: { agentId: "fixed", cwd: root } });
  const verify = () => app.emit(event(appId, "verify", { union: "shared" }));
  const activate = async () => {
    await bots.imports.beginHandoff(appId);
    await verify();
    await until(async () => (await journal()).phase === "active", "import active");
  };
  return { root, bots, app, manager, other, releases, sends, read, journal, verify, activate, async restart() {
    await bots.dispose();
    bots = create();
    await bots.start();
    return bots;
  } };
}

test("集成2-04 active journal publication resumes F6 and G6 after the formal socket is prepared", async t => {
  const directory = "apps/" + appId;
  let formalStartup;
  const f = await fixture(t, {
    async seedImport(root) {
      const storage = assembleStorage(root, appId);
      const id = "10000000-0000-4000-8000-000000000109";
      await storage.state.update(state => {
        state.f6AppId = appId;
        state.groupCreations.push({ id, uuid: id, appId, agentId: "fixed", openId: "app-owner",
          name: "fixture", chatId: null, external: false, state: "creating", code: null,
          createdAt: now, updatedAt: now, revision: 1, createAttempts: 1, retryNotBefore: null });
      });
      await storage.close();
      const notices = await readFile(new URL("../fixtures/m5b-g6-bc29dea-notices.json", import.meta.url), "utf8");
      await writeFile(join(root, directory, "notices.json"),
        notices.replaceAll("cli_0000000000000222", appId).replaceAll("agent1", "fixed"));
    },
    async beforeRoleSnapshot(root) {
      const state = JSON.parse(await readFile(join(root, directory, "state.json"), "utf8"));
      const notices = JSON.parse(await readFile(join(root, directory, "notices.json"), "utf8"));
      formalStartup = { group: state.groupCreations[0].state, notice: notices.items[0]?.status };
    },
  });
  await f.activate();
  assert.deepEqual(formalStartup, { group: "creating", notice: "sending" });
  await until(async () => (await f.read(directory + "/state.json")).groupCreations[0].state === "needs_reconciliation",
    "active import must resume F6");
  await until(async () => (await f.read(directory + "/notices.json")).requests[0].result === "uncertain",
    "active import must resume G6");
  assert.equal(f.app.createdChats.length, 0);
  assert.equal(f.app.memberLookups.length, 0);
  assert.equal((await f.read(directory + "/notices.json")).items.length, 0);
});

test("M5d-返工1-01 P1a closes and releases the verification socket when agent validation fails", async t => {
  const f = await fixture(t, { archived: true });
  await f.bots.imports.beginHandoff(appId);
  await f.verify();
  await until(async () => (await f.journal()).phase === "verified", "verified proof persisted");
  await until(() => f.releases.includes(appId), "blocked verification socket must settle and release its lease");
  assert.equal(f.app.started, 1);
  assert.equal(f.app.closed, 1);
  assert.equal(f.bots.status(appId).connection, "stopped");
});

test("M5d-返工1-02 P1c closes the formal socket if the manager disconnects before publication", async t => {
  const f = await fixture(t);
  await f.bots.imports.beginHandoff(appId);
  let atPublish = false;
  const update = BotCatalogStore.prototype.update;
  t.mock.method(BotCatalogStore.prototype, "update", async function (...args) {
    if (f.app.started === 2 && (await f.journal()).phase === "activating" && !atPublish) {
      atPublish = true;
      f.manager.sockets[0].onReconnecting();
    }
    return update.apply(this, args);
  });
  await f.verify();
  await until(() => atPublish, "formal socket ready before catalog publication");
  assert.equal((await f.journal()).phase, "activating");
  await until(() => f.releases.filter(id => id === appId).length === 2, "blocked formal socket must settle and release its lease");
  assert.equal(f.app.closed, 2);
  assert.equal(f.bots.status(appId).connection, "stopped");
  assert.equal((await f.read("bots.v2.json")).apps[appId].enabled, false);
});

test("M5d-返工1-03 P3 rollback preserves pending and sent-but-unconfirmed jobs before restoring external", async t => {
  const entered = Promise.withResolvers();
  const reply = Promise.withResolvers();
  let restored;
  const f = await fixture(t, {
    finalReply: async () => { entered.resolve(); return reply.promise; },
    restore: async entry => { restored = entry.unconfirmed; },
  });
  await f.activate();
  await f.app.emit(event(appId, "in-flight"));
  await entered.promise;
  await f.app.emit(event(appId, "pending"));
  const state = "apps/" + appId + "/state.json";
  const before = (await f.read(state)).jobs;
  assert.deepEqual(before.map(job => [job.id, job.dispatch]), [["in-flight", "sent"], ["pending", "pending"]]);

  // Hold catalog publication after the durable rollback policy is visible,
  // then release the earlier poll so the worker reaches its next step.
  const update = BotCatalogStore.prototype.update;
  t.mock.method(BotCatalogStore.prototype, "update", async function (...args) {
    if ((await f.journal()).phase === "rolling_back") {
      reply.resolve({ kind: "pending" });
      await delay(100);
    }
    return update.apply(this, args);
  });
  await f.bots.imports.rollback(appId);
  assert.deepEqual(restored, [forward, ...before.map(job => ({ eventId: job.id, observedAt: job.createdAt }))]);
  assert.deepEqual((await f.read(state)).jobs.map(job => [job.id, job.dispatch]), [["in-flight", "sent"], ["pending", "pending"]]);
  assert.equal(f.sends.length, 1);
});

test("M5d-返工1-04 only the current manager's own private event can backfill a union ID", async t => {
  const f = await fixture(t, { union: null });
  for (const [messageId, id, fields, admitted] of [
    ["other-person", managerId, { owner: "intruder", union: "wrong" }, true],
    ["group-owner", managerId, { owner: "manager-owner", union: "wrong", chatType: "group" }, true],
    ["wrong-app", appId, { owner: "manager-owner", union: "wrong" }, false],
    ["missing-union", managerId, { owner: "manager-owner" }, true],
  ]) {
    await f.manager.emit(event(id, messageId, fields));
    const current = await f.read("state.json");
    assert.equal(current.seen.includes(messageId), admitted, messageId);
    assert.deepEqual(current.verifiedFeishuIdentity, { appId: managerId, openId: "manager-owner", verifiedAt: now }, messageId);
  }
  await f.manager.emit(event(managerId, "manager-owner-msg", { owner: "manager-owner", union: "shared" }));
  assert.deepEqual((await f.read("state.json")).verifiedFeishuIdentity,
    { appId: managerId, openId: "manager-owner", verifiedAt: now });
  assert.deepEqual(await f.read("owner-union.v1.json"),
    { appId: managerId, openId: "manager-owner", verifiedAt: now, unionId: "shared" });
});

test("M5d-返工1-05 a corrupt import journal isolates tracked imports while v1 and an independent role still receive", async t => {
  const f = await fixture(t, { sibling: true });
  await f.activate();
  await until(async () => Boolean((await f.journal()).welcomeMessageId), "welcome receipt persisted before corrupting the journal");
  const invalid = "{corrupt";
  await writeFile(join(f.root, "imports.v1.json"), invalid);
  const after = await f.restart();
  await until(() => after.status(managerId)?.connection === "ready", "v1 manager still ready");
  assert.equal(after.status(siblingId)?.connection, "ready");
  assert.equal(after.status(appId)?.connection, "stopped");
  assert.equal(f.app.started, 2);
  await assert.rejects(after.imports.beginHandoff(appId), /maintenance unavailable/);
  await f.manager.emit(event(managerId, "v1-message", { owner: "manager-owner", chatType: "group", chatId: "legacy-group" }));
  await f.other.emit(event(siblingId, "unrelated-role"));
  await until(async () => (await f.read("state.json")).jobs.some(job => job.id === "v1-message" && job.agentId === "v1-agent"), "v1 job admitted");
  await until(() => f.sends.some(job => job.agentId === "independent" && job.text.endsWith("unrelated-role")), "independent job dispatched");
  assert.equal(await readFile(join(f.root, "imports.v1.json"), "utf8"), invalid);
});

test("集成2-M5c-01 import reserves the fixed agent before binding, across restart and until withdrawal", async t => {
  const f = await fixture(t);
  assert.equal(f.bots.roleOwned("fixed"), true, "disabled draft already names the fixed agent");
  assert.equal(f.bots.roleOwned("free-agent"), false);
  await f.bots.imports.beginHandoff(appId);
  assert.equal((await f.journal()).phase, "verifying");
  assert.equal((await f.read("bots.v2.json")).apps[appId].target, null);
  assert.equal(f.bots.roleOwned("fixed"), true, "verification has no catalog target yet");

  const after = await f.restart();
  assert.equal(after.roleOwned("fixed"), true, "verification reservation is restored from the journal");
  await f.verify();
  await until(async () => (await f.journal()).phase === "active", "import active after verification");
  assert.equal((await f.read("bots.v2.json")).apps[appId].target.agentId, "fixed");
  assert.equal(after.roleOwned("fixed"), true, "formal role retains the same reservation");
  await after.imports.rollback(appId);
  assert.equal(after.roleOwned("fixed"), true, "rollback keeps the role record");
  await after.imports.withdraw(appId);
  assert.equal(after.roleOwned("fixed"), false, "withdrawal releases the fixed agent");
});

test("集成2-M5c-02 an unpublished import reserves its agent and releases it on draft failure", async t => {
  const f = await fixture(t);
  const entered = Promise.withResolvers(), gate = Promise.withResolvers();
  const createDraft = ImportAppService.prototype.createDraft;
  t.mock.method(ImportAppService.prototype, "createDraft", async function (input) {
    entered.resolve();
    await gate.promise;
    return createDraft.call(this, input);
  });
  const draft = f.bots.imports.createDraft({ credentials: { appId, appSecret: "fixture" }, name: "Duplicate", description: "",
    managedBy: { appId: managerId, openId: "manager-owner" }, agent: { agentId: "pending", cwd: f.root } });
  const rejected = assert.rejects(draft, /Duplicate application ID/);
  await entered.promise;
  const ownedBeforePublication = f.bots.roleOwned("pending");
  gate.resolve();
  await rejected;
  assert.equal(ownedBeforePublication, true);
  assert.equal(f.bots.roleOwned("pending"), false);
  assert.equal(f.bots.roleOwned("fixed"), true);
});
