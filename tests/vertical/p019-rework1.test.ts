import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import axios from "axios";
import { createFeishuDeps, type FeishuDeps } from "../../server/channel/feishu/feishu-channel.ts";
import { loadLark, type LarkModule } from "../../server/channel/feishu/runtime-loader.ts";
import { createMediaCapabilities } from "../../server/media/capabilities.ts";
import { createBotCoordinator } from "../../server/bots/coordinator.ts";
import { createRuntime } from "../../server/runtime.ts";
import { BotCatalogStore } from "../../server/store/bot-catalog.ts";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { writeAppSecret } from "../../server/store/secret-store.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { en } from "../../shared/i18n/en.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLark, wireEvent } from "../fakes/fake-lark.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { FakeMediaLarkHttp, MediaPaseo, appId as legacyAppId, declaration, imageKey, installDeclaration } from "../g/media/media-support.ts";

const managerAppId = "cli_0000000000000920";
const roleAppId = "cli_0000000000000921";
const verifiedAt = "2026-11-27T15:00:00.000Z";
const lark = await loadLark();

async function waitUntil(condition: () => boolean | Promise<boolean>, timeoutMs: number, label: string) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (await condition()) return;
    await delay(15);
  }
  assert.fail(label);
}

async function seedConnectingRole(root: string) {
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
}

