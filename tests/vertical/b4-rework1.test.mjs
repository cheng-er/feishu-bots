import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBotCoordinator } from "../../server/bots/coordinator.ts";
import { createRuntime } from "../../server/runtime.ts";
import { createManagerMenu } from "../../server/bots/manager-menu.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";
import { FakeLark, wireEvent } from "../fakes/fake-lark.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { waitUntil } from "../helpers/wait.ts";

const appId = "cli_0000000000000001";
const catalog = [{provider:"codex",label:"Codex",enabled:true,status:"ready",modes:[{id:"auto",label:"Auto"}],models:[{id:"model",label:"Model",thinkingOptions:[]}]}];

test("B4-RV-01 legacy login survives a setup recovery write failure", async t => {
  const root = await mkdtemp(join(tmpdir(), "b4-review-failure-"));
  const legacy = assembleStorage(root);
  const operations = new BotOperationsStore({ root });
  let coordinator;
  t.after(async () => {
    await coordinator?.dispose();
    await legacy.close();
    await operations.close();
    await rm(root, { recursive: true, force: true });
  });
  await legacy.secrets.write({ appId, appSecret: "fixture" });
  await legacy.state.update(d => { d.bindings = [{ agentId: "agent", chatId: "group", ownerOpenId: "owner", boundAt: "2026-01-01T00:00:00.000Z" }]; });
  await legacy.close();
  await operations.load();
  await operations.update(d => { d.operations.op = {
    id: "op", managerAppId: appId, managerOwnerOpenId: "owner", formMessageId: "form",
    confirmationMessageId: "confirm", phase: "awaiting_confirmation", name: "Bot",
    description: "", provider:"codex", model:"model", cwd: root,
  }; });
  const fake = new FakeLark();
  const host = new FakePaseo(new FakeClock());
  coordinator = createBotCoordinator({
    root, home: root, feishu: fake.deps, connect: async () => host, claimApplication: async () => async () => {},
    managementAvailable: () => coordinator.managementAvailable(),
    setupRegisterApp: async () => assert.fail("unexpected registration"),
  }, createRuntime);
  const update = BotOperationsStore.prototype.update;
  let injected = 0;
  BotOperationsStore.prototype.update = function () {
    injected++;
    return Promise.reject(Object.assign(new Error("fixture: operation write rejected"), { code: "EACCES" }));
  };
  try { await coordinator.start(); }
  finally { BotOperationsStore.prototype.update = update; }
  assert.equal(injected, 1);
  assert.equal(operations.get().operations.op.phase, "awaiting_confirmation");
  const result = { websocketStarts: fake.started, ...coordinator.legacy.status() };
  console.log(JSON.stringify(result));
  assert.equal(fake.started, 1, "legacy websocket should be started even without setup recovery");
  assert.equal(coordinator.legacy.setupStatus(), "needs_reconciliation");
  assert.equal(coordinator.legacy.status().state, "running");
  await fake.invoke(wireEvent({ sender: { sender_type: "user", sender_id: { open_id: "owner" } },
    message: { message_id: "legacy-msg", chat_id: "group", chat_type: "group", create_time: "1767225600000", message_type: "text", content: '{"text":"hello"}' } }));
  await waitUntil(() => host.calls.length > 0, "B4-RV-01 legacy message dispatched to host");
  assert.equal(host.calls.length, 1);
  const hasReply = () => fake.sent.some(item => item.chatId === "group" && JSON.stringify(item.card).includes("reply"));
  await waitUntil(hasReply, "B4-RV-01 legacy reply sent after recovery failure");
  assert.ok(hasReply(), "legacy reply is sent after recovery failure");
  await coordinator.dispose();
  const reopened = new BotOperationsStore({ root });
  await reopened.load();
  assert.equal(reopened.get().operations.op.phase, "awaiting_confirmation");
  await reopened.close();
  const nextFake = new FakeLark();
  coordinator = createBotCoordinator({ root, home: root, feishu: nextFake.deps, connect: async () => new FakePaseo(new FakeClock()), claimApplication: async () => async () => {},
    managementAvailable: () => coordinator.managementAvailable(), setupRegisterApp: async () => assert.fail("unexpected registration") }, createRuntime);
  await coordinator.start();
  assert.equal(nextFake.started, 1);
  assert.equal(coordinator.legacy.setupStatus(), "ready");
  const reconciled = new BotOperationsStore({ root }); await reconciled.load();
  assert.equal(reconciled.get().operations.op.phase, "needs_reconciliation");
  assert.equal(reconciled.get().operations.op.errorCode, "REGISTRATION_UNKNOWN");
  await reconciled.close();
});

