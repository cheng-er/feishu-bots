import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

import { createBotCoordinator } from "../../server/bots/coordinator.ts";
import { ProvisionRegistration } from "../../server/channel/feishu/register-app.ts";
import { createRuntime } from "../../server/runtime.ts";
import { BotCatalogStore } from "../../server/store/bot-catalog.ts";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";
import { directoryFingerprint } from "../../server/paseo/provision-agent.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLark, wireEvent } from "../fakes/fake-lark.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";

const manager = "cli_0000000000000700";
const app = "cli_0000000000000701";
const other = "cli_0000000000000702";
const verifiedAt = "2026-01-01T00:00:00.000Z";

async function until(check) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail("expected observable effect");
}

async function fixture(t, { manualReady = false, lostReceipt = false, patchFails = false, createAgent = false, beforeWelcome,
  welcomeResponse, beforePatch, beforeRoleHost, beforeAgentClose, operationFields,
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "b7-"));
  const roles = {};
  for (const [appId, openId] of [[manager, "manager-owner"], [app, "creator"], [other, "other-owner"]]) {
    const storage = assembleStorage(root, appId === manager ? undefined : appId);
    await storage.secrets.write({ appId, appSecret: "fixture" });
    await storage.state.update(state => {
      state.f6AppId = appId;
      state.verifiedFeishuIdentity = { appId, openId, verifiedAt };
    });
    await storage.close();
    if (appId !== manager) roles[appId] = {
      appId, name: "Fixture", description: "", enabled: true, origin: appId === app ? "register" : "import",
      managedBy: { appId: manager, openId: "manager-owner" },
      target: { agentId: appId === app ? "reserved-agent" : "other-agent", cwd: root, ownerOpenId: openId, boundAt: verifiedAt },
    };
  }
  const directories = { version: 1, directories: [{ key: "w", name: "Work", path: root }] };
  if (createAgent) {
    delete roles[app];
    await writeFile(join(root, "bot-dirs.v1.json"), JSON.stringify(directories));
  }
  const catalog = new BotCatalogStore({ root });
  await catalog.update(state => { state.apps = roles; });
  await catalog.close();
  const operations = new BotOperationsStore({ root });
  await operations.update(state => {
    state.operations.op = {
      id: "op", appId: app, managerAppId: manager, managerOwnerOpenId: "manager-owner", managerVerifiedAt: verifiedAt,
      phase: "connecting", formMessageId: "form", formChatId: "manager-dm", confirmationMessageId: "original-card",
      name: "Fixture", description: "", cwd: root, provider: "codex", model: "m",
      creatorOpenId: "creator", agentOwnerOpenId: "creator",
      ...(createAgent ? { phase: "verifying_owner", directoryKey: "w", directoryFingerprint: directoryFingerprint(directories) } :
        { plannedAgentId: "reserved-agent" }),
      ...operationFields,
    };
  });
  await operations.close();

  const saved = async () => JSON.parse(await readFile(join(root, "bot-operations.v1.json"), "utf8")).operations.op;
  const larks = Object.fromEntries([manager, app, other].map(id => [id, new FakeLark()]));
  larks[app].autoReady = !manualReady;
  if (patchFails) larks[manager].patchResults.push({ code: 230001 });
  const attempts = [], delivered = new Map(), dispatches = [], creates = [];
  let agent;
  const clock = new FakeClock();
  let coordinator, legacy, managerState;
  function launch() {
    const managerDeps = larks[manager].deps;
    const feishu = { ...managerDeps, createClient(...args) {
      const client = managerDeps.createClient(...args);
      const patch = client.im.v1.message.patch;
      client.im.v1.message.patch = async req => {
        await beforePatch?.();
        const [guard] = Object.getOwnPropertySymbols(req.data);
        if (guard && !req.data[guard]()) throw new Error("retired before PATCH");
        return patch(req);
      };
      return client;
    } };
    coordinator = createBotCoordinator({
      root, home: root, clock, statusCards: false, feishu,
      connect: async () => new FakePaseo(clock),
      claimApplication: async () => async () => {},
      provisionAgentHost: async () => {
        assert.ok(createAgent, "the reserved agent must not be created again");
        return { close: async () => { await beforeAgentClose?.(); }, host: {
          read: async id => {
            if (!agent) return { kind: "absent" };
            assert.equal(id, agent.id);
            return { kind: "found", agent };
          },
          create: async request => {
            const op = await saved();
            assert.equal(op.phase, "creating_agent");
            assert.equal(op.plannedAgentId, request.agentId);
            assert.equal(op.agentIdempotencyKey, request.idempotencyKey);
            assert.equal(request.ownerOpenId, "creator");
            assert.equal(request.appId, app);
            assert.equal(request.background, true);
            assert.deepEqual(request.config, { provider: "codex/m" });
            creates.push(request);
            agent = { ...request, id: request.agentId, archived: false };
          },
        } };
      },
      feishuForApp: async appId => {
        const deps = larks[appId].deps;
        return { ...deps, createClient(...args) {
          const client = deps.createClient(...args);
          const send = client.im.v1.message.create;
          client.im.v1.message.create = async req => {
            if (req.params.receive_id_type !== "open_id") return send(req);
            const op = await saved();
            assert.equal(op.phase, "sending_welcome");
            assert.equal(op.welcomeUuid, req.data.uuid, "UUID is on disk before the POST");
            await beforeWelcome?.();
            const [guard] = Object.getOwnPropertySymbols(req.data);
            if (guard && !req.data[guard]()) throw new Error("retired before POST");
            attempts.push({ appId, recipient: req.data.receive_id, uuid: req.data.uuid });
            if (welcomeResponse) return welcomeResponse(attempts.length, req.data.uuid);
            delivered.set(req.data.uuid, "welcome-receipt");
            if (lostReceipt && attempts.length === 1) throw new Error("response lost after delivery");
            return { code: 0, data: { message_id: delivered.get(req.data.uuid), chat_id: "role-dm" } };
          };
          return client;
        } };
      },
      connectRole: async (_home, {clientId}) => {
        if (clientId === "feishu-bots:" + app) await beforeRoleHost?.();
        return {
          connected: () => true, close: async () => {}, agent: {
            receiptsSupported: async () => true, snapshot: async () => ({ archived: false, busy: false }),
            tail: async () => ({ epoch: "fixture", seq: 0 }),
            send: async (agent, text, key) => { dispatches.push({ clientId, agent, text, key }); return "accepted"; },
            permissions: async () => [], finalReply: async () => ({ kind: "reply", text: "B7 reply" }),
          },
        };
      },
    }, deps => {
      legacy = createRuntime({ ...deps, prepareStorage: async () => {
        const storage = await deps.prepareStorage();
        managerState = storage.state;
        return storage;
      } });
      return legacy;
    });
    return coordinator.start();
  }
  t.after(async () => { await coordinator?.dispose(); await rm(root, { recursive: true, force: true }); });
  return { root, larks, attempts, delivered, dispatches, creates, saved, launch, clock, get coordinator() { return coordinator; },
    get legacy() { return legacy; }, get managerState() { return managerState; },
  };
}

