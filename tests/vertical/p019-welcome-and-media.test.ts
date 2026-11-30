import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { createMediaCapabilities } from "../../server/media/capabilities.ts";
import { writeAppSecret } from "../../server/store/secret-store.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLark, wireCardAction, wireEvent } from "../fakes/fake-lark.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import {
  FakeMediaLarkHttp,
  MediaPaseo,
  appId as mediaAppId,
  declaration,
  imageKey,
  installDeclaration,
} from "../g/media/media-support.ts";

const managerAppId = "cli_0000000000000900";
const roleAppId = "cli_0000000000000901";
const verifiedAt = "2026-11-27T15:00:00.000Z";

async function waitUntil(condition: () => boolean | Promise<boolean>, timeoutMs: number, label: string) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (await condition()) return;
    await delay(15);
  }
  assert.fail(label);
}

/** Start a coordinator with the 5s provisioning fallback deferred so completion proves immediate wakeup. */
async function startWithout5sPoll(coordinator: { start(): Promise<void> }): Promise<() => number> {
  let pollTicks = 0;
  const realSetInterval = globalThis.setInterval;
  globalThis.setInterval = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (ms === 5000) {
      return realSetInterval((...cbArgs: unknown[]) => { pollTicks++; return fn(...cbArgs); }, 60_000, ...args);
    }
    return realSetInterval(fn, ms, ...args);
  }) as typeof setInterval;
  try {
    await coordinator.start();
  } finally {
    globalThis.setInterval = realSetInterval;
  }
  return () => pollTicks;
}

test("P019-A1 new bot sends welcome immediately after platform confirmation without 5s poll or user DM", async t => {
  const root = await mkdtemp(join(tmpdir(), "p019-a1-"));
  const fakeCatalog = [{
    provider: "antigravity", label: "Antigravity", enabled: true, status: "ready",
    modes: [{ id: "full-access", label: "Full access" }],
    models: [{ id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", isDefault: true, thinkingOptions: [{ id: "high", label: "High" }], defaultThinkingOptionId: "high" }],
  }];
  Reflect.set(globalThis, Symbol.for("p019.catalog"), async () => fakeCatalog);
  const loader = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "../paseo/daemon.ts" && context.parentURL?.includes("/server/bots/manager-menu.ts")) {
        return {
          url: "data:text/javascript,export const readWizardCatalog=(...args)=>globalThis[Symbol.for('p019.catalog')](...args)",
          shortCircuit: true,
        };
      }
      return next(specifier, context);
    },
  });
  const { createBotCoordinator } = await import("../../server/bots/coordinator.ts");
  const { createRuntime } = await import("../../server/runtime.ts");

  const legacyStorage = assembleStorage(root);
  await legacyStorage.secrets.write({ appId: managerAppId, appSecret: "manager-secret" });
  await legacyStorage.state.update(draft => {
    draft.f6AppId = managerAppId;
    draft.verifiedFeishuIdentity = { appId: managerAppId, openId: "manager-owner", verifiedAt };
  });
  await legacyStorage.close();
  await writeFile(join(root, "bot-dirs.v1.json"), JSON.stringify({
    version: 1,
    directories: [{ key: "w", name: "Work", path: root }], autoCreateRoot: root,
  }));

  const managerLark = new FakeLark();
  const roleLark = new FakeLark();
  const managerOpenIdSent: { receiveId: string; card: Record<string, unknown>; uuid: string }[] = [];
  const roleOpenIdSent: { receiveId: string; card: Record<string, unknown>; uuid: string }[] = [];
  const wrapOpenId = (
    base: typeof managerLark.deps,
    bucket: typeof managerOpenIdSent,
    tag: string,
  ): typeof managerLark.deps => ({
    ...base,
    createClient(cred, signal, purpose) {
      const client = base.createClient(cred, signal, purpose);
      const create = client.im.v1.message.create;
      client.im.v1.message.create = async req => {
        if (req.params.receive_id_type !== "open_id") return create(req);
        bucket.push({ receiveId: req.data.receive_id, card: JSON.parse(req.data.content), uuid: req.data.uuid });
        return { code: 0, data: { message_id: `${tag}-${bucket.length}`, chat_id: `${tag}-dm` } };
      };
      return client;
    },
  });

  const clock = new FakeClock();
  const agentCreated = new Map<string, Record<string, unknown>>();
  const confirmRegistration = Promise.withResolvers<void>();
  let coordinator: ReturnType<typeof createBotCoordinator> | undefined;
  t.after(async () => {
    confirmRegistration.resolve();
    await coordinator?.dispose();
    loader.deregister();
    Reflect.deleteProperty(globalThis, Symbol.for("p019.catalog"));
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  coordinator = createBotCoordinator({
    root, home: root, clock, statusCards: false,
    feishu: wrapOpenId(managerLark.deps, managerOpenIdSent, "mgr"),
    feishuForApp: async appId => wrapOpenId((appId === roleAppId ? roleLark : managerLark).deps, roleOpenIdSent, "role"),
    claimApplication: async () => async () => {},
    connect: async () => new FakePaseo(clock),
    managementAvailable: () => coordinator!.managementAvailable(),
    setupRegisterApp: async options => {
      await options.onQRCodeReady({ url: "https://example.test/confirm", expireIn: 120 });
      await confirmRegistration.promise;
      return { client_id: roleAppId, client_secret: "role-secret", user_info: { open_id: "creator" } };
    },
    provisionAgentHost: async () => ({
      close: async () => {},
      host: {
        read: async id => {
          const found = agentCreated.get(id);
          return found ? { kind: "found", agent: found as never } : { kind: "absent" };
        },
        create: async req => {
          agentCreated.set(req.agentId, { ...req, id: req.agentId, archived: false });
        },
      },
    }),
    connectRole: async () => ({
      connected: () => true,
      close: async () => {},
      agent: {
        receiptsSupported: async () => true,
        snapshot: async () => ({ archived: false, busy: false }),
        tail: async () => ({ epoch: "e", seq: 0 }),
        send: async () => "accepted",
        permissions: async () => [],
        finalReply: async () => ({ kind: "reply", text: "ok" }),
      },
    }),
  }, createRuntime);

  const pollTicks = await startWithout5sPoll(coordinator);
  const menu = wireEvent({ event_key: "new_bot", operator: { operator_id: { open_id: "manager-owner" } } }, "application.bot.menu_v6");
  await managerLark.invoke({ ...menu, header: { ...menu.header, app_id: managerAppId } });
  await waitUntil(() => managerOpenIdSent.length === 1, 1500, "wizard form sent");

  const formCard = managerOpenIdSent[0].card as {
    body: {
      elements: Array<{
        tag?: string;
        elements?: Array<{
          tag?: string;
          columns?: Array<{ elements?: Array<{ behaviors?: Array<{ value?: { formId?: string } }> }> }>;
        }>;
      }>;
    };
  };
  const submitColumnSet = formCard.body.elements.find(el => el.tag === "form")?.elements?.find((el) => el.tag === "column_set");
  const formId = submitColumnSet?.columns?.[0]?.elements?.[0]?.behaviors?.[0]?.value?.formId ?? "";
  assert.ok(formId.length > 0, "wizard formId should be present in submit column_set");
  const submit = async (revision: number, formValue: Record<string, string>) => {
    const action = wireCardAction({ action: "new_bot_submit", formId, revision, direction: "next" }, {
      openId: "manager-owner", chatId: "mgr-dm", messageId: "mgr-1",
    });
    action.header.app_id = managerAppId;
    action.event.action.form_value = formValue;
    return managerLark.invoke(action);
  };

  await submit(0, { role: "TestBot", directoryKey: "w", providerModel: JSON.stringify(["antigravity", "gemini-4-hydrogen"]) });
  await submit(1, { thinkingOptionId: "high", modeId: "full-access" });
  await waitUntil(() => managerLark.patched.some(p => p.messageId === "mgr-1" && /new_bot_cancel/.test(JSON.stringify(p.card))), 1500, "confirmation card patched onto form message");

  // User confirms creation in Feishu Open Platform without sending any DM to the new bot.
  confirmRegistration.resolve();

  // Must finish welcome & "Created" card immediately without relying on the 5s polling timer or user DM.
  await waitUntil(async () => {
    const ops = JSON.parse(await readFile(join(root, "bot-operations.v1.json"), "utf8")).operations as Record<string, { phase: string }>;
    const op = Object.values(ops)[0];
    return op?.phase === "complete" && roleOpenIdSent.length === 1 &&
      managerLark.patched.some(p => /is ready.*succeed_filled/.test(JSON.stringify(p.card)));
  }, 30_000, "welcome and Created card must arrive immediately without waiting for 5s poll or user DM");
  assert.equal(pollTicks(), 0);

  assert.equal(roleOpenIdSent.length, 1);
  assert.equal(roleOpenIdSent[0].receiveId, "creator");
  assert.match(JSON.stringify(roleOpenIdSent[0].card), /Just message me here/);
});