test("REPRO-2 manager disconnect while role WS is connecting releases welcomeHeld so DM dispatches", async t => {
  const root = await mkdtemp(join(tmpdir(), "p019-rw1-r2-"));
  await seedConnectingRole(root);
  const clock = new FakeClock();
  const managerLark = new FakeLark();
  const roleLark = new FakeLark();
  roleLark.autoReady = false;
  const sends: string[] = [];

  const coordinator = createBotCoordinator({
    root, home: root, clock, statusCards: false,
    feishu: managerLark.deps,
    feishuForApp: async () => roleLark.deps,
    claimApplication: async () => async () => {},
    connect: async () => new FakePaseo(clock),
    connectRole: async () => ({
      connected: () => true, close: async () => {},
      agent: {
        receiptsSupported: async () => true,
        snapshot: async () => ({ archived: false, busy: false }),
        tail: async () => ({ epoch: "e", seq: 0 }),
        send: async (_agentId, text) => { sends.push(text); return "accepted"; },
        permissions: async () => [],
        finalReply: async () => ({ kind: "reply", text: "ok" }),
      },
    }),
  }, createRuntime);
  t.after(async () => { await coordinator.dispose(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

  await coordinator.start();
  assert.equal(coordinator.status(roleAppId)?.connection, "connecting");

  // Manager goes offline before role WS becomes ready, then role becomes ready and receives DM.
  managerLark.sockets.at(-1)!.onReconnecting?.();
  roleLark.sockets.at(-1)!.onReady?.();

  const dm = wireEvent({
    sender: { sender_type: "user", sender_id: { open_id: "creator" } },
    message: {
      message_id: "dm-repro2", chat_id: "dm-creator", chat_type: "p2p", message_type: "text",
      content: JSON.stringify({ text: "hello after manager offline" }), mentions: [], create_time: String(Date.now()),
    },
  });
  await roleLark.emit({ ...dm, header: { ...dm.header, app_id: roleAppId, event_id: "ev-r2" } });
  await waitUntil(() => sends.length === 1, 2000, "REPRO-2 DM must not remain stuck when manager disconnects");
});

test("REPRO-2b manager verifiedAt change releases welcomeHeld so DM dispatches", async t => {
  const root = await mkdtemp(join(tmpdir(), "p019-rw1-r2b-"));
  await seedConnectingRole(root);
  const clock = new FakeClock();
  const managerLark = new FakeLark();
  const roleLark = new FakeLark();
  roleLark.autoReady = false;
  const sends: string[] = [];
  let managerState: StateStore | undefined;

  const coordinator = createBotCoordinator({
    root, home: root, clock, statusCards: false,
    feishu: managerLark.deps,
    feishuForApp: async () => roleLark.deps,
    claimApplication: async () => async () => {},
    connect: async () => new FakePaseo(clock),
    connectRole: async () => ({
      connected: () => true, close: async () => {},
      agent: {
        receiptsSupported: async () => true,
        snapshot: async () => ({ archived: false, busy: false }),
        tail: async () => ({ epoch: "e", seq: 0 }),
        send: async (_agentId, text) => { sends.push(text); return "accepted"; },
        permissions: async () => [],
        finalReply: async () => ({ kind: "reply", text: "ok" }),
      },
    }),
  }, deps => createRuntime({
    ...deps,
    prepareStorage: async () => {
      const storage = await deps.prepareStorage!();
      managerState = storage.state;
      return storage;
    },
  }));
  t.after(async () => { await coordinator.dispose(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

  await coordinator.start();
  assert.equal(coordinator.status(roleAppId)?.connection, "connecting");

  // Mutate live manager verifiedAt (simulating manager re-verification / binding change) while role is held.
  await managerState!.update(row => {
    row.verifiedFeishuIdentity!.verifiedAt = "2026-11-27T16:00:00.000Z";
  });
  roleLark.sockets.at(-1)!.onReady?.();

  const dm = wireEvent({
    sender: { sender_type: "user", sender_id: { open_id: "creator" } },
    message: {
      message_id: "dm-repro2b", chat_id: "dm-creator", chat_type: "p2p", message_type: "text",
      content: JSON.stringify({ text: "hello after verifiedAt change" }), mentions: [], create_time: String(Date.now()),
    },
  });
  await roleLark.emit({ ...dm, header: { ...dm.header, app_id: roleAppId, event_id: "ev-r2b" } });
  await waitUntil(() => sends.length === 1, 2000, "REPRO-2b DM must not remain stuck when manager verifiedAt changes");
});

test("REPRO-3 management disable and re-enable clears welcomeHeld even if manager later goes offline", async t => {
  const root = await mkdtemp(join(tmpdir(), "p019-rw1-r3-"));
  await seedConnectingRole(root);
  const clock = new FakeClock();
  const managerLark = new FakeLark();
  const roleLark = new FakeLark();
  roleLark.autoReady = false;
  const sends: string[] = [];

  const coordinator = createBotCoordinator({
    root, home: root, clock, statusCards: false,
    feishu: managerLark.deps,
    feishuForApp: async () => roleLark.deps,
    claimApplication: async () => async () => {},
    connect: async () => new FakePaseo(clock),
    connectRole: async () => ({
      connected: () => true, close: async () => {},
      agent: {
        receiptsSupported: async () => true,
        snapshot: async () => ({ archived: false, busy: false }),
        tail: async () => ({ epoch: "e", seq: 0 }),
        send: async (_agentId, text) => { sends.push(text); return "accepted"; },
        permissions: async () => [],
        finalReply: async () => ({ kind: "reply", text: "ok" }),
        stopSnapshot: async () => ({ busy: false }),
        turnOf: async () => undefined,
        cancelAgent: async () => true,
      },
    }),
  }, createRuntime);
  t.after(async () => { await coordinator.dispose(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

  await coordinator.start();
  assert.equal(coordinator.status(roleAppId)?.connection, "connecting");

  const mgmt = await coordinator.management();
  const listed = await mgmt.list({
    managerAppId, ownerOpenId: "manager-owner", chatId: "mgr-dm", messageId: "list-r3", privateChat: true, verifiedAt,
  });
  const prep = await mgmt.prepare({
    managerAppId, ownerOpenId: "manager-owner", chatId: "mgr-dm", messageId: "prep-r3", privateChat: true, verifiedAt,
  }, "disable", roleAppId, listed.rows[0].generation);
  await mgmt.bindConfirmation({
    managerAppId, ownerOpenId: "manager-owner", chatId: "mgr-dm", messageId: "prep-r3", privateChat: true, verifiedAt,
  }, prep.token, "conf-r3");
  await mgmt.confirm({
    managerAppId, ownerOpenId: "manager-owner", chatId: "mgr-dm", messageId: "conf-r3", privateChat: true, verifiedAt,
  }, prep.token);

  // Re-enable via ManagementService after manager goes offline during welcome resend or ready check.
  const listed2 = await mgmt.list({
    managerAppId, ownerOpenId: "manager-owner", chatId: "mgr-dm", messageId: "list-r3-2", privateChat: true, verifiedAt,
  });
  roleLark.autoReady = true;
  await mgmt.enable({
    managerAppId, ownerOpenId: "manager-owner", chatId: "mgr-dm", messageId: "en-r3", privateChat: true, verifiedAt,
  }, roleAppId, listed2.rows[0].generation);
  managerLark.sockets.at(-1)!.onReconnecting?.();

  const dm = wireEvent({
    sender: { sender_type: "user", sender_id: { open_id: "creator" } },
    message: {
      message_id: "dm-repro3", chat_id: "dm-creator", chat_type: "p2p", message_type: "text",
      content: JSON.stringify({ text: "hello after disable/enable" }), mentions: [], create_time: String(Date.now()),
    },
  });
  await roleLark.emit({ ...dm, header: { ...dm.header, app_id: roleAppId, event_id: "ev-r3" } });
  await waitUntil(() => sends.length === 1, 2000, "REPRO-3 DM must not inherit stale welcomeHeld after management disable/enable");
});

test("HOLD-TIMEOUT hung welcome auto-releases welcomeHeld after hold timeout so user DM dispatches", async t => {
  const root = await mkdtemp(join(tmpdir(), "p019-rw1-timeout-"));
  await seedConnectingRole(root);
  const clock = new FakeClock();
  const managerLark = new FakeLark();
  const roleLark = new FakeLark();
  roleLark.autoReady = false;
  const hangWelcome = Promise.withResolvers<void>();
  const welcomeStarted = Promise.withResolvers<void>();
  const sends: string[] = [];

  const roleDeps: FeishuDeps = {
    ...roleLark.deps,
    createClient(cred, signal, purpose) {
      const client = roleLark.deps.createClient(cred, signal, purpose);
      const orig = client.im.v1.message.create;
      client.im.v1.message.create = async req => {
        if (req.params.receive_id_type !== "open_id") return orig(req);
        welcomeStarted.resolve();
        await hangWelcome.promise;
        return { code: 0, data: { message_id: "w-late", chat_id: "dm-creator" } };
      };
      return client;
    },
  };

  const coordinator = createBotCoordinator({
    root, home: root, clock, statusCards: false,
    feishu: managerLark.deps,
    feishuForApp: async () => roleDeps,
    claimApplication: async () => async () => {},
    connect: async () => new FakePaseo(clock),
    connectRole: async () => ({
      connected: () => true, close: async () => {},
      agent: {
        receiptsSupported: async () => true,
        snapshot: async () => ({ archived: false, busy: false }),
        tail: async () => ({ epoch: "e", seq: 0 }),
        send: async (_agentId, text) => { sends.push(text); return "accepted"; },
        permissions: async () => [],
        finalReply: async () => ({ kind: "reply", text: "ok" }),
      },
    }),
  }, createRuntime);
  t.after(async () => {
    hangWelcome.resolve();
    await coordinator.dispose();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  await coordinator.start();
  roleLark.sockets.at(-1)!.onReady?.();
  await welcomeStarted.promise;

  const dm = wireEvent({
    sender: { sender_type: "user", sender_id: { open_id: "creator" } },
    message: {
      message_id: "dm-timeout", chat_id: "dm-creator", chat_type: "p2p", message_type: "text",
      content: JSON.stringify({ text: "hello while welcome hung" }), mentions: [], create_time: String(Date.now()),
    },
  });
  await roleLark.emit({ ...dm, header: { ...dm.header, app_id: roleAppId, event_id: "ev-timeout" } });
  await delay(40);
  assert.equal(sends.length, 0, "DM is initially held while welcome is in flight");

  // Advance clock past hold timeout (15s) -> held DM must release and dispatch automatically.
  clock.advance(16_000);
  await waitUntil(() => sends.length === 1, 2000, "HOLD-TIMEOUT must release held DM after timeout");
});

test("REPRO-1a and REPRO-1b denied legacy and explicitly denied role images throttle mediaDisabled notices", async t => {
  const warn = t.mock.method(console, "warn", () => {});

  // 1a: Legacy bound group
  {
    const home = await mkdtemp(join(tmpdir(), "p019-rw1-1a-"));
    const root = join(home, "plugin-data", "feishu-bots");
    const clock = new FakeClock();
    const larkHttp = new FakeMediaLarkHttp();
    const feishu = await larkHttp.installMedia(t);
    const paseo = new MediaPaseo(clock, home);
    await writeAppSecret(root, { appId: legacyAppId, appSecret: "fixture" });
    await installDeclaration(root, declaration("agent-old", "oc_bound_grp", "2026-11-25T12:08:41.873Z"));
    const store = new StateStore({ root });
    await store.load();
    await store.update(draft => {
      draft.bindings = [
        { chatId: "oc_bound_grp", agentId: "agent-grp", ownerOpenId: "ou_owner", boundAt: verifiedAt },
        { chatId: "oc_bound_dm", agentId: "agent-dm", ownerOpenId: "ou_owner", boundAt: verifiedAt },
      ];
    });
    await store.close();
    const runtime = createRuntime({
      root, home, feishu, clock, statusCards: false,
      mediaCapabilities: createMediaCapabilities(root),
      connect: async () => paseo,
    });
    try {
      await runtime.start();
      await waitUntil(() => runtime.status().state === "running", 3000, "legacy running");
      for (let i = 1; i <= 10; i++) {
        await larkHttp.invoke(wireEvent({
          sender: { sender_id: { open_id: "ou_owner" }, sender_type: "user" },
          message: {
            message_id: `om_leg_${i}`, chat_id: "oc_bound_grp", chat_type: "group", message_type: "image",
            create_time: String(Date.parse(clock.now())), content: JSON.stringify({ image_key: imageKey }),
          },
        }));
      }
      await waitUntil(() => larkHttp.sent.filter(s => s.chatId === "oc_bound_grp").length >= 1, 1500, "first legacy notice");
      await delay(50);
      assert.equal(larkHttp.sent.filter(s => s.chatId === "oc_bound_grp").length, 1, "REPRO-1a: burst must throttle to 1 notice");

      // Another chat has its own independent cooldown.
      await larkHttp.invoke(wireEvent({
        sender: { sender_id: { open_id: "ou_owner" }, sender_type: "user" },
        message: {
          message_id: "om_leg_dm", chat_id: "oc_bound_dm", chat_type: "p2p", message_type: "image",
          create_time: String(Date.parse(clock.now())), content: JSON.stringify({ image_key: imageKey }),
        },
      }));
      await waitUntil(() => larkHttp.sent.filter(s => s.chatId === "oc_bound_dm").length === 1, 1500, "other chat notice");

      // After cooldown expires (60s), next denied image emits notice #2.
      clock.advance(61_000);
      await larkHttp.invoke(wireEvent({
        sender: { sender_id: { open_id: "ou_owner" }, sender_type: "user" },
        message: {
          message_id: "om_leg_11", chat_id: "oc_bound_grp", chat_type: "group", message_type: "image",
          create_time: String(Date.parse(clock.now())), content: JSON.stringify({ image_key: imageKey }),
        },
      }));
      await waitUntil(() => larkHttp.sent.filter(s => s.chatId === "oc_bound_grp").length === 2, 1500, "after cooldown notice");
      assert.ok(warn.mock.calls.some(c => c.arguments[1] === "G_NOT_AUTHORIZED"));
    } finally {
      await runtime.stop();
      await rm(home, { recursive: true, force: true });
    }
  }

  // 1b: Role bound group with an explicit capability declaration that omits receive_media.
  {
    const root = await mkdtemp(join(tmpdir(), "p019-rw1-1b-"));
    const clock = new FakeClock();
    const roleStorage = assembleStorage(root, roleAppId);
    await roleStorage.secrets.write({ appId: roleAppId, appSecret: "role-secret" });
    await roleStorage.state.update(draft => {
      draft.f6AppId = roleAppId;
      draft.verifiedFeishuIdentity = { appId: roleAppId, openId: "owner0", verifiedAt };
      draft.bindings.push({ chatId: "oc_role_grp", agentId: "role-agent", ownerOpenId: "owner0", boundAt: verifiedAt });
    });
    await installDeclaration(roleStorage.sidecarRoot, {
      ...declaration("role-agent", "oc_role_grp", verifiedAt), appId: roleAppId, capabilities: [],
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
    const coordinator = createBotCoordinator({
      root, home: root, clock, statusCards: false,
      claimApplication: async () => async () => {},
      feishuForApp: async () => roleLark.deps,
      connectRole: async () => ({
        connected: () => true, close: async () => {},
        agent: {
          receiptsSupported: async () => true, snapshot: async () => ({ archived: false, busy: false }),
          tail: async () => ({ epoch: "e", seq: 0 }), send: async () => "accepted", permissions: async () => [],
          finalReply: async () => ({ kind: "reply", text: "ok" }),
        },
      }),
    }, createRuntime);
    try {
      await coordinator.start();
      await waitUntil(() => coordinator.status(roleAppId)?.connection === "ready", 3000, "role ready");
      for (let i = 1; i <= 10; i++) {
        const raw = wireEvent({
          sender: { sender_type: "user", sender_id: { open_id: "owner0" } },
          message: {
            message_id: `om_role_${i}`, chat_id: "oc_role_grp", chat_type: "group", message_type: "image",
            content: JSON.stringify({ image_key: imageKey }), create_time: String(Date.parse(clock.now())),
          },
        });
        await roleLark.emit({ ...raw, header: { ...raw.header, app_id: roleAppId, event_id: `ev_r_${i}` } });
      }
      await waitUntil(() => roleLark.sent.filter(s => s.chatId === "oc_role_grp").length >= 1, 1500, "first role notice");
      await delay(50);
      assert.equal(roleLark.sent.filter(s => s.chatId === "oc_role_grp").length, 1, "REPRO-1b: role burst must throttle to 1 notice");
      assert.ok(JSON.stringify(roleLark.sent.find(s => s.chatId === "oc_role_grp")?.card).includes(en.mediaDisabled));

      clock.advance(61_000);
      const raw11 = wireEvent({
        sender: { sender_type: "user", sender_id: { open_id: "owner0" } },
        message: {
          message_id: "om_role_11", chat_id: "oc_role_grp", chat_type: "group", message_type: "file",
          content: JSON.stringify({ file_key: "file_role_11", file_name: "notes.txt" }), create_time: String(Date.parse(clock.now())),
        },
      });
      await roleLark.emit({ ...raw11, header: { ...raw11.header, app_id: roleAppId, event_id: "ev_r_11" } });
      await waitUntil(() => roleLark.sent.filter(s => s.chatId === "oc_role_grp").length === 2, 1500, "role after cooldown notice");
      assert.ok(JSON.stringify(roleLark.sent.filter(s => s.chatId === "oc_role_grp")[1].card).includes(en.mediaDisabled));
    } finally {
      await coordinator.dispose();
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }
});

test("M7/M5 killers and Minor #4/#5: bare group media stays silent, catalog disabled revokes while running, and welcomeChatId persists across restart without prior DM", async t => {
  t.mock.method(console, "warn", () => {});
  const root = await mkdtemp(join(tmpdir(), "p019-rw1-minors-"));
  await writeFile(join(root, "after-restart.txt"), "sent before any DM");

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
    // M7: group binding WITHOUT pre-populating roleSessions!
    draft.bindings.push({ chatId: "oc_fresh_f6_grp", agentId: "role-agent", ownerOpenId: "creator", boundAt: verifiedAt });
  });
  await roleStorage.close();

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

  const makeRoleDeps = (base: FakeLark, outbound: { receiveId: string; msgType: string }[]): FeishuDeps => ({
    ...base.deps,
    supportsStopGuard: true,
    createClient(cred, signal, purpose) {
      const inner = base.deps.createClient(cred, signal, purpose);
      const http = axios.create({
        adapter: async config => {
          const parsedData = JSON.parse(config.data);
          const receiveIdType = (config.params?.receive_id_type as string | undefined) ?? "chat_id";
          const dmChatId = receiveIdType === "open_id" ? "dm-from-welcome" : parsedData.receive_id;
          outbound.push({ receiveId: dmChatId, msgType: parsedData.msg_type });
          if (parsedData.msg_type === "interactive") base.sent.push({ chatId: dmChatId, card: JSON.parse(parsedData.content), uuid: parsedData.uuid });
          return { status: 200, statusText: "OK", headers: {}, config, data: { code: 0, data: { message_id: `m-${outbound.length}`, chat_id: dmChatId } } };
        },
      });
      http.interceptors.response.use(r => r.data);
      class Client {
        request = inner.request; cardkit = inner.cardkit;
        im = { v1: { ...inner.im.v1,
          message: {
            create: ({ params, data }: { params: { receive_id_type: string }; data: Record<string, unknown> }) =>
              http.request({ method: "POST", url: "/open-apis/im/v1/messages", params, data }),
            patch: inner.im.v1.message.patch,
          },
          messageResource: { get: async () => { throw new Error("unexpected download"); } },
          file: { create: async () => ({ file_key: "fk-restart-1" }) },
        } };
        constructor() { return this; }
      }
      const sdk = { ...lark, Client, defaultHttpInstance: http } as unknown as LarkModule;
      return createFeishuDeps(sdk).createClient(cred, signal, purpose);
    },
  });

  // First boot completes provisioning and sends welcome card (no user DM sent at all).
  const manager1 = new FakeLark();
  const role1 = new FakeLark();
  const out1: { receiveId: string; msgType: string }[] = [];
  let c1 = createBotCoordinator({
    root, home: root, clock: new FakeClock(), statusCards: false,
    feishu: manager1.deps, feishuForApp: async () => makeRoleDeps(role1, out1),
    claimApplication: async () => async () => {}, connect: async () => new FakePaseo(new FakeClock()),
    connectRole: async () => ({
      connected: () => true, close: async () => {},
      agent: {
        receiptsSupported: async () => true, snapshot: async () => ({ archived: false, busy: false }),
        agentInfo: async () => ({ archived: false, cwd: root }), tail: async () => ({ epoch: "e", seq: 0 }),
        send: async () => "accepted", permissions: async () => [], finalReply: async () => ({ kind: "reply", text: "ok" }),
      },
    }),
  }, createRuntime);
  await c1.start();
  await waitUntil(() => manager1.patched.some(p => /is ready.*succeed_filled/.test(JSON.stringify(p.card))), 2000, "first boot completed");
  await c1.dispose();

  // Restart with ZERO DM jobs on disk -> M7 check & restart send_file without waiting for user DM!
  const manager2 = new FakeLark();
  const role2 = new FakeLark();
  const out2: { receiveId: string; msgType: string }[] = [];
  const sends: string[] = [];
  const c2 = createBotCoordinator({
    root, home: root, clock: new FakeClock(), statusCards: false,
    feishu: manager2.deps, feishuForApp: async () => makeRoleDeps(role2, out2),
    claimApplication: async () => async () => {}, connect: async () => new FakePaseo(new FakeClock()),
    connectRole: async () => ({
      connected: () => true, close: async () => {},
      agent: {
        receiptsSupported: async () => true, snapshot: async () => ({ archived: false, busy: false }),
        agentInfo: async () => ({ archived: false, cwd: root }), tail: async () => ({ epoch: "e", seq: 0 }),
        send: async (_id, text) => { sends.push(text); return "accepted"; }, permissions: async () => [],
        finalReply: async () => ({ kind: "reply", text: "ok" }),
      },
    }),
  }, createRuntime);
  t.after(async () => { await c2.dispose(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  await c2.start();
  await waitUntil(() => c2.status(roleAppId)?.connection === "ready", 2000, "second boot ready");

  // 1. A bare image in the bound group stays silent even before any roleSessions entry exists.
  const grpImg = wireEvent({
    sender: { sender_type: "user", sender_id: { open_id: "creator" } },
    message: {
      message_id: "m7-img", chat_id: "oc_fresh_f6_grp", chat_type: "group", message_type: "image",
      content: JSON.stringify({ image_key: imageKey }), mentions: [], create_time: String(Date.now()),
    },
  });
  await role2.emit({ ...grpImg, header: { ...grpImg.header, app_id: roleAppId, event_id: "ev-m7" } });
  assert.ok(role2.sent.every(s => s.chatId !== "oc_fresh_f6_grp"), "bare owner group image must not send a notice");
  assert.equal(sends.length, 0);

  // 2. Minor #4: tightening operation checks (cwd mismatch / confirmationClosedReason) revokes DM authorization.
  // First verify owner DM works normally before tightening checks break it.
  const dmOk = wireEvent({
    sender: { sender_type: "user", sender_id: { open_id: "creator" } },
    message: {
      message_id: "dm-before-minor4", chat_id: "dm-from-welcome", chat_type: "p2p", message_type: "text",
      content: JSON.stringify({ text: "check dm" }), mentions: [], create_time: String(Date.now()),
    },
  });
  await role2.emit({ ...dmOk, header: { ...dmOk.header, app_id: roleAppId, event_id: "ev-dm-m4" } });
  await waitUntil(() => sends.length === 1 && c2.mediaToolsFor("role-agent").length === 1, 2000, "DM tool granted before close/disable");

  // 3. M5 killer: while mgmt.enable connects role (status becomes ready BEFORE catalog.enabled flips to true),
  // mediaToolsFor must remain empty until catalog.enabled === true!
  await c2.setEnabled(roleAppId, false);
  const mgmt = await c2.management();
  const listed = await mgmt.list({
    managerAppId, ownerOpenId: "manager-owner", chatId: "mgr-dm", messageId: "list-m5", privateChat: true, verifiedAt,
  });
  let toolsRightAtReady = -1;
  const origCreateWs = role2.deps.createWSClient;
  role2.deps.createWSClient = (opts => {
    const wrapped = origCreateWs({
      ...opts,
      onReady() {
        opts.onReady?.();
        if (toolsRightAtReady < 0) toolsRightAtReady = c2.mediaToolsFor("role-agent").length;
      },
    });
    return wrapped;
  });
  await mgmt.enable({
    managerAppId, ownerOpenId: "manager-owner", chatId: "mgr-dm", messageId: "en-m5", privateChat: true, verifiedAt,
  }, roleAppId, listed.rows[0].generation);
  assert.equal(toolsRightAtReady, 0, "M5: while catalog.enabled is still false at ready boundary, send_file tool must not be exposed");
  assert.equal(c2.mediaToolsFor("role-agent").length, 1, "once enable completes, send_file tool is active");

  // 4. Minor #4: tightened operation check (mismatched cwd or confirmationClosedReason) revokes DM authorization.
  await c2.dispose();
  const opStore = new BotOperationsStore({ root });
  await opStore.load();
  await opStore.update(draft => { draft.operations.op1.cwd = join(root, "other-cwd"); });
  await opStore.close();
  const c3 = createBotCoordinator({
    root, home: root, clock: new FakeClock(), statusCards: false,
    feishu: new FakeLark().deps, feishuForApp: async () => makeRoleDeps(new FakeLark(), []),
    claimApplication: async () => async () => {}, connect: async () => new FakePaseo(new FakeClock()),
    connectRole: async () => ({
      connected: () => true, close: async () => {},
      agent: {
        receiptsSupported: async () => true, snapshot: async () => ({ archived: false, busy: false }),
        agentInfo: async () => ({ archived: false, cwd: root }), tail: async () => ({ epoch: "e", seq: 0 }),
        send: async () => "accepted", permissions: async () => [], finalReply: async () => ({ kind: "reply", text: "ok" }),
      },
    }),
  }, createRuntime);
  t.after(async () => { await c3.dispose(); });
  await c3.start();
  await waitUntil(() => c3.status(roleAppId)?.connection === "ready", 2000, "c3 ready");
  assert.equal(c3.mediaToolsFor("role-agent").length, 0, "Minor #4: mismatched operation cwd revokes DM authorization");
});

test("Minor #5 restart right after welcome without any prior user DM immediately enables send_file", async t => {
  const root = await mkdtemp(join(tmpdir(), "p019-rw1-m5restart-"));
  await seedConnectingRole(root);
  await writeFile(join(root, "welcome-dm.txt"), "hello without DM");

  const makeDeps = (base: FakeLark, outbound: { receiveId: string; msgType: string }[]): FeishuDeps => ({
    ...base.deps,
    supportsStopGuard: true,
    createClient(cred, signal, purpose) {
      const inner = base.deps.createClient(cred, signal, purpose);
      const http = axios.create({
        adapter: async config => {
          const parsedData = JSON.parse(config.data);
          const receiveIdType = (config.params?.receive_id_type as string | undefined) ?? "chat_id";
          const targetChat = receiveIdType === "open_id" ? "dm-from-welcome" : parsedData.receive_id;
          outbound.push({ receiveId: targetChat, msgType: parsedData.msg_type });
          return { status: 200, statusText: "OK", headers: {}, config, data: { code: 0, data: { message_id: `m-${outbound.length}`, chat_id: targetChat } } };
        },
      });
      http.interceptors.response.use(r => r.data);
      class Client {
        request = inner.request; cardkit = inner.cardkit;
        im = { v1: { ...inner.im.v1,
          message: {
            create: ({ params, data }: { params: { receive_id_type: string }; data: Record<string, unknown> }) =>
              http.request({ method: "POST", url: "/open-apis/im/v1/messages", params, data }),
            patch: inner.im.v1.message.patch,
          },
          file: { create: async () => ({ file_key: "fk-1" }) },
        } };
        constructor() { return this; }
      }
      const sdk = { ...lark, Client, defaultHttpInstance: http } as unknown as LarkModule;
      return createFeishuDeps(sdk).createClient(cred, signal, purpose);
    },
  });

  const m1 = new FakeLark(), r1 = new FakeLark(), out1: { receiveId: string; msgType: string }[] = [];
  const c1 = createBotCoordinator({
    root, home: root, clock: new FakeClock(), statusCards: false,
    feishu: m1.deps, feishuForApp: async () => makeDeps(r1, out1),
    claimApplication: async () => async () => {}, connect: async () => new FakePaseo(new FakeClock()),
    connectRole: async () => ({
      connected: () => true, close: async () => {},
      agent: {
        receiptsSupported: async () => true, snapshot: async () => ({ archived: false, busy: false }),
        agentInfo: async () => ({ archived: false, cwd: root }), tail: async () => ({ epoch: "e", seq: 0 }),
        send: async () => "accepted", permissions: async () => [], finalReply: async () => ({ kind: "reply", text: "ok" }),
      },
    }),
  }, createRuntime);
  await c1.start();
  await waitUntil(() => m1.patched.some(p => /is ready.*succeed_filled/.test(JSON.stringify(p.card))), 2000, "welcome complete before restart");
  await c1.dispose();

  const m2 = new FakeLark(), r2 = new FakeLark(), out2: { receiveId: string; msgType: string }[] = [];
  const c2 = createBotCoordinator({
    root, home: root, clock: new FakeClock(), statusCards: false,
    feishu: m2.deps, feishuForApp: async () => makeDeps(r2, out2),
    claimApplication: async () => async () => {}, connect: async () => new FakePaseo(new FakeClock()),
    connectRole: async () => ({
      connected: () => true, close: async () => {},
      agent: {
        receiptsSupported: async () => true, snapshot: async () => ({ archived: false, busy: false }),
        agentInfo: async () => ({ archived: false, cwd: root }), tail: async () => ({ epoch: "e", seq: 0 }),
        send: async () => "accepted", permissions: async () => [], finalReply: async () => ({ kind: "reply", text: "ok" }),
      },
    }),
  }, createRuntime);
  t.after(async () => { await c2.dispose(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  await c2.start();
  await waitUntil(() => c2.status(roleAppId)?.connection === "ready", 2000, "second boot ready");

  assert.equal(c2.mediaToolsFor("role-agent").length, 1, "send_file must be immediately available after restart with 0 prior DMs");
  const tool = c2.mediaToolsFor("role-agent")[0];
  const res = await tool.execute(
    tool.input.parse({ requestId: "62345678-9abc-4def-8abc-123456789abc", relativePath: "welcome-dm.txt" }),
    { agent: { id: "role-agent" }, signal: new AbortController().signal },
  );
  assert.equal((res.structuredContent as { status: string }).status, "confirmed");
  assert.ok(out2.some(m => m.msgType === "file" && m.receiveId === "dm-from-welcome"));
});