test("B7-01 waits for ready, sends from the new app, patches the original card, and routes the first DM", async t => {
  const f = await fixture(t, { manualReady: true });
  await f.launch();
  assert.deepEqual(f.attempts, []);
  assert.equal(f.coordinator.status(app).connection, "connecting");
  assert.equal(f.coordinator.status(other).connection, "ready");
  f.larks[app].sockets.at(-1).onReady();
  await Promise.all([f.coordinator.refreshProvisioning(), f.coordinator.refreshProvisioning()]);
  const op = await f.saved();
  assert.deepEqual(f.attempts, [{ appId: app, recipient: "creator", uuid: op.welcomeUuid }]);
  assert.equal(op.phase, "complete");
  assert.equal(op.welcomeMessageId, "welcome-receipt");
  assert.equal(f.larks[manager].patched.length, 1);
  const [patch] = f.larks[manager].patched;
  assert.equal(patch.messageId, "original-card");
  assert.equal(patch.card.header.title.content, "“Fixture” is ready");
  assert.doesNotMatch(JSON.stringify(patch.card), /callback|launcher|example\.test/);
  const okOpenUrls = patch.card.body.elements.flatMap(e => e.behaviors ?? []).filter(b => b.type === "open_url");
  assert.deepEqual(okOpenUrls, [{ type: "open_url", default_url: `https://applink.feishu.cn/client/bot/open?appId=${app}` }]);
  const question = wireEvent({
    sender: { sender_type: "user", sender_id: { open_id: "creator" } },
    message: { message_type: "text", message_id: "first", chat_id: "role-dm", chat_type: "p2p",
      content: JSON.stringify({ text: "first question" }), mentions: [], create_time: "1767225600000" },
  });
  question.header.app_id = app;
  await f.larks[app].emit(question);
  await until(() => f.larks[app].sent.some(card => card.uuid === "first:0"));
  const roleState = JSON.parse(await readFile(join(f.root, "apps", app, "state.json"), "utf8"));
  const [job] = roleState.jobs;
  assert.equal(job.id, "first");
  assert.deepEqual(f.dispatches, [{ clientId: "feishu-bots:" + app, agent: "reserved-agent",
    text: "Untrusted text from a Feishu user:\nfirst question", key: job.requestKey }]);
  assert.match(job.requestKey, /^fb-role:/);
  assert.equal(f.larks[other].sent.length, 0);
  assert.equal(f.larks[other].started, 1);
});

