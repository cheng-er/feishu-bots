import assert from "node:assert/strict";
import test from "node:test";
import fs, { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBotCoordinator } from "../../server/bots/coordinator.ts";
import { createRuntime } from "../../server/runtime.ts";
import { FeishuChannel } from "../../server/channel/feishu/feishu-channel.ts";
import { createMediaCapabilities } from "../../server/media/capabilities.ts";
import { MediaFileStore } from "../../server/store/media-files.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";
import { NoticeStore } from "../../server/store/event-inbox.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { FakeLark, wireEvent } from "../fakes/fake-lark.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";

const appA = "cli_0000000000000111";
const appB = "cli_0000000000000222";
const verifiedAt = "2026-01-01T00:00:00.000Z";

async function configure(root, appId) {
  const data = assembleStorage(root);
  try {
    await data.secrets.write({ appId, appSecret: "fixture" });
    await data.state.update(d => {
      d.f6AppId = appId;
      d.verifiedFeishuIdentity = { appId, openId: "owner", verifiedAt };
    });
  } finally { await data.close(); }
}

async function fixture(t, makeChannel, clock, mediaCapabilities) {
  const root = await mkdtemp(join(tmpdir(), "b4-review2-"));
  let coordinator;
  let prepareStorage;
  const channels = [];
  t.after(async () => {
    await coordinator?.dispose();
    await Promise.all(channels.map(c => c.stop()));
    await rm(root, { recursive: true, force: true });
  });
  await configure(root, appA);
  await writeFile(join(root, "bot-dirs.v1.json"), JSON.stringify({ version: 1, directories: [{ key: "w", name: "Work", path: root }] }));
  coordinator = createBotCoordinator({
    root, home: root, clock, mediaCapabilities: mediaCapabilities?.(root),
    channel: cred => { const c = makeChannel(cred); channels.push(c); return c; },
    connect: async () => new FakePaseo(new FakeClock()),
    claimApplication: async () => async () => {},
    managementAvailable: () => coordinator.managementAvailable(),
    setupProfiles: async () => [{ id: "p", name: "Profile", config: { provider: "codex" } }],
    setupRegisterApp: async () => assert.fail("unexpected registration"),
  }, deps => { prepareStorage = deps.prepareStorage; return createRuntime(deps); });
  return { root, coordinator, switchApp: async appId => {
    const owned = await prepareStorage();
    await owned.secrets.write({ appId, appSecret: "fixture" });
    await owned.state.update(d => {
      d.f6AppId = appId;
      d.verifiedFeishuIdentity = { appId, openId: "owner", verifiedAt };
    });
  } };
}

test("B4-RV-05 a late connection is closed by the retiring startup", async t => {
  const fake = new FakeLark();
  const entered = Promise.withResolvers(); const gate = Promise.withResolvers();
  class DelayedChannel extends FeishuChannel {
    async start(...args) {
      entered.resolve();
      await gate.promise;
      return super.start(...args);
    }
  }
  const { coordinator } = await fixture(t, cred => new DelayedChannel(cred, fake.deps));
  const starting = coordinator.start();
  let stopping;
  try {
    await entered.promise;
    stopping = coordinator.legacy.stop();
    assert.equal(fake.started, 0);
    gate.resolve();
    await Promise.all([starting, stopping]);
    console.log(JSON.stringify({started: fake.started, closed: fake.closed, state: coordinator.legacy.status().state}));
    assert.equal(fake.started, 1, "the stub deliberately connects late");
    assert.equal(fake.closed, 1, "the retired startup must close the late connection");
    assert.equal(coordinator.legacy.status().state, "stopped");
  } finally { gate.resolve(); await Promise.allSettled([starting, stopping]); }
});

