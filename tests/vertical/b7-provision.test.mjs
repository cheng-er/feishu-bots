import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

import { createBotCoordinator } from "../../server/bots/coordinator.ts";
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

async function fixture(t, { manualReady = false, lostReceipt = false, patchFails = false, createAgent = false, beforeWelcome } = {}) {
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
  let coordinator;
  function launch() {
    coordinator = createBotCoordinator({
      root, home: root, clock, statusCards: false, feishu: larks[manager].deps,
      connect: async () => new FakePaseo(clock),
      claimApplication: async () => async () => {},
      provisionAgentHost: async () => {
        assert.ok(createAgent, "the reserved agent must not be created again");
        return { close: async () => {}, host: {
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
            delivered.set(req.data.uuid, "welcome-receipt");
            if (lostReceipt && attempts.length === 1) throw new Error("response lost after delivery");
            return { code: 0, data: { message_id: delivered.get(req.data.uuid), chat_id: "role-dm" } };
          };
          return client;
        } };
      },
      connectRole: async (_home, {clientId}) => ({
        connected: () => true, close: async () => {}, agent: {
          receiptsSupported: async () => true, snapshot: async () => ({ archived: false, busy: false }),
          tail: async () => ({ epoch: "fixture", seq: 0 }),
          send: async (agent, text, key) => { dispatches.push({ clientId, agent, text, key }); return "accepted"; },
          permissions: async () => [], finalReply: async () => ({ kind: "reply", text: "B7 reply" }),
        },
      }),
    }, createRuntime);
    return coordinator.start();
  }
  t.after(async () => { await coordinator?.dispose(); await rm(root, { recursive: true, force: true }); });
  return { root, larks, attempts, delivered, dispatches, creates, saved, launch, clock, get coordinator() { return coordinator; } };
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
  assert.equal(patch.card.header.title.content, "Created");
  assert.doesNotMatch(JSON.stringify(patch.card), /callback|open_url/);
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