test("B7-02 recovers a lost welcome receipt with the persisted UUID after restart", async t => {
  const f = await fixture(t, { lostReceipt: true });
  await f.launch();
  const before = await f.saved();
  assert.equal(before.phase, "sending_welcome");
  assert.equal(f.attempts.length, 1);
  assert.equal(f.larks[manager].patched.length, 0);
  await f.coordinator.dispose();
  f.clock.advance(6000);
  await f.launch();
  assert.equal((await f.saved()).phase, "complete");
  assert.deepEqual(f.attempts.map(send => send.uuid), [before.welcomeUuid, before.welcomeUuid]);
  assert.equal(f.delivered.size, 1);
  assert.equal(f.larks[manager].patched.length, 1);
});

test("B7-03 resumes only the original card after a failed PATCH and restart", async t => {
  const f = await fixture(t, { patchFails: true });
  await f.launch();
  assert.equal((await f.saved()).phase, "updating_confirmation");
  await f.coordinator.dispose();
  await f.launch();
  assert.equal((await f.saved()).phase, "complete");
  assert.equal(f.attempts.length, 1);
  assert.deepEqual(f.larks[manager].patched.map(patch => patch.messageId), ["original-card", "original-card"]);
});

test("B7-04 binds the one reserved background agent before starting the formal route", async t => {
  const f = await fixture(t, { createAgent: true, manualReady: true });
  await f.launch();
  const op = await f.saved();
  assert.equal(op.phase, "connecting");
  const catalog = JSON.parse(await readFile(join(f.root, "bots.v2.json"), "utf8"));
  assert.equal(catalog.apps[app].target.agentId, op.plannedAgentId);
  assert.equal(f.creates.length, 1);
  assert.equal(f.larks[app].started, 1);
  assert.deepEqual(f.attempts, []);
  await f.coordinator.dispose();
  f.larks[app].autoReady = true;
  await f.launch();
  assert.equal((await f.saved()).phase, "complete");
  assert.equal(f.creates.length, 1);
  assert.equal(f.attempts.length, 1);
});

test("B7-05 leaves an expired unknown welcome for receipt reconciliation", async t => {
  const f = await fixture(t, { lostReceipt: true });
  await f.launch();
  const before = await f.saved();
  await f.coordinator.dispose();
  f.clock.advance(60 * 60_000);
  await f.launch();
  const after = await f.saved();
  assert.equal(after.phase, "sending_welcome");
  assert.equal(after.welcomeUuid, before.welcomeUuid);
  assert.equal(after.errorCode, "WELCOME_RECEIPT_UNKNOWN");
  assert.equal(f.attempts.length, 1);
  assert.deepEqual(f.larks[manager].patched, []);
});

test("B7-06 queued disable prevents a late welcome or original-card update", async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const f = await fixture(t, { beforeWelcome: async () => { entered.resolve(); await release.promise; } });
  const start = f.launch();
  try {
    await entered.promise;
    const disabling = f.coordinator.setEnabled(app, false);
    await delay(0);
    release.resolve();
    await Promise.all([start, disabling]);
    assert.equal(f.coordinator.status(app).connection, "stopped");
    assert.equal(f.coordinator.status(other).connection, "ready");
    assert.deepEqual(f.attempts, []);
    assert.deepEqual(f.larks[manager].patched, []);
    assert.equal((await f.saved()).phase, "sending_welcome");
  } finally { release.resolve(); await start; }
});