test("B4-RV-06 late old-app setup cannot replace the active new-app service", async t => {
  const larks = new Map([[appA, new FakeLark()], [appB, new FakeLark()]]);
  const sent = [];
  const { root, coordinator, switchApp } = await fixture(t, cred => {
    const fake = larks.get(cred.appId);
    return new FeishuChannel(cred, {
      ...fake.deps,
      createClient(...args) {
        const client = fake.deps.createClient(...args);
        const create = client.im.v1.message.create;
        client.im.v1.message.create = async req => {
          if (req.params.receive_id_type !== "open_id") return create(req);
          sent.push({ appId: cred.appId, card: JSON.parse(req.data.content) });
          return { code: 0, data: { message_id: "form-" + sent.length, chat_id: "private" } };
        };
        return client;
      },
    });
  });
  const operations = new BotOperationsStore({ root });
  try {
    await operations.load();
    await operations.update(d => { d.operations.op = {
      id: "op", managerAppId: appA, managerOwnerOpenId: "owner", formMessageId: "form",
      confirmationMessageId: "confirm", phase: "awaiting_confirmation", name: "Bot",
      description: "", provider: "codex", model: "model", modeId: "auto", cwd: root,
    }; });
  } finally { await operations.close(); }
  const entered = Promise.withResolvers(); const gate = Promise.withResolvers();
  const update = BotOperationsStore.prototype.update;
  let recovered;
  t.mock.method(BotOperationsStore.prototype, "update", async function (...args) {
    const result = await update.apply(this, args);
    if (!recovered && result.operations.op?.phase === "needs_reconciliation") {
      recovered = result.operations.op;
      entered.resolve();
      await gate.promise;
    }
    return result;
  });
  const oldStart = coordinator.start();
  try {
    await entered.promise;
    await coordinator.legacy.stop();
    await switchApp(appB);
    await coordinator.legacy.start();
    assert.equal(coordinator.legacy.status().state, "running");
    assert.equal(coordinator.legacy.setupStatus(), "ready");
    const event = wireEvent({event_key: "new_bot", operator: {operator_id: {open_id: "owner"}}}, "application.bot.menu_v6");
    const newMenu = id => larks.get(appB).invoke({ ...event, header: {...event.header, app_id: appB, event_id: id} });
    await newMenu("first");
    assert.equal(sent.length, 1, "new app can send a form before the old recovery finishes");
    gate.resolve();
    await oldStart;
    assert.equal(recovered.errorCode, "REGISTRATION_UNKNOWN");
    assert.equal(larks.get(appA).started, 0, "old startup must not reach connection");
    await newMenu("second");
    console.log(JSON.stringify({sentBefore: 1, sentAfter: sent.length, setup: coordinator.legacy.setupStatus(),
      legacy: coordinator.legacy.status().state, oldStarted: larks.get(appA).started, newStarted: larks.get(appB).started}));
    assert.equal(sent.length, 2, "the new app must still send forms after old recovery settles");
    assert.ok(sent.every(item => item.appId === appB));
  } finally {
    gate.resolve();
    await oldStart;
  }
});

test("B4-RV-07 stale recovery does not start another operation", async t => {
  const fake = new FakeLark();
  const { root, coordinator } = await fixture(t, cred => new FeishuChannel(cred, fake.deps));
  const seed = new BotOperationsStore({ root });
  await seed.update(d => {
    for (const id of ["first", "second"]) {
      d.operations[id] = {
        id, managerAppId: appA, managerOwnerOpenId: "owner", formMessageId: id,
        phase: "awaiting_confirmation", name: "Bot", description: "",
        provider: "codex", model: "model", modeId: "auto", cwd: root,
      };
    }
  });
  await seed.close();
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const update = BotOperationsStore.prototype.update;
  let operations;
  t.mock.method(BotOperationsStore.prototype, "update", async function (...args) {
    const result = await update.apply(this, args);
    if (!operations) {
      operations = this;
      entered.resolve();
      await gate.promise;
    }
    return result;
  });
  const starting = coordinator.start();
  try {
    await entered.promise;
    await coordinator.legacy.stop();
    gate.resolve();
    await starting;
    assert.equal(fake.started, 0);
    assert.equal(coordinator.legacy.setupStatus(), "disabled");
    assert.equal(operations.get().operations.first.phase, "needs_reconciliation");
    assert.equal(operations.get().operations.second.phase, "awaiting_confirmation");
  } finally {
    gate.resolve();
    await starting;
  }
});