test("B4-RV-02 revoked menu operator is withheld a form after config returns", async t => {
  const root = await mkdtemp(join(tmpdir(), "b4-review-identity-"));
  const store = new BotOperationsStore({ root }); await store.load();
  t.after(async () => { await store.close(); await rm(root, { recursive: true, force: true }); });
  const began = Promise.withResolvers();
  const gate = Promise.withResolvers();
  let identity = { appId, openId: "owner", verifiedAt: "2026-01-01T00:00:00Z" };
  let sent = 0;
  const manager = createManagerMenu({
    appId, locale: "en", store, identity: () => identity, catalog: async () => catalog,
    config: async () => {
      began.resolve();
      await gate.promise;
      return { profiles: [{ id: "p", name: "P", config: { provider: "codex" } }],
        directories: { version: 1, directories: [{ key: "w", name: "W", path: root }], autoCreateRoot: root } };
    },
    send: async () => { sent++; return { messageId: "form", chatId: "private" }; },
    start: async () => assert.fail("unexpected registration"),
    cancel: async () => assert.fail("unexpected cancellation"),
  });
  const opening = manager.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  await began.promise;
  identity = null;
  gate.resolve();
  await opening.catch(error => assert.equal(error.message, "Form delivery unavailable"));
  console.log(JSON.stringify({ formsSentAfterRevocation: sent }));
  assert.equal(sent, 0);
});

test("B4-RV-03 setup callback acknowledges durable acceptance before SDK work begins", async t => {
  const { createSetupService } = await import("../../server/bots/manager-menu.ts");
  const { cardActionHandler } = await import("../../server/channel/feishu/card-action.ts");
  const { wireCardAction } = await import("../fakes/fake-lark.ts");
  const root = await mkdtemp(join(tmpdir(), "b4-rework-ack-"));
  const store = new BotOperationsStore({ root }); await store.load();
  const gate = Promise.withResolvers(); let calls = 0;
  const service = await createSetupService({ appId, locale: "en", store,
    identity: () => ({ appId, openId: "owner", verifiedAt: "2026-01-01T00:00:00Z" }),
    config: async () => ({ directories: { version: 1, directories: [{ key: "w", name: "W", path: root }], autoCreateRoot: root } }), catalog: async () => catalog,
    send: async () => ({ messageId: "form", chatId: "private" }), update: async () => {},
    secrets: () => ({ read: async () => null, write: async () => {} }),
    registerApp: async () => { calls++; await gate.promise; throw new Error("fixture"); }, randomId: () => "id" });
  t.after(async () => { gate.resolve(); await service.stop(); await store.close(); await rm(root, { recursive: true, force: true }); });
  await service.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const invoke = async (revision, formValue) => { const raw=wireCardAction({ action:"new_bot_submit",formId:"id",revision,direction:"next" },{chatId:"private",messageId:"form"});raw.event.action.form_value=formValue;return cardActionHandler(service.action)(raw); };
  assert.equal((await invoke(0,{role:"Bot",directoryKey:"w",providerModel:JSON.stringify(["codex","model"])})).card.type,"raw");
  const response = await invoke(1,{modeId:"auto"});
  assert.equal(response.toast?.type, "info");
  assert.equal(calls, 0, "SDK work must begin after the callback resolves");
  await waitUntil(() => calls > 0, "B4-RV-03 SDK work starts after callback resolves");
  assert.equal(calls, 1);
});

test("B4-RV-04 stop during failed recovery never opens a stale websocket", async t => {
  const root = await mkdtemp(join(tmpdir(), "b4-stop-recovery-"));
  const legacy = assembleStorage(root);
  const operations = new BotOperationsStore({ root });
  let coordinator;
  t.after(async () => { await coordinator?.dispose(); await legacy.close(); await operations.close(); await rm(root, { recursive: true, force: true }); });
  await legacy.secrets.write({ appId, appSecret: "fixture" });
  await legacy.close();
  await operations.load();
  await operations.update(d => { d.operations.op = {
    id: "op", managerAppId: appId, managerOwnerOpenId: "owner", formMessageId: "form",
    confirmationMessageId: "confirm", phase: "awaiting_confirmation", name: "Bot",
    description: "", provider: "codex", model: "model", modeId: "auto", cwd: root,
  }; });
  const fake = new FakeLark();
  coordinator = createBotCoordinator({ root, home: root, feishu: fake.deps,
    connect: async () => new FakePaseo(new FakeClock()), claimApplication: async () => async () => {},
    managementAvailable: () => coordinator.managementAvailable(), setupRegisterApp: async () => assert.fail("unexpected registration") }, createRuntime);
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const update = BotOperationsStore.prototype.update;
  BotOperationsStore.prototype.update = function () { entered.resolve(); return gate.promise; };
  try {
    const starting = coordinator.start();
    await entered.promise;
    const stopping = coordinator.legacy.stop();
    gate.reject(Object.assign(new Error("fixture write failure"), { code: "EACCES" }));
    await Promise.all([starting, stopping]);
  } finally { BotOperationsStore.prototype.update = update; }
  assert.equal(coordinator.legacy.status().state, "stopped");
  assert.equal(fake.started, 0, "stopped runtime must not start a websocket");
  assert.equal(coordinator.legacy.setupStatus(), "disabled");
});