test("P019-A2 delayed role WS onReady sends welcome immediately and before an early user DM reply", async t => {
  const { createBotCoordinator } = await import("../../server/bots/coordinator.ts");
  const { createRuntime } = await import("../../server/runtime.ts");
  const { BotCatalogStore } = await import("../../server/store/bot-catalog.ts");
  const { BotOperationsStore } = await import("../../server/store/bot-operations.ts");
  const root = await mkdtemp(join(tmpdir(), "p019-a2-"));
  const legacyStorage = assembleStorage(root);
  await legacyStorage.secrets.write({ appId: managerAppId, appSecret: "manager-secret" });
  await legacyStorage.state.update(draft => {
    draft.f6AppId = managerAppId;
    draft.verifiedFeishuIdentity = { appId: managerAppId, openId: "manager-owner", verifiedAt };
  });
  await legacyStorage.close();

  const roleStorage = assembleStorage(root, roleAppId);
  await roleStorage.secrets.write({ appId: roleAppId, appSecret: "role-secret" });
  await roleStorage.state.update(draft => {
    draft.f6AppId = roleAppId;
    draft.verifiedFeishuIdentity = { appId: roleAppId, openId: "creator", verifiedAt };
  });
  await roleStorage.close();

  const directories = { version: 1, directories: [{ key: "w", name: "Work", path: root }], autoCreateRoot: root };
  await writeFile(join(root, "bot-dirs.v1.json"), JSON.stringify(directories));

  const catalog = new BotCatalogStore({ root });
  await catalog.update(state => {
    state.apps[roleAppId] = {
      appId: roleAppId, name: "Role", description: "", enabled: true, origin: "register",
      managedBy: { appId: managerAppId, openId: "manager-owner" },
      target: { agentId: "role-agent", cwd: root, ownerOpenId: "creator", boundAt: verifiedAt },
    };
  });
  await catalog.close();

  const operations = new BotOperationsStore({ root });
  await operations.update(state => {
    state.operations.op1 = {
      id: "op1", appId: roleAppId, managerAppId, managerOwnerOpenId: "manager-owner", managerVerifiedAt: verifiedAt,
      phase: "connecting", formMessageId: "form", formChatId: "mgr-dm", confirmationMessageId: "confirm-card",
      name: "Role", description: "", cwd: root, provider: "antigravity", model: "gemini-4-hydrogen",
      creatorOpenId: "creator", agentOwnerOpenId: "creator", plannedAgentId: "role-agent",
    };
  });
  await operations.close();

  const managerLark = new FakeLark();
  const roleLark = new FakeLark();
  roleLark.autoReady = false;
  const order: string[] = [];
  const roleOpenIdDeps: typeof roleLark.deps = {
    ...roleLark.deps,
    createClient(cred, signal, purpose) {
      const client = roleLark.deps.createClient(cred, signal, purpose);
      const create = client.im.v1.message.create;
      client.im.v1.message.create = async req => {
        if (req.params.receive_id_type !== "open_id") return create(req);
        await delay(50);
        order.push("welcome");
        return { code: 0, data: { message_id: "welcome-1", chat_id: "role-dm" } };
      };
      return client;
    },
  };

  let coordinator: ReturnType<typeof createBotCoordinator> | undefined;
  t.after(async () => {
    await coordinator?.dispose();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  coordinator = createBotCoordinator({
    root, home: root, clock: new FakeClock(), statusCards: false,
    feishu: managerLark.deps,
    feishuForApp: async () => roleOpenIdDeps,
    claimApplication: async () => async () => {},
    connect: async () => new FakePaseo(new FakeClock()),
    connectRole: async () => ({
      connected: () => true,
      close: async () => {},
      agent: {
        receiptsSupported: async () => true,
        snapshot: async () => ({ archived: false, busy: false }),
        tail: async () => ({ epoch: "e", seq: 0 }),
        send: async () => { order.push("agent_send"); return "accepted"; },
        permissions: async () => [],
        finalReply: async () => ({ kind: "reply", text: "reply-1" }),
      },
    }),
  }, createRuntime);

  const pollTicks = await startWithout5sPoll(coordinator);
  assert.equal(coordinator.status(roleAppId)?.connection, "connecting");
  assert.deepEqual(order, []);

  // Simulate WS becoming ready after start(), followed immediately by an impatient user DM.
  roleLark.sockets.at(-1)!.onReady?.();
  const dm = wireEvent({
    sender: { sender_type: "user", sender_id: { open_id: "creator" } },
    message: {
      message_id: "dm-early", chat_id: "role-dm", chat_type: "p2p", message_type: "text",
      content: JSON.stringify({ text: "hello" }), mentions: [], create_time: String(Date.now()),
    },
  });
  dm.header.app_id = roleAppId;
  await roleLark.emit(dm);

  await waitUntil(() => order.includes("welcome") && order.includes("agent_send"), 1500, "welcome and reply dispatched immediately on onReady");
  assert.deepEqual(order, ["welcome", "agent_send"]);
});

async function setupLegacyMediaFixture(t: TestContext, options: {
  capabilities?: ReturnType<typeof declaration> | null;
  bindings?: { chatId: string; agentId: string; ownerOpenId: string; boundAt: string }[];
} = {}) {
  const { createRuntime } = await import("../../server/runtime.ts");
  const home = await mkdtemp(join(tmpdir(), "p019-b1-"));
  const root = join(home, "plugin-data", "feishu-bots");
  const clock = new FakeClock();
  const lark = new FakeMediaLarkHttp();
  const feishu = await lark.installMedia(t);
  const paseo = new MediaPaseo(clock, home);
  await writeAppSecret(root, { appId: mediaAppId, appSecret: "fixture" });
  if (options.capabilities) {
    await installDeclaration(root, options.capabilities);
  }
  const store = new StateStore({ root });
  await store.load();
  await store.update(draft => {
    draft.bindings = options.bindings ?? [
      { chatId: "oc_bound_grp", agentId: "agent-grp", ownerOpenId: "ou_owner", boundAt: "2026-11-27T13:43:31.249Z" },
      { chatId: "oc_bound_dm", agentId: "agent-dm", ownerOpenId: "ou_owner", boundAt: "2026-11-27T13:43:31.249Z" },
    ];
  });
  await store.close();
  const capabilities = createMediaCapabilities(root);
  const runtime = createRuntime({
    root, home, feishu, clock, statusCards: false,
    mediaCapabilities: capabilities,
    connect: async () => paseo,
  });
  t.after(async () => {
    await runtime.stop();
    await rm(home, { recursive: true, force: true });
  });
  await runtime.start();
  await waitUntil(() => runtime.status().state === "running", 3000, "legacy runtime running");
  return { root, clock, lark, paseo, runtime };
}

test("P019-B1 legacy bound group and DM notify visibly when inbound media lacks capability grant", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  // Stale declaration for old binding generation (exact live rebound scenario).
  const stale = declaration("agent-old", "oc_bound_grp", "2026-11-25T12:08:41.873Z");
  const f = await setupLegacyMediaFixture(t, { capabilities: stale });

  for (const [id, chatId, chatType] of [
    ["om_grp_img", "oc_bound_grp", "group"],
    ["om_dm_img", "oc_bound_dm", "p2p"],
  ] as const) {
    const event = wireEvent({
      sender: { sender_id: { open_id: "ou_owner" }, sender_type: "user" },
      message: {
        message_id: id, chat_id: chatId, chat_type: chatType, message_type: "image",
        create_time: String(Date.parse(f.clock.now())), content: JSON.stringify({ image_key: imageKey }),
      },
    });
    await f.lark.invoke(event);
    // Replay same event ID: must not duplicate notices.
    await f.lark.invoke(event);
  }

  await waitUntil(
    () => f.lark.sent.some(s => s.chatId === "oc_bound_grp") && f.lark.sent.some(s => s.chatId === "oc_bound_dm"),
    1500,
    "bound group and bound DM must receive explicit media-denied notices",
  );
  await delay(50);

  assert.equal(f.lark.mediaRequests.length, 0);
  assert.equal(f.paseo.uploads.length, 0);
  assert.equal(f.paseo.mediaSends.length, 0);
  assert.equal(f.lark.sent.filter(s => s.chatId === "oc_bound_grp").length, 1);
  assert.equal(f.lark.sent.filter(s => s.chatId === "oc_bound_dm").length, 1);
  assert.match(JSON.stringify(f.lark.sent[0].card), /can’t receive images or files/i);
  assert.ok(warn.mock.calls.some(call => call.arguments[1] === "G_NOT_AUTHORIZED"));
});

test("P019-B2 role bot queues a bare owner group attachment silently and still notifies for ungranted private media", async t => {
  const { createBotCoordinator } = await import("../../server/bots/coordinator.ts");
  const { createRuntime } = await import("../../server/runtime.ts");
  const { BotCatalogStore } = await import("../../server/store/bot-catalog.ts");
  const warn = t.mock.method(console, "warn", () => {});
  const root = await mkdtemp(join(tmpdir(), "p019-b2-"));
  const roleStorage = assembleStorage(root, roleAppId);
  await roleStorage.secrets.write({ appId: roleAppId, appSecret: "role-secret" });
  await roleStorage.state.update(draft => {
    draft.f6AppId = roleAppId;
    draft.verifiedFeishuIdentity = { appId: roleAppId, openId: "owner0", verifiedAt };
    draft.bindings.push({ chatId: "oc_role_grp", agentId: "role-agent", ownerOpenId: "owner0", boundAt: verifiedAt });
  });
  await roleStorage.close();

  const catalog = new BotCatalogStore({ root });
  await catalog.update(state => {
    state.apps[roleAppId] = {
      appId: roleAppId, name: "Role", description: "", enabled: true, origin: "import",
      managedBy: { appId: managerAppId, openId: "manager-owner" },
      target: { agentId: "role-agent", cwd: root, ownerOpenId: "owner0", boundAt: verifiedAt },
    };
  });
  await catalog.close();

  const roleLark = new FakeLark();
  const resourceReads: unknown[] = [];
  const uploads: unknown[] = [];
  let coordinator: ReturnType<typeof createBotCoordinator> | undefined;
  t.after(async () => {
    await coordinator?.dispose();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  coordinator = createBotCoordinator({
    root, home: root, clock: new FakeClock(), statusCards: false,
    claimApplication: async () => async () => {},
    feishuForApp: async () => ({
      ...roleLark.deps,
      createClient(cred, signal, purpose) {
        const c = roleLark.deps.createClient(cred, signal, purpose);
        c.im.v1.messageResource = { get: async req => { resourceReads.push(req); throw new Error("unexpected read"); } };
        return c;
      },
    }),
    connectRole: async () => ({
      connected: () => true,
      close: async () => {},
      uploadFile: async req => { uploads.push(req); return { kind: "failed", error: "unexpected" }; },
      agent: {
        receiptsSupported: async () => true,
        snapshot: async () => ({ archived: false, busy: false }),
        tail: async () => ({ epoch: "e", seq: 0 }),
        send: async () => "accepted",
        permissions: async () => [],
        finalReply: async () => ({ kind: "reply", text: "ok" }),
      },
    }),
  }, createRuntime);

  const pollTicks = await startWithout5sPoll(coordinator);
  await waitUntil(() => coordinator!.status(roleAppId)?.connection === "ready", 3000, "role runtime ready");

  const emitImage = async (id: string, chatId: string, chatType: "group" | "p2p", sender: string) => {
    const raw = wireEvent({
      sender: { sender_type: "user", sender_id: { open_id: sender } },
      message: {
        message_id: id, chat_id: chatId, chat_type: chatType, message_type: "image",
        content: JSON.stringify({ image_key: imageKey }), mentions: [], create_time: String(Date.now()),
      },
    });
    await roleLark.emit({ ...raw, header: { ...raw.header, app_id: roleAppId } });
  };

  // Negative/boundary cases: non-owner in bound group, and bare image in unbound group must stay silent.
  await emitImage("om_stranger", "oc_role_grp", "group", "stranger");
  await emitImage("om_unbound_grp", "oc_unbound", "group", "owner0");
  await delay(50);
  assert.equal(roleLark.sent.length, 0);

  // The group receipt is silent. Only the ungranted private attachment gets a notice.
  await emitImage("om_role_grp_img", "oc_role_grp", "group", "owner0");
  await emitImage("om_role_dm_img", "oc_role_dm", "p2p", "owner0");

  await waitUntil(
    () => roleLark.sent.some(s => s.chatId === "oc_role_dm"),
    1500,
    "role DM must receive an explicit media-denied notice",
  );
  await delay(50);

  assert.ok(roleLark.sent.every(s => s.chatId === "oc_role_dm"));
  assert.equal(resourceReads.length, 0);
  assert.equal(uploads.length, 0);
  const roleState = JSON.parse(await readFile(join(root, "apps", roleAppId, "state.json"), "utf8"));
  assert.equal(roleState.jobs.length, 0);
  assert.ok(warn.mock.calls.some(call => call.arguments[1] === "G_NOT_AUTHORIZED"));
});

test("P020+P019 cross-check: abandon aborts pending confirmation without phantom welcome and never breaks heldWelcomeApps after confirmation", async t => {
  const root = await mkdtemp(join(tmpdir(), "p020-p019-cross-"));
  const fakeCatalog = [{
    provider: "antigravity", label: "Antigravity", enabled: true, status: "ready",
    modes: [{ id: "full-access", label: "Full access" }],
    models: [{ id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", isDefault: true, thinkingOptions: [{ id: "high", label: "High" }], defaultThinkingOptionId: "high" }],
  }];
  Reflect.set(globalThis, Symbol.for("p019.catalog"), async () => fakeCatalog);
  const loader = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "../paseo/daemon.ts" && context.parentURL?.includes("/server/bots/manager-menu.ts")) {
        return {
          url: "data:text/javascript,export const readWizardCatalog=(...args)=>globalThis[Symbol.for('p019.catalog')](...args)",
          shortCircuit: true,
        };
      }
      return next(specifier, context);
    },
  });
  const { createBotCoordinator } = await import("../../server/bots/coordinator.ts");
  const { createRuntime } = await import("../../server/runtime.ts");

  const legacyStorage = assembleStorage(root);
  await legacyStorage.secrets.write({ appId: managerAppId, appSecret: "manager-secret" });
  await legacyStorage.state.update(draft => {
    draft.f6AppId = managerAppId;
    draft.verifiedFeishuIdentity = { appId: managerAppId, openId: "manager-owner", verifiedAt };
  });
  await legacyStorage.close();
  await writeFile(join(root, "bot-dirs.v1.json"), JSON.stringify({
    version: 1,
    directories: [{ key: "w", name: "Work", path: root }], autoCreateRoot: root,
  }));

  const managerLark = new FakeLark();
  const roleLark = new FakeLark();
  roleLark.autoReady = false;
  const managerOpenIdSent: { messageId: string; receiveId: string; card: Record<string, unknown> }[] = [];
  const roleOpenIdSent: { receiveId: string; card: Record<string, unknown>; uuid: string }[] = [];
  const order: string[] = [];

  const wrapManager = (base: typeof managerLark.deps): typeof managerLark.deps => ({
    ...base,
    createClient(cred, signal, purpose) {
      const client = base.createClient(cred, signal, purpose);
      const create = client.im.v1.message.create;
      client.im.v1.message.create = async req => {
        if (req.params.receive_id_type !== "open_id") return create(req);
        const messageId = `mgr-${managerOpenIdSent.length + 1}`;
        managerOpenIdSent.push({ messageId, receiveId: req.data.receive_id, card: JSON.parse(req.data.content) });
        return { code: 0, data: { message_id: messageId, chat_id: "mgr-dm" } };
      };
      return client;
    },
  });
  const wrapRole = (base: typeof roleLark.deps): typeof roleLark.deps => ({
    ...base,
    createClient(cred, signal, purpose) {
      const client = base.createClient(cred, signal, purpose);
      const create = client.im.v1.message.create;
      client.im.v1.message.create = async req => {
        if (req.params.receive_id_type !== "open_id") return create(req);
        await delay(50);
        order.push("welcome");
        roleOpenIdSent.push({ receiveId: req.data.receive_id, card: JSON.parse(req.data.content), uuid: req.data.uuid });
        return { code: 0, data: { message_id: `role-w-${roleOpenIdSent.length}`, chat_id: "role-dm" } };
      };
      return client;
    },
  });

  const agentCreated = new Map<string, Record<string, unknown>>();
  const firstPending = Promise.withResolvers<never>();
  firstPending.promise.catch(() => {});
  let regAttempts = 0;
  let coordinator: ReturnType<typeof createBotCoordinator> | undefined;
  t.after(async () => {
    firstPending.reject(new Error("cleanup"));
    await coordinator?.dispose();
    loader.deregister();
    Reflect.deleteProperty(globalThis, Symbol.for("p019.catalog"));
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  coordinator = createBotCoordinator({
    root, home: root, clock: new FakeClock(), statusCards: false,
    feishu: wrapManager(managerLark.deps),
    feishuForApp: async appId => wrapRole((appId === roleAppId ? roleLark : managerLark).deps),
    claimApplication: async () => async () => {},
    connect: async () => new FakePaseo(new FakeClock()),
    managementAvailable: () => coordinator!.managementAvailable(),
    setupRegisterApp: async options => {
      regAttempts++;
      await options.onQRCodeReady({ url: `https://example.test/confirm-${regAttempts}`, expireIn: 120 });
      if (regAttempts === 1) {
        options.signal?.addEventListener("abort", () => firstPending.reject(new Error("aborted")), { once: true });
        return firstPending.promise;
      }
      return { client_id: roleAppId, client_secret: "role-secret", user_info: { open_id: "creator" } };
    },
    provisionAgentHost: async () => ({
      close: async () => {},
      host: {
        read: async id => {
          const found = agentCreated.get(id);
          return found ? { kind: "found", agent: found as never } : { kind: "absent" };
        },
        create: async req => {
          agentCreated.set(req.agentId, { ...req, id: req.agentId, archived: false });
        },
      },
    }),
    connectRole: async () => ({
      connected: () => true,
      close: async () => {},
      agent: {
        receiptsSupported: async () => true,
        snapshot: async () => ({ archived: false, busy: false }),
        tail: async () => ({ epoch: "e", seq: 0 }),
        send: async () => { order.push("agent_send"); return "accepted"; },
        permissions: async () => [],
        finalReply: async () => ({ kind: "reply", text: "ok" }),
      },
    }),
  }, createRuntime);

  const pollTicks = await startWithout5sPoll(coordinator);
  const readOps = async () => JSON.parse(await readFile(join(root, "bot-operations.v1.json"), "utf8")).operations as Record<string, { id: string; phase: string; appId?: string }>;
  const getFormId = (card: Record<string, unknown>) => {
    const elements = ((card as { body?: { elements?: Array<{ tag?: string; elements?: Array<{ tag?: string; columns?: Array<{ elements?: Array<{ behaviors?: Array<{ value?: { formId?: string } }> }> }> }> }> } }).body?.elements?.find(el => el.tag === "form")?.elements ?? []);
    const colSet = elements.find(el => el.tag === "column_set");
    const formId = colSet?.columns?.[0]?.elements?.[0]?.behaviors?.[0]?.value?.formId ?? "";
    assert.ok(formId.length > 0, "formId must exist in column_set");
    return formId;
  };
  const findPromptBtn = (card: Record<string, unknown>, choice: "resume" | "abandon") => {
    const raw = JSON.stringify(card);
    const matches = [...raw.matchAll(/"value":(\{"action":"new_bot_prompt"[^}]+\})/g)];
    for (const m of matches) {
      const val = JSON.parse(m[1]) as { action: string; promptId: string; choice: string };
      if (val.choice === choice) return val;
    }
    assert.fail(`missing prompt button for choice=${choice}`);
  };
  const submitStep = async (formId: string, revision: number, messageId: string, formValue: Record<string, string>) => {
    const action = wireCardAction({ action: "new_bot_submit", formId, revision, direction: "next" }, {
      openId: "manager-owner", chatId: "mgr-dm", messageId,
    });
    action.header.app_id = managerAppId;
    action.event.action.form_value = formValue;
    return managerLark.invoke(action) as Promise<{ toast?: { type: string; content: string }; card?: { data: Record<string, unknown> } }>;
  };
  const openNewBotMenu = async () => {
    const menu = wireEvent({ event_key: "new_bot", operator: { operator_id: { open_id: "manager-owner" } } }, "application.bot.menu_v6");
    await managerLark.invoke({ ...menu, header: { ...menu.header, app_id: managerAppId } });
  };

  // 1. Start first operation and leave it in awaiting_confirmation
  await openNewBotMenu();
  await waitUntil(() => managerOpenIdSent.length === 1, 1500, "first wizard form sent");
  const form1Id = getFormId(managerOpenIdSent[0].card);
  await submitStep(form1Id, 0, managerOpenIdSent[0].messageId, {
    role: "CancelledBot", directoryKey: "w", providerModel: JSON.stringify(["antigravity", "gemini-4-hydrogen"]),
  });
  await submitStep(form1Id, 1, managerOpenIdSent[0].messageId, { thinkingOptionId: "high", modeId: "full-access" });
  await waitUntil(() => managerLark.patched.some(p => p.messageId === managerOpenIdSent[0].messageId && /new_bot_cancel/.test(JSON.stringify(p.card))), 1500, "first confirmation card patched onto form message");
  await waitUntil(async () => Object.values(await readOps()).some(op => op.phase === "awaiting_confirmation"), 1500, "op1 awaiting_confirmation");
  const op1Id = Object.values(await readOps()).find(op => op.phase === "awaiting_confirmation")!.id;

  // 2. Cancel op1 in place on the single card, then open a fresh form via new_bot (P026-G4 removes the prompt card)
  const clickCancel1 = wireCardAction({ action: "new_bot_cancel", operationId: op1Id }, {
    openId: "manager-owner", chatId: "mgr-dm", messageId: managerOpenIdSent[0].messageId,
  });
  clickCancel1.header.app_id = managerAppId;
  const cancelRes1 = await managerLark.invoke(clickCancel1) as { toast?: { type: string }; card?: { data: Record<string, unknown> } };
  assert.equal(cancelRes1.toast?.type, "info");

  await waitUntil(async () => Object.values(await readOps()).some(op => op.phase === "cancelled"), 2000, "op1 reaches cancelled after cancel + onRegistrationSettled");
  assert.equal(roleOpenIdSent.length, 0, "cancelled op must never send a welcome card");
  assert.equal(agentCreated.size, 0, "cancelled op must never provision an agent");
  assert.equal(coordinator.status(roleAppId), undefined, "cancelled op must not start a role connection");

  await openNewBotMenu();
  await waitUntil(() => managerOpenIdSent.length === 2, 1500, "fresh wizard form sent after cancellation");
  const form2Msg = managerOpenIdSent[1];
  const form2Id = getFormId(form2Msg.card);

  // 3. Submit fresh form -> platform confirms immediately -> heldWelcomeApps active before role WS onReady
  await submitStep(form2Id, 0, form2Msg.messageId, {
    role: "ActiveBot", directoryKey: "w", providerModel: JSON.stringify(["antigravity", "gemini-4-hydrogen"]),
  });
  await submitStep(form2Id, 1, form2Msg.messageId, { thinkingOptionId: "high", modeId: "full-access" });

  await waitUntil(async () => {
    const ops = Object.values(await readOps());
    return ops.some(op => op.appId === roleAppId && op.phase === "connecting") &&
      coordinator!.status(roleAppId)?.connection === "connecting" &&
      roleLark.sockets.length > 0;
  }, 4500, "op2 reaches connecting while role WS is held before onReady");

  // 4. Trigger new_bot while connecting / waiting for welcome: sends fresh form, and submitting it is rejected as busy
  // without releasing welcomeHold or disrupting op2 completion.
  const sentBeforeBusy = managerOpenIdSent.length;
  await openNewBotMenu();
  await waitUntil(() => managerOpenIdSent.length > sentBeforeBusy, 1500, "fresh form sent while op2 connecting");
  const busyFormMsg = managerOpenIdSent.at(-1)!;
  const busyFormId = getFormId(busyFormMsg.card);
  await submitStep(busyFormId, 0, busyFormMsg.messageId, {
    role: "BusyBot", directoryKey: "w", providerModel: JSON.stringify(["antigravity", "gemini-4-hydrogen"]),
  });
  await submitStep(busyFormId, 1, busyFormMsg.messageId, { thinkingOptionId: "high", modeId: "full-access" });
  await waitUntil(() => managerLark.patched.some(p => p.messageId === busyFormMsg.messageId && /restart/.test(JSON.stringify(p.card))), 1500, "busy form patched with busy/restart card");
  assert.deepEqual(order, [], "busy submission must not dispatch anything before role onReady");

  // 5. Role WS becomes ready followed immediately by an early DM -> heldWelcomeApps keeps DM behind welcome, op2 completes
  roleLark.sockets.at(-1)!.onReady?.();
  const earlyDm = wireEvent({
    sender: { sender_type: "user", sender_id: { open_id: "creator" } },
    message: {
      message_id: "dm-during-hold", chat_id: "role-dm", chat_type: "p2p", message_type: "text",
      content: JSON.stringify({ text: "hi" }), mentions: [], create_time: String(Date.now()),
    },
  });
  earlyDm.header.app_id = roleAppId;
  await roleLark.emit(earlyDm);

  await waitUntil(async () => {
    const ops = Object.values(await readOps());
    return ops.some(op => op.appId === roleAppId && op.phase === "complete") &&
      order.includes("welcome") && order.includes("agent_send");
  }, 3000, "welcome and queued DM complete once role onReady arrives");

  assert.deepEqual(order, ["welcome", "agent_send"]);
  assert.equal(roleOpenIdSent.length, 1);
  assert.equal(pollTicks(), 0);
});

test("P020+P019 regression: transient refreshProvisioning failure after registration settles retries immediately without 5s poll", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  const root = await mkdtemp(join(tmpdir(), "p020-p019-retry-"));
  const fakeCatalog = [{
    provider: "antigravity", label: "Antigravity", enabled: true, status: "ready",
    modes: [{ id: "full-access", label: "Full access" }],
    models: [{ id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", isDefault: true, thinkingOptions: [{ id: "high", label: "High" }], defaultThinkingOptionId: "high" }],
  }];
  Reflect.set(globalThis, Symbol.for("p019.catalog"), async () => fakeCatalog);
  const loader = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "../paseo/daemon.ts" && context.parentURL?.includes("/server/bots/manager-menu.ts")) {
        return {
          url: "data:text/javascript,export const readWizardCatalog=(...args)=>globalThis[Symbol.for('p019.catalog')](...args)",
          shortCircuit: true,
        };
      }
      return next(specifier, context);
    },
  });
  const { createBotCoordinator } = await import("../../server/bots/coordinator.ts");
  const { createRuntime } = await import("../../server/runtime.ts");

  const legacyStorage = assembleStorage(root);
  await legacyStorage.secrets.write({ appId: managerAppId, appSecret: "manager-secret" });
  await legacyStorage.state.update(draft => {
    draft.f6AppId = managerAppId;
    draft.verifiedFeishuIdentity = { appId: managerAppId, openId: "manager-owner", verifiedAt };
  });
  await legacyStorage.close();
  await writeFile(join(root, "bot-dirs.v1.json"), JSON.stringify({
    version: 1,
    directories: [{ key: "w", name: "Work", path: root }], autoCreateRoot: root,
  }));

  const managerLark = new FakeLark();
  const roleLark = new FakeLark();
  const managerOpenIdSent: { messageId: string; receiveId: string; card: Record<string, unknown> }[] = [];
  const roleOpenIdSent: { receiveId: string; card: Record<string, unknown>; uuid: string }[] = [];
  const wrapOpenId = (
    base: typeof managerLark.deps,
    bucket: Array<{ receiveId: string; card: Record<string, unknown>; messageId?: string; uuid?: string }>,
    tag: string,
  ): typeof managerLark.deps => ({
    ...base,
    createClient(cred, signal, purpose) {
      const client = base.createClient(cred, signal, purpose);
      const create = client.im.v1.message.create;
      client.im.v1.message.create = async req => {
        if (req.params.receive_id_type !== "open_id") return create(req);
        const messageId = `${tag}-${bucket.length + 1}`;
        bucket.push({ messageId, receiveId: req.data.receive_id, card: JSON.parse(req.data.content), uuid: req.data.uuid });
        return { code: 0, data: { message_id: messageId, chat_id: `${tag}-dm` } };
      };
      return client;
    },
  });

  const agentCreated = new Map<string, Record<string, unknown>>();
  let hostCalls = 0;
  let coordinator: ReturnType<typeof createBotCoordinator> | undefined;
  t.after(async () => {
    await coordinator?.dispose();
    loader.deregister();
    Reflect.deleteProperty(globalThis, Symbol.for("p019.catalog"));
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  coordinator = createBotCoordinator({
    root, home: root, clock: new FakeClock(), statusCards: false,
    feishu: wrapOpenId(managerLark.deps, managerOpenIdSent, "mgr"),
    feishuForApp: async appId => wrapOpenId((appId === roleAppId ? roleLark : managerLark).deps, roleOpenIdSent, "role"),
    claimApplication: async () => async () => {},
    connect: async () => new FakePaseo(new FakeClock()),
    managementAvailable: () => coordinator!.managementAvailable(),
    setupRegisterApp: async options => {
      await options.onQRCodeReady({ url: "https://example.test/confirm-retry", expireIn: 120 });
      return { client_id: roleAppId, client_secret: "role-secret", user_info: { open_id: "creator" } };
    },
    provisionAgentHost: async () => {
      if (++hostCalls === 1) throw new Error("transient host glitch");
      return {
        close: async () => {},
        host: {
          read: async id => {
            const found = agentCreated.get(id);
            return found ? { kind: "found", agent: found as never } : { kind: "absent" };
          },
          create: async req => {
            agentCreated.set(req.agentId, { ...req, id: req.agentId, archived: false });
          },
        },
      };
    },
    connectRole: async () => ({
      connected: () => true,
      close: async () => {},
      agent: {
        receiptsSupported: async () => true,
        snapshot: async () => ({ archived: false, busy: false }),
        tail: async () => ({ epoch: "e", seq: 0 }),
        send: async () => "accepted",
        permissions: async () => [],
        finalReply: async () => ({ kind: "reply", text: "ok" }),
      },
    }),
  }, createRuntime);

  const pollTicks = await startWithout5sPoll(coordinator);
  const menu = wireEvent({ event_key: "new_bot", operator: { operator_id: { open_id: "manager-owner" } } }, "application.bot.menu_v6");
  await managerLark.invoke({ ...menu, header: { ...menu.header, app_id: managerAppId } });
  await waitUntil(() => managerOpenIdSent.length === 1, 1500, "wizard form sent");

  const formCard = managerOpenIdSent[0].card as {
    body: { elements: Array<{ tag?: string; elements?: Array<{ tag?: string; columns?: Array<{ elements?: Array<{ behaviors?: Array<{ value?: { formId?: string } }> }> }> }> }> };
  };
  const submitColumnSet = formCard.body.elements.find(el => el.tag === "form")?.elements?.find(el => el.tag === "column_set");
  const formId = submitColumnSet?.columns?.[0]?.elements?.[0]?.behaviors?.[0]?.value?.formId ?? "";
  assert.ok(formId.length > 0);
  const submit = async (revision: number, formValue: Record<string, string>) => {
    const action = wireCardAction({ action: "new_bot_submit", formId, revision, direction: "next" }, {
      openId: "manager-owner", chatId: "mgr-dm", messageId: managerOpenIdSent[0].messageId,
    });
    action.header.app_id = managerAppId;
    action.event.action.form_value = formValue;
    return managerLark.invoke(action);
  };

  await submit(0, { role: "RetryBot", directoryKey: "w", providerModel: JSON.stringify(["antigravity", "gemini-4-hydrogen"]) });
  await submit(1, { thinkingOptionId: "high", modeId: "full-access" });

  await waitUntil(async () => {
    const ops = JSON.parse(await readFile(join(root, "bot-operations.v1.json"), "utf8")).operations as Record<string, { phase: string }>;
    return Object.values(ops)[0]?.phase === "complete" && roleOpenIdSent.length === 1 &&
      managerLark.patched.some(p => /is ready.*succeed_filled/.test(JSON.stringify(p.card)));
  }, 4500, "bounded refreshProvisioning retry must recover without 5s poll");

  assert.equal(hostCalls, 2);
  assert.equal(pollTicks(), 0);
  assert.ok(warn.mock.calls.some(call => JSON.stringify(call.arguments).includes("bot.verifyProvision")));
});