test("B4-RV-08 late storage preparation leaves active state selected", async t => {
  const root = await mkdtemp(join(tmpdir(), "b4-storage-"));
  const oldStore = assembleStorage(join(root, "old"));
  const activeStore = assembleStorage(join(root, "active"));
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  let preparing = true;
  const fake = new FakeLark();
  const runtime = createRuntime({
    root, home: root, feishu: fake.deps,
    connect: async () => new FakePaseo(new FakeClock()),
    prepareStorage: async () => {
      if (!preparing) return activeStore;
      preparing = false;
      entered.resolve();
      await gate.promise;
      return oldStore;
    },
  });
  t.after(async () => {
    await runtime.dispose();
    await Promise.all([oldStore.close(), activeStore.close()]);
    await rm(root, { recursive: true, force: true });
  });
  await oldStore.state.load();
  await activeStore.secrets.write({ appId: appB, appSecret: "fixture" });
  await activeStore.state.update(d => {
    d.bindings = [{ chatId: "group", agentId: "agent", ownerOpenId: "owner", boundAt: verifiedAt }];
  });
  const starting = runtime.start();
  try {
    await entered.promise;
    await runtime.stop();
    await runtime.start();
    assert.equal(runtime.status().state, "running");
    assert.equal(runtime.status().bindings, 1);
    gate.resolve();
    await starting;
    assert.equal(runtime.status().bindings, 1);
  } finally {
    gate.resolve();
    await starting;
  }
});