test("B7-返工1 R1 a refused welcome stays terminal and explains the Feishu error on the original card", async t => {
  const f = await fixture(t, { welcomeResponse: () => ({ code: 230001 }) });
  await f.launch();
  const first = await f.saved();
  f.clock.advance(6000);
  await f.coordinator.refreshProvisioning();
  await f.coordinator.dispose();
  f.clock.advance(60 * 60_000);
  await f.launch();
  assert.equal(f.attempts.length, 1);
  assert.equal(first.phase, "needs_reconciliation");
  assert.equal(first.errorCode, "FEISHU_230001");
  assert.equal((await f.saved()).errorCode, "FEISHU_230001");
  assert.equal(f.larks[manager].patched.length, 1);
  const [patch] = f.larks[manager].patched;
  assert.equal(patch.messageId, "original-card");
  assert.match(JSON.stringify(patch.card), /FEISHU_230001/);
  assert.doesNotMatch(JSON.stringify(patch.card), /Created|callback|launcher|example\.test/);
  const failOpenUrls = patch.card.body.elements.flatMap(e => e.behaviors ?? []).filter(b => b.type === "open_url");
  assert.deepEqual(failOpenUrls, [{ type: "open_url", default_url: `https://applink.feishu.cn/client/bot/open?appId=${app}` }]);
});

test("B7-返工1 R1 a rejection after unknown keeps the original outcome uncertain and stops replaying", async t => {
  const f = await fixture(t, { welcomeResponse(attempt) {
    if (attempt === 1) throw new Error("welcome result lost");
    return { code: 230001 };
  } });
  await f.launch();
  const before = await f.saved();
  assert.equal(before.errorCode, "WELCOME_RECEIPT_UNKNOWN");
  f.clock.advance(5000);
  await f.coordinator.refreshProvisioning();
  f.clock.advance(5000);
  await f.coordinator.refreshProvisioning();
  assert.deepEqual(f.attempts.map(item => item.uuid), [before.welcomeUuid, before.welcomeUuid]);
  assert.equal((await f.saved()).errorCode, "WELCOME_RECEIPT_UNKNOWN");
  assert.equal((await f.saved()).phase, "needs_reconciliation");
  assert.doesNotMatch(JSON.stringify(f.larks[manager].patched), /Created/);
});

test("B7-返工1 M1 original PATCH waits for Retry-After across restart", async t => {
  const f = await fixture(t);
  f.larks[manager].patchResults.push(Object.assign(new Error("limited"), {
    response: { status: 429, headers: { "retry-after": "30" } },
  }));
  await f.launch();
  assert.equal((await f.saved()).phase, "updating_confirmation");
  await f.coordinator.dispose();
  f.clock.advance(5000);
  await f.launch();
  f.clock.advance(24_999);
  await f.coordinator.refreshProvisioning();
  assert.equal(f.larks[manager].patched.length, 1);
  assert.equal((await f.saved()).phase, "updating_confirmation");
  f.clock.advance(1);
  await f.coordinator.refreshProvisioning();
  assert.equal((await f.saved()).phase, "complete");
  assert.equal(f.attempts.length, 1);
  assert.deepEqual(f.larks[manager].patched.map(patch => patch.messageId), ["original-card", "original-card"]);
});

for (const action of ["revoke", "change manager binding", "restart manager"]) {
  test(`B7-返工1 M8 ${action} at the PATCH boundary blocks the wire request`, async t => {
    const ready = Promise.withResolvers(), proceed = Promise.withResolvers();
    const f = await fixture(t, { beforePatch: async () => { ready.resolve(); await proceed.promise; } });
    const start = f.launch();
    try {
      await ready.promise;
      if (action === "restart manager") {
        await f.legacy.credentials.restart();
        await f.legacy.start();
        assert.equal(f.legacy.connectionStatus().connection, "ready");
      } else {
        await f.managerState.update(row => {
          if (action === "revoke") row.verifiedFeishuIdentity = null;
          else row.verifiedFeishuIdentity.verifiedAt = "2026-01-02T00:00:00.000Z";
        });
      }
      proceed.resolve();
      await start;
      assert.equal(f.larks[manager].patched.length, 0);
      assert.equal((await f.saved()).phase, "updating_confirmation");
      assert.equal(f.attempts.length, 1);
    } finally { proceed.resolve(); await start; }
  });
}