test("B4-RV-09 late follow declaration leaves the current declaration loaded", async t => {
  const fake = new FakeLark();
  const { root, coordinator } = await fixture(t, cred => new FeishuChannel(cred, fake.deps));
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const canonicalRoot = await fs.realpath(root);
  const lstat = fs.lstat;
  let paused = false;
  const mock = t.mock.method(fs, "lstat", async (path, options) => {
    if (!paused && path === canonicalRoot) {
      paused = true;
      entered.resolve();
      await gate.promise;
    }
    return lstat(path, options);
  });
  syncBuiltinESMExports();
  const starting = coordinator.start();
  try {
    await entered.promise;
    await coordinator.legacy.stop();
    await mkdir(join(root, "extensions"));
    await writeFile(join(root, "extensions", "capabilities.v1.json"), JSON.stringify({
      version: 1, appId: appA, bindings: [], roleSlots: [], capabilities: [], routes: [], producers: [],
    }));
    await coordinator.legacy.start();
    assert.equal(coordinator.legacy.follow.status(), "loaded");
    gate.resolve();
    await starting;
    assert.equal(coordinator.legacy.follow.status(), "loaded");
  } finally {
    gate.resolve();
    await starting;
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test("B4-RV-10 late bot info leaves the current connection name intact", async t => {
  const fake = new FakeLark();
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  let requests = 0;
  const channel = new FeishuChannel({ appId: appA, appSecret: "fixture" }, {
    ...fake.deps,
    createClient(...args) {
      const client = fake.deps.createClient(...args);
      client.request = async () => {
        const first = ++requests === 1;
        if (first) {
          entered.resolve();
          await gate.promise;
        }
        return { code: 0, bot: { open_id: "bot", app_name: first ? "old" : "current" } };
      };
      return client;
    },
  });
  t.after(() => channel.stop());
  const starting = channel.start(async () => {});
  try {
    await entered.promise;
    await channel.stop();
    await channel.start(async () => {});
    assert.equal(channel.botName(), "current");
    gate.resolve();
    await starting;
    assert.equal(channel.botName(), "current");
    assert.equal(fake.started, 1);
  } finally {
    gate.resolve();
    await starting;
  }
});

for (const rejects of [false, true]) {
  test(`B4-RV-11 closes a retired SDK socket when start ${rejects ? "rejects" : "resolves"} late`, async t => {
    const fake = new FakeLark();
    const entered = Promise.withResolvers();
    const gate = Promise.withResolvers();
    const { coordinator } = await fixture(t, cred => new FeishuChannel(cred, {
      ...fake.deps,
      createWSClient(options) {
        const socket = fake.deps.createWSClient(options);
        return { ...socket, async start(input) {
          entered.resolve();
          await gate.promise;
          await socket.start(input);
          if (rejects) throw new Error("fixture: late socket failure");
        } };
      },
    }, true));
    const starting = coordinator.start();
    try {
      await entered.promise;
      const stopping = coordinator.legacy.stop();
      assert.equal(fake.started, 0);
      gate.resolve();
      await Promise.all([starting, stopping]);
      assert.equal(fake.started, 1);
      assert.equal(fake.closed, 2, "close at stop and again after the retired socket starts");
      assert.equal(coordinator.legacy.status().state, "stopped");
    } finally {
      gate.resolve();
      await starting;
    }
  });
}

test("B4-RV-12 a retired startup cannot close a reused channel's new connection", async t => {
  const fake = new FakeLark();
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  let requests = 0;
  const channel = new FeishuChannel({ appId: appA, appSecret: "fixture" }, {
    ...fake.deps,
    createClient(...args) {
      const client = fake.deps.createClient(...args);
      const request = client.request;
      client.request = async input => {
        if (++requests === 1) {
          entered.resolve();
          await gate.promise;
        }
        return request(input);
      };
      return client;
    },
  }, true);
  const { coordinator } = await fixture(t, () => channel);
  const starting = coordinator.start();
  try {
    await entered.promise;
    await coordinator.legacy.stop();
    await coordinator.legacy.start();
    assert.equal(fake.started, 1);
    gate.resolve();
    await starting;
    assert.equal(fake.closed, 0, "the new connection must remain open");
  } finally {
    gate.resolve();
    await starting;
  }
});

test("B4-RV-13 a retired notice recovery does not leave a poll running", async t => {
  const fake = new FakeLark();
  const clock = new FakeClock();
  const { root, coordinator } = await fixture(t, cred => new FeishuChannel(cred, fake.deps), clock);
  await mkdir(join(root, "extensions"));
  await writeFile(join(root, "extensions", "capabilities.v1.json"), JSON.stringify({
    version: 1, appId: appA, bindings: [], roleSlots: [], capabilities: [], routes: [], producers: [],
  }));
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const load = NoticeStore.prototype.load;
  t.mock.method(NoticeStore.prototype, "load", async function () {
    await load.call(this);
    entered.resolve();
    await gate.promise;
  });
  const starting = coordinator.start();
  try {
    await entered.promise;
    await coordinator.legacy.stop();
    assert.equal(clock.pending, 0);
    gate.resolve();
    await starting;
    assert.equal(coordinator.legacy.status().state, "stopped");
    assert.equal(clock.pending, 0, "retired notice recovery must leave no timers after stop");
  } finally {
    gate.resolve();
    await starting;
  }
});

test("B4-RV-14 a recovery mutation queued before shutdown leaves the operation unchanged", async t => {
  const fake = new FakeLark();
  const { root, coordinator } = await fixture(t, cred => new FeishuChannel(cred, fake.deps));
  const seed = new BotOperationsStore({ root });
  await seed.update(d => { d.operations.op = {
    id: "op", managerAppId: appA, managerOwnerOpenId: "owner", formMessageId: "form",
    phase: "awaiting_confirmation", name: "Bot", description: "",
    provider: "codex", model: "model", modeId: "auto", cwd: root,
  }; });
  await seed.close();
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const update = BotOperationsStore.prototype.update;
  let operations;
  t.mock.method(BotOperationsStore.prototype, "update", async function (...args) {
    operations = this;
    entered.resolve();
    await gate.promise;
    return update.apply(this, args);
  });
  const starting = coordinator.start();
  try {
    await entered.promise;
    await coordinator.legacy.stop();
    gate.resolve();
    await starting;
    assert.equal(operations.get().operations.op.phase, "awaiting_confirmation");
    assert.equal(fake.started, 0);
  } finally {
    gate.resolve();
    await starting;
  }
});

test("B4-RV-15 a late notice load failure preserves the restarted notice store", async t => {
  const fake = new FakeLark();
  const { root, coordinator } = await fixture(t, cred => new FeishuChannel(cred, fake.deps));
  const seed = new NoticeStore({ root });
  await seed.update(d => { d.events.push({
    key: "a".repeat(64), status: "settled", startedAt: verifiedAt, expiresAt: "2027-01-01T00:00:00.000Z",
  }); });
  await seed.close();
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const load = NoticeStore.prototype.load;
  let first = true;
  t.mock.method(NoticeStore.prototype, "load", async function () {
    if (first) {
      first = false;
      entered.resolve();
      await gate.promise;
      throw new Error("retired notice load failed");
    }
    return load.call(this);
  });
  const oldStart = coordinator.start();
  try {
    await entered.promise;
    await coordinator.legacy.stop();
    await coordinator.legacy.start();
    assert.equal(coordinator.legacy.status().state, "running");
    assert.equal(coordinator.legacy.notices.counts().events, 1);
    gate.resolve();
    await oldStart;
    assert.equal(coordinator.legacy.notices.counts().events, 1);
  } finally {
    gate.resolve();
    await oldStart;
  }
});

for (const [id, field] of [["16", "groupStatusAppAnchor"], ["17", "f6AppId"]]) {
  test(`B4-RV-${id} retired startup cannot write queued ${field} recovery`, async t => {
    const fake = new FakeLark();
    const { root, coordinator } = await fixture(t, cred => new FeishuChannel(cred, fake.deps));
    const seed = assembleStorage(root);
    try {
      await seed.state.update(d => {
        d[field] = appB;
        if (field === "f6AppId") d.verifiedFeishuIdentity.appId = appB;
      });
    } finally {
      await seed.close();
    }
    const entered = Promise.withResolvers();
    const gate = Promise.withResolvers();
    const update = StateStore.prototype.update;
    t.mock.method(StateStore.prototype, "update", async function (...args) {
      entered.resolve();
      await gate.promise;
      return update.apply(this, args);
    });
    const starting = coordinator.start();
    try {
      await entered.promise;
      await coordinator.legacy.stop();
      gate.resolve();
      await starting;
      const state = JSON.parse(await fs.readFile(join(root, "state.json"), "utf8"));
      assert.equal(state[field], appB);
      assert.equal(fake.started, 0);
    } finally {
      gate.resolve();
      await starting;
    }
  });
}

test("B4-RV-18 retired notice migration cannot write a queued journal update", async t => {
  const fake = new FakeLark();
  const { root, coordinator } = await fixture(t, cred => new FeishuChannel(cred, fake.deps));
  const seed = new NoticeStore({ root });
  const key = JSON.stringify(["producer", "destination", "event"]);
  await seed.update(d => { d.events.push({
    key, status: "settled", startedAt: verifiedAt, expiresAt: "2027-01-01T00:00:00.000Z",
  }); });
  await seed.close();
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const update = NoticeStore.prototype.update;
  t.mock.method(NoticeStore.prototype, "update", async function (...args) {
    entered.resolve();
    await gate.promise;
    return update.apply(this, args);
  });
  const starting = coordinator.start();
  try {
    await entered.promise;
    await coordinator.legacy.stop();
    gate.resolve();
    await starting;
    const journal = JSON.parse(await fs.readFile(join(root, "notices.json"), "utf8"));
    assert.equal(journal.events[0].key, key);
  } finally {
    gate.resolve();
    await starting;
  }
});

test("B4-RV-19 a late media declaration cannot replace the loaded declaration", async t => {
  const fake = new FakeLark();
  let capabilities;
  const { root, coordinator } = await fixture(t, cred => new FeishuChannel(cred, fake.deps), undefined,
    dir => capabilities = createMediaCapabilities(dir));
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const lstat = fs.lstat;
  const path = join(await fs.realpath(root), "extensions", "capabilities.v1.json");
  let paused = false;
  const mock = t.mock.method(fs, "lstat", async (file, options) => {
    if (!paused && file === path && options?.bigint) {
      paused = true;
      entered.resolve();
      await gate.promise;
      throw Object.assign(new Error("File absent during old read"), { code: "ENOENT" });
    }
    return lstat(file, options);
  });
  syncBuiltinESMExports();
  const starting = coordinator.start();
  try {
    await entered.promise;
    await coordinator.legacy.stop();
    await mkdir(join(root, "extensions"));
    await writeFile(path, JSON.stringify({
      version: 1, appId: appA, bindings: [], roleSlots: [], capabilities: [], routes: [], producers: [],
    }));
    await coordinator.legacy.start();
    assert.equal(capabilities.snapshot().status, "loaded");
    gate.resolve();
    await starting;
    assert.equal(capabilities.snapshot().status, "loaded");
  } finally {
    gate.resolve();
    await starting;
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test("B4-RV-20 retired startup cannot delete media after a delayed stat", async t => {
  const fake = new FakeLark();
  const { root, coordinator } = await fixture(t, cred => new FeishuChannel(cred, fake.deps), new FakeClock());
  const directory = join(new MediaFileStore({ root }).mediaRoot, "binding");
  const path = join(directory, "expired.txt");
  await mkdir(directory, { recursive: true });
  await writeFile(path, "fixture");
  const expired = new Date("2025-12-01T00:00:00.000Z");
  await fs.utimes(path, expired, expired);
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const lstat = fs.lstat;
  const mock = t.mock.method(fs, "lstat", async (file, options) => {
    const result = await lstat(file, options);
    if (file === path && options?.bigint) {
      entered.resolve();
      await gate.promise;
    }
    return result;
  });
  syncBuiltinESMExports();
  const starting = coordinator.start();
  try {
    await entered.promise;
    await coordinator.legacy.stop();
    gate.resolve();
    await starting;
    assert.equal(await fs.readFile(path, "utf8").catch(error => {
      if (error.code !== "ENOENT") throw error;
      return null;
    }), "fixture");
  } finally {
    gate.resolve();
    await starting;
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test("B4-RV-21 a late summary send cannot settle the restarted session's recovery", async t => {
  const fake = new FakeLark();
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  let posts = 0;
  class HeldSummaryChannel extends FeishuChannel {
    async sendF7Card() {
      posts++;
      entered.resolve();
      await gate.promise;
      return { kind: "dispatched", result: { kind: "sent", messageId: "summary-card" } };
    }
  }
  const { root, coordinator } = await fixture(t, cred => new HeldSummaryChannel(cred, fake.deps), new FakeClock());
  const seed = assembleStorage(root);
  try {
    await seed.state.update(d => {
      const binding = { chatId: "chat", ownerOpenId: "owner", agentId: "agent", boundAt: verifiedAt };
      d.bindings.push(binding);
      d.roleFollow.summaries.push({
        ...binding, key: "summary", appId: appA, displayName: "Role", count: 1, attempts: 0,
        nextAt: verifiedAt, createdAt: verifiedAt, status: "pending",
      });
    });
  } finally {
    await seed.close();
  }
  let oldFlush;
  let newFlush;
  try {
    await coordinator.start();
    await entered.promise;
    oldFlush = coordinator.legacy.follow.flush();
    await coordinator.legacy.stop();
    await coordinator.legacy.start();
    newFlush = coordinator.legacy.follow.flush();
    gate.resolve();
    await Promise.all([oldFlush, newFlush]);
    const state = JSON.parse(await fs.readFile(join(root, "state.json"), "utf8"));
    assert.equal(state.roleFollow.summaries[0]?.status, "uncertain");
    assert.equal(posts, 1);
  } finally {
    gate.resolve();
    await Promise.allSettled([oldFlush, newFlush]);
  }
});