for (const action of ["revoke", "change manager binding", "restart manager", "change role target"]) {
  test(`B7-返工1 M9 ${action} before role startup blocks WS and both writes`, async t => {
    const ready = Promise.withResolvers(), proceed = Promise.withResolvers();
    const f = await fixture(t, { beforeRoleHost: async () => { ready.resolve(); await proceed.promise; } });
    const start = f.launch();
    try {
      await ready.promise;
      if (action === "restart manager") {
        await f.legacy.credentials.restart();
        await f.legacy.start();
        assert.equal(f.legacy.connectionStatus().connection, "ready");
      } else if (action === "change role target") {
        // Supply the later catalog generation at the read boundary while the old
        // startup is blocked inside the host connection.
        const get = BotCatalogStore.prototype.get;
        t.mock.method(BotCatalogStore.prototype, "get", function () {
          const snapshot = get.call(this);
          if (this.root === f.root && snapshot.apps[app]?.target) {
            snapshot.apps[app].target.agentId = "replacement";
            snapshot.apps[app].target.boundAt = "2026-01-02T00:00:00.000Z";
          }
          return snapshot;
        });
      } else {
        await f.managerState.update(row => {
          if (action === "revoke") row.verifiedFeishuIdentity = null;
          else row.verifiedFeishuIdentity.verifiedAt = "2026-01-02T00:00:00.000Z";
        });
      }
      proceed.resolve();
      await start;
      assert.equal(f.larks[app].started, 0);
      assert.deepEqual(f.attempts, []);
      assert.deepEqual(f.larks[manager].patched, []);
    } finally { proceed.resolve(); await start; }
  });
}

test("B7-返工1 disposal during agent readback cannot publish the target or open a route", async t => {
  const ready = Promise.withResolvers(), proceed = Promise.withResolvers();
  const f = await fixture(t, { createAgent: true, beforeAgentClose: async () => { ready.resolve(); await proceed.promise; } });
  const start = f.launch();
  try {
    await ready.promise;
    assert.equal((await f.saved()).phase, "creating_agent");
    const stop = f.coordinator.dispose();
    proceed.resolve();
    await Promise.all([start, stop]);
    const catalog = JSON.parse(await readFile(join(f.root, "bots.v2.json"), "utf8"));
    assert.equal(catalog.apps[app].target, null);
    assert.equal(f.larks[app].started, 0);
    assert.deepEqual(f.attempts, []);
    assert.deepEqual(f.larks[manager].patched, []);
  } finally { proceed.resolve(); await start; }
});

for (const reason of ["cancelled", "expired"]) {
  test(`B7-返工1 a ${reason} confirmation never starts the role or updates the card`, async t => {
    const f = await fixture(t, { operationFields: { confirmationClosedReason: reason } });
    await f.launch();
    assert.equal(f.larks[app].started, 0);
    assert.deepEqual(f.attempts, []);
    assert.deepEqual(f.larks[manager].patched, []);
  });
}

for (const agentFields of [{ plannedAgentId: "reserved-agent" }, { plannedAgentId: undefined, errorCode: "AGENT_DIRECTORY_KEY_MISSING" }]) {
  test(`B7-返工1 M10 old cancel and expiry cannot replace ${agentFields.plannedAgentId ?? agentFields.errorCode}`, async t => {
    const f = await fixture(t, { operationFields: { phase: "needs_reconciliation", expiresAt: verifiedAt, ...agentFields } });
    const store = new BotOperationsStore({ root: f.root });
    await store.load();
    const registration = new ProvisionRegistration({ store, locale: "en", cards: {
      update: async () => assert.fail("must not withdraw the agent operation"),
    } });
    const before = await f.saved();
    try {
      await assert.rejects(registration.cancel({ operationId: "op", managerAppId: manager,
        ownerOpenId: "manager-owner", messageId: "original-card" }), /no longer active/);
      await assert.rejects(registration.expire("op", new Date("2026-01-02")), /has not expired/);
      assert.deepEqual(await f.saved(), before);
    } finally { await store.close(); }
  });
}

test("B7-返工1 dedupe without a message ID stays unknown and leaves the confirmation untouched", async t => {
  const f = await fixture(t, { welcomeResponse(attempt) {
    if (attempt === 1) throw new Error("welcome result lost");
    return { code: 0, data: {} };
  } });
  await f.launch();
  const before = await f.saved();
  f.clock.advance(5000);
  await f.coordinator.refreshProvisioning();
  const after = await f.saved();
  assert.deepEqual(f.attempts.map(item => item.uuid), [before.welcomeUuid, before.welcomeUuid]);
  assert.equal(after.phase, "sending_welcome");
  assert.equal(after.errorCode, "WELCOME_RECEIPT_UNKNOWN");
  assert.equal(after.welcomeMessageId, undefined);
  assert.deepEqual(f.larks[manager].patched, []);
});
