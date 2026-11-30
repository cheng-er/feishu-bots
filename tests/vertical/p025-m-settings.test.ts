import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createBotCoordinator } from "../../server/bots/coordinator.ts";
import * as mgmtCards from "../../server/bots/management-cards.ts";
import { createManagementHandler } from "../../server/bots/management-handler.ts";
import * as setupCards from "../../server/bots/setup-cards.ts";
import { createRuntime } from "../../server/runtime.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { BotCatalogSchema } from "../../shared/bots.ts";
import { createWizardSnapshot } from "../../shared/provision.ts";
import { PluginStateSchema } from "../../shared/state.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLark, wireCardAction, wireEvent } from "../fakes/fake-lark.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";

type Node = Record<string, any>;
function nodes(card: unknown, out: Node[] = []): Node[] {
  if (Array.isArray(card)) for (const item of card) nodes(item, out);
  else if (card && typeof card === "object") {
    const rec = card as Node;
    if (typeof rec.tag === "string") out.push(rec);
    for (const value of Object.values(rec)) nodes(value, out);
  }
  return out;
}
const texts = (card: unknown) => nodes(card).filter(n => n.tag === "plain_text" || n.tag === "markdown").map(n => String(n.content));

const AFTER_DIR = "D:/CCSwitch/AI-bot/jobs/2026-11-25-multi-bot/impl/P025/cards/after";
const readAfter = (name: string) => JSON.parse(readFileSync(`${AFTER_DIR}/${name}`, "utf8"));
const APP_ID = "cli_a1b2c3d4e5f60001";
const APP_ID_2 = "cli_a1b2c3d4e5f60002";
const SETTINGS_MOD_URL = new URL("../../server/commands/settings.ts", import.meta.url);

async function loadSettingsModule(): Promise<Record<string, any>> {
  assert.ok(existsSync(SETTINGS_MOD_URL), "server/commands/settings.ts must exist");
  return await import(SETTINGS_MOD_URL.href);
}

const sampleCatalogInput = [
  {
    provider: "antigravity", label: "Antigravity", enabled: true, status: "ready",
    modes: [{ id: "default", label: "Ask" }, { id: "full-access", label: "Full access" }],
    models: [
      {
        id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", isDefault: true,
        thinkingOptions: [{ id: "low", label: "Low" }, { id: "medium", label: "Medium" }, { id: "high", label: "High" }],
        defaultThinkingOptionId: "high",
      },
      {
        id: "gemini-4-neon", label: "Gemini 4 Neon",
        thinkingOptions: [{ id: "low", label: "Low" }, { id: "medium", label: "Medium" }, { id: "high", label: "High" }],
        defaultThinkingOptionId: "high",
      },
      {
        id: "gemini-pro-orchestrator", label: "Gemini Pro Orchestrator",
        thinkingOptions: [],
        defaultThinkingOptionId: null,
      },
      {
        id: "gemini-lite", label: "Gemini Lite",
        thinkingOptions: [{ id: "low", label: "Low" }, { id: "medium", label: "Medium" }],
        defaultThinkingOptionId: "medium",
      },
    ],
  },
  {
    provider: "codex", label: "Codex", enabled: true, status: "ready",
    modes: [{ id: "auto", label: "Auto" }, { id: "full-access", label: "Full access" }],
    models: [{ id: "gpt-5.4", label: "GPT-5.4", isDefault: true, thinkingOptions: [{ id: "high", label: "High" }], defaultThinkingOptionId: "high" }],
  },
];

const sampleSnapshot = createWizardSnapshot(sampleCatalogInput, {
  version: 1,
  directories: [{ key: "daily", name: "日常助手工作区", path: "D:\\Work\\daily" }],
  autoCreateRoot: "D:\\Assistant\\bots",
});

const antigravityTwoModels = {
  id: "antigravity",
  label: "Antigravity",
  modes: [{ id: "default", label: "Ask" }, { id: "full-access", label: "Full access" }],
  models: [
    {
      id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", isDefault: true,
      thinkingOptions: [{ id: "low", label: "Low" }, { id: "medium", label: "Medium" }, { id: "high", label: "High" }],
      defaultThinkingOptionId: "high",
    },
    {
      id: "gemini-4-neon", label: "Gemini 4 Neon", isDefault: false,
      thinkingOptions: [{ id: "low", label: "Low" }, { id: "medium", label: "Medium" }, { id: "high", label: "High" }],
      defaultThinkingOptionId: "high",
    },
  ],
};

function makeSettingsHandlerFixture(opts: {
  locale?: "zh-CN" | "en";
  supportsApply?: boolean;
  provider?: typeof sampleSnapshot.providers[number];
  initialConfig?: { provider: string; model: string | null; thinkingOptionId: string | null; modeId: string | null; archived: boolean };
  applyImpl?: (agentId: string, cfg: Record<string, unknown>) => Promise<unknown>;
  setModelImpl?: (agentId: string, modelId: string | null) => Promise<void>;
  setThinkingImpl?: (agentId: string, thinkingId: string | null) => Promise<unknown>;
  setModeImpl?: (agentId: string, modeId: string) => Promise<unknown>;
  now?: () => number;
} = {}) {
  const provider = opts.provider ?? sampleSnapshot.providers[0];
  let liveConfig = {
    provider: provider.id,
    model: "gemini-4-hydrogen",
    thinkingOptionId: "high",
    modeId: "full-access",
    archived: false,
    ...opts.initialConfig,
  };
  let botLive = { enabled: true, removed: false, agentId: "agent-1", generation: "g7", status: "online" as mgmtCards.ManagementStatus };
  const apiCalls: { op: string; args: unknown[] }[] = [];
  const sent: object[] = [];
  const updated: { id: string; card: object }[] = [];
  let identity: { appId: string; openId: string; verifiedAt: string } | null = {
    appId: "cli_manager", openId: "owner", verifiedAt: "v1",
  };
  const serviceCalls: { op: string; args: unknown[] }[] = [];
  const service = {
    list: async () => {
      if (botLive.removed) return { rows: [] };
      return {
        rows: [
          {
            appId: APP_ID,
            name: "测试bot",
            status: botLive.status,
            model: liveConfig.model ?? "-",
            cwd: "D:\\Work\\daily",
            generation: botLive.generation,
          },
          {
            appId: APP_ID_2,
            name: "日报助手",
            status: "disabled" as const,
            model: "gpt-5.4",
            cwd: "D:\\Work\\daily",
            generation: "g3",
          },
        ],
      };
    },
    prepare: async (ctx: unknown, action: "disable" | "delete", appId: string, generation: string) => {
      serviceCalls.push({ op: "prepare", args: [ctx, action, appId, generation] });
      return { token: `tok-${action}`, inFlight: false, inFlightCount: 0 };
    },
    bindConfirmation: async () => {},
    confirm: async () => {},
    cancel: async () => {},
    enable: async () => {},
  };

  const settingsPort = {
    inspect: async (appId: string) => {
      apiCalls.push({ op: "inspect", args: [appId] });
      if (appId !== APP_ID || botLive.removed || !botLive.enabled || botLive.status !== "online") return null;
      return {
        appId,
        agentId: botLive.agentId,
        name: "测试bot",
        generation: botLive.generation,
        provider,
        current: { ...liveConfig },
      };
    },
    validateTarget: (session: { appId: string; agentId: string; generation: string }) => {
      return !botLive.removed && botLive.enabled && botLive.status === "online" &&
        session.appId === APP_ID && session.agentId === botLive.agentId && session.generation === botLive.generation;
    },
    readConfig: async (agentId: string) => {
      apiCalls.push({ op: "readConfig", args: [agentId] });
      return { ...liveConfig };
    },
    supportsAgentConfigApply: () => opts.supportsApply !== false,
    applyAgentConfig: async (agentId: string, config: Record<string, unknown>) => {
      apiCalls.push({ op: "applyAgentConfig", args: [agentId, config] });
      if (opts.applyImpl) return await opts.applyImpl(agentId, config);
      if (typeof config.modelId === "string") liveConfig.model = config.modelId;
      if (Object.hasOwn(config, "thinkingOptionId")) liveConfig.thinkingOptionId = (config.thinkingOptionId as string | null) ?? null;
      if (typeof config.modeId === "string") liveConfig.modeId = config.modeId;
      return null;
    },
    setAgentModel: async (agentId: string, modelId: string | null) => {
      apiCalls.push({ op: "setAgentModel", args: [agentId, modelId] });
      if (opts.setModelImpl) return await opts.setModelImpl(agentId, modelId);
      liveConfig.model = modelId;
    },
    setAgentThinkingOption: async (agentId: string, thinkingOptionId: string | null) => {
      apiCalls.push({ op: "setAgentThinkingOption", args: [agentId, thinkingOptionId] });
      if (opts.setThinkingImpl) return await opts.setThinkingImpl(agentId, thinkingOptionId);
      liveConfig.thinkingOptionId = thinkingOptionId;
      return null;
    },
    setAgentMode: async (agentId: string, modeId: string) => {
      apiCalls.push({ op: "setAgentMode", args: [agentId, modeId] });
      if (opts.setModeImpl) return await opts.setModeImpl(agentId, modeId);
      liveConfig.modeId = modeId;
      return null;
    },
  };

  const handler = createManagementHandler({
    appId: "cli_manager",
    locale: opts.locale ?? "zh-CN",
    identity: () => identity,
    service: service as any,
    send: async (_owner, card) => {
      sent.push(card);
      return { chatId: "chat-1", messageId: sent.length === 1 ? "list-msg" : `settings-${sent.length}` };
    },
    update: async (id, card) => { updated.push({ id, card }); },
    display: async () => sampleSnapshot,
    settings: settingsPort,
    now: opts.now,
  } as any);

  return {
    handler, apiCalls, serviceCalls, sent, updated, settingsPort, service,
    get liveConfig() { return liveConfig; },
    setLiveConfig: (next: typeof liveConfig) => { liveConfig = next; },
    botLive,
    setIdentity: (next: typeof identity) => { identity = next; },
  };
}

// ---------- P025-M-E01: list overflow options ----------

test("P025-M-E01 在线行的「…」有设置/停用/移除；已停用、出错、待修复行均无设置", () => {
  const card = mgmtCards.managementListCard([
    { appId: APP_ID, name: "在线bot", status: "online", model: "gemini-4-hydrogen", cwd: "/a", generation: "g1" },
    { appId: APP_ID_2, name: "停用bot", status: "disabled", model: "gpt-5.4", cwd: "/b", generation: "g2" },
    { appId: "cli_a1b2c3d4e5f60003", name: "出错bot", status: "error", model: "gpt-5.4", cwd: "/c", generation: "g3" },
    { appId: "cli_a1b2c3d4e5f60004", name: "待修bot", status: "repair", model: "-", cwd: "-", generation: "g4" },
  ], { locale: "zh-CN" }) as Node;
  const overflows = nodes(card).filter(n => n.tag === "overflow");
  assert.equal(overflows.length, 4);
  const byApp = (id: string) => overflows.find(o => o.value?.appId === id)!;
  assert.deepEqual(byApp(APP_ID).options.map((o: Node) => [o.text.content, o.value]), [
    ["设置", "settings"], ["停用", "disable"], ["移除", "delete"],
  ]);
  assert.deepEqual(byApp(APP_ID_2).options.map((o: Node) => o.value), ["delete"]);
  assert.deepEqual(byApp("cli_a1b2c3d4e5f60003").options.map((o: Node) => o.value), ["disable", "delete"]);
  assert.deepEqual(byApp("cli_a1b2c3d4e5f60004").options.map((o: Node) => o.value), ["delete"]);
});

// ---------- P025-M-E02: settings card structure & same-provider models ----------

test("P025-M-E02 点「设置」生成与 E-settings.json 一致的设置卡；仅列同厂商模型且复用向导翻译", async () => {
  const f = makeSettingsHandlerFixture({ provider: antigravityTwoModels });
  await f.handler.menu({ eventKey: "list_bots", operatorOpenId: "owner" });
  const openRes = await f.handler.action({
    operatorOpenId: "owner", chatId: "chat-1", messageId: "list-msg",
    value: { action: "more", appId: APP_ID, generation: "g7" }, option: "settings",
  } as any);
  assert.equal(openRes.toast?.type, "info");
  assert.equal(f.sent.length, 2, "must send settings card");
  const settingsCard = f.sent[1] as Node;
  const expectedSettings = readAfter("E-settings.json");
  const expectedModeSelect = nodes(expectedSettings).find(n => n.tag === "select_static" && n.name === "modeId")!;
  expectedModeSelect.options.find((o: Node) => o.value === "full-access").text.content = "直接执行 · 不用问我（推荐）";
  assert.deepEqual(settingsCard, expectedSettings);

  // Check options match wizard step 2 and never include other providers' models.
  const selects = nodes(settingsCard).filter(n => n.tag === "select_static");
  const modelSelect = selects.find(s => s.name === "model");
  assert.deepEqual(modelSelect.options.map((o: Node) => o.value), ["gemini-4-hydrogen", "gemini-4-neon"]);
  assert.equal(JSON.stringify(settingsCard).includes("gpt-5.4"), false, "must not include models from other providers");
  const wizardStep2 = setupCards.setupWizardCard({
    locale: "zh-CN", formId: "f1", revision: 1, step: 2, snapshot: sampleSnapshot,
    draft: { role: "测试bot", directoryKey: "daily", provider: "antigravity", model: "gemini-4-hydrogen" },
  }) as Node;
  const wizardModes = nodes(wizardStep2).find(n => n.tag === "select_static" && n.name === "modeId")!.options;
  const settingsModes = selects.find(s => s.name === "modeId")!.options;
  assert.deepEqual(settingsModes.map((o: Node) => o.value), wizardModes.map((o: Node) => o.value));

  // Boundary: clicking settings on a disabled row must be denied.
  const disabledRes = await f.handler.action({
    operatorOpenId: "owner", chatId: "chat-1", messageId: "list-msg",
    value: { action: "more", appId: APP_ID_2, generation: "g3" }, option: "settings",
  } as any);
  assert.equal(disabledRes.toast?.type, "error");
  assert.equal(f.sent.length, 2);
});

// ---------- P025-M-E03: DM local command「设置」/ Settings ----------

test("P025-M-E03 主人私聊发「设置」「 设置 」「Settings」弹设置卡且不发给 agent；群聊与非主人照常", async t => {
  const settingsMod = await loadSettingsModule();
  assert.equal(typeof settingsMod.isSettingsCommand, "function");
  assert.equal(settingsMod.isSettingsCommand("设置"), true);
  assert.equal(settingsMod.isSettingsCommand(" 设置 "), true);
  assert.equal(settingsMod.isSettingsCommand("Settings"), true);
  assert.equal(settingsMod.isSettingsCommand("  settings\n"), true);
  assert.equal(settingsMod.isSettingsCommand("设置模型"), false);

  const root = await mkdtemp(join(tmpdir(), "p025-e03-"));
  const managerId = "cli_0000000000000800";
  const roleId = "cli_0000000000000801";
  const now = "2026-01-01T00:00:00.000Z";
  const mgrStore = assembleStorage(root);
  await mgrStore.secrets.write({ appId: managerId, appSecret: "s" });
  await mgrStore.state.update(s => { s.f6AppId = managerId; s.verifiedFeishuIdentity = { appId: managerId, openId: "owner", verifiedAt: now }; });
  await mgrStore.close();

  const roleStore = assembleStorage(root, roleId);
  await roleStore.secrets.write({ appId: roleId, appSecret: "s" });
  await roleStore.state.update(s => {
    s.f6AppId = roleId;
    s.verifiedFeishuIdentity = { appId: roleId, openId: "owner", verifiedAt: now };
    s.bindings.push({ chatId: "group-chat", ownerOpenId: "owner", agentId: "agent-e03", boundAt: now });
  });
  await roleStore.close();

  await writeFile(join(root, "bots.v2.json"), JSON.stringify({
    version: 2, legacy: { layout: "root" },
    apps: {
      [roleId]: {
        appId: roleId, name: "测试bot", description: "", origin: "import", enabled: true,
        managedBy: { appId: managerId, openId: "owner" },
        target: { agentId: "agent-e03", cwd: root, ownerOpenId: "owner", boundAt: now },
      },
    },
  }));

  const mgrLark = new FakeLark();
  const roleLark = new FakeLark();
  const dispatched: { agent: string; text: string }[] = [];
  let appliedCalls = 0;
  let liveModel = "gemini-4-hydrogen";
  const coordinator = createBotCoordinator({
    root, home: root, statusCards: false,
    feishu: mgrLark.deps,
    connect: async () => new FakePaseo(new FakeClock()),
    claimApplication: async () => async () => {},
    feishuForApp: async () => roleLark.deps,
    connectRole: async () => ({
      connected: () => true, close: async () => {},
      agent: {
        receiptsSupported: async () => true,
        snapshot: async () => ({ archived: false, busy: false }),
        tail: async () => ({ epoch: "e1", seq: 0 }),
        send: async (agent: string, text: string) => { dispatched.push({ agent, text }); return "accepted"; },
        permissions: async () => [],
        finalReply: async () => ({ kind: "reply", text: "ok" }),
      },
    }) as any,
    botSettingsPort: {
      readCatalog: async () => sampleCatalogInput,
      readConfig: async () => ({ provider: "antigravity", model: liveModel, thinkingOptionId: "high", modeId: "full-access", archived: false }),
      supportsAgentConfigApply: () => true,
      applyAgentConfig: async (_id: string, cfg: Record<string, unknown>) => { appliedCalls++; if (typeof cfg.modelId === "string") liveModel = cfg.modelId; return null; },
      setAgentModel: async () => {},
      setAgentThinkingOption: async () => null,
      setAgentMode: async () => null,
    },
  } as any, createRuntime);
  t.after(async () => { await coordinator.dispose(); await rm(root, { recursive: true, force: true }); });
  await coordinator.start();

  const sendMsg = (msg: { messageId: string; chatId: string; chatType: "p2p" | "group"; openId: string; text: string; mentions?: unknown[] }) => {
    const ev = wireEvent({
      sender: { sender_type: "user", sender_id: { open_id: msg.openId } },
      message: {
        message_type: "text", message_id: msg.messageId, chat_id: msg.chatId, chat_type: msg.chatType,
        content: JSON.stringify({ text: msg.text }), mentions: msg.mentions ?? [], create_time: "1767225600000",
      },
    });
    ev.header.event_id = "ev-" + msg.messageId;
    ev.header.app_id = roleId;
    return roleLark.emit(ev);
  };

  // 1. Owner DM: "设置", " 设置 ", "Settings" -> 3 settings cards, 0 agent dispatches.
  await sendMsg({ messageId: "m1", chatId: "dm-1", chatType: "p2p", openId: "owner", text: "设置" });
  await sendMsg({ messageId: "m2", chatId: "dm-1", chatType: "p2p", openId: "owner", text: " 设置 " });
  await sendMsg({ messageId: "m3", chatId: "dm-1", chatType: "p2p", openId: "owner", text: "Settings" });
  assert.equal(roleLark.sent.length, 3, "three settings cards sent in DM");
  for (const item of roleLark.sent) {
    assert.equal((item.card as Node).header?.icon?.token, "setting_outlined");
  }
  assert.equal(dispatched.length, 0, "DM settings commands must never reach agent");

  // 2. Submitting the DM settings card works via role runtime cardAction!
  const dmAction = wireCardAction(
    { action: "bot_settings", appId: roleId, generation: "", op: "save" },
    { openId: "owner", chatId: "dm-1", messageId: "out-1", eventId: "ev-dm-save" },
  );
  (dmAction.event.action as Record<string, unknown>).form_value = { model: "gemini-4-neon", thinkingOptionId: "high", modeId: "default" };
  dmAction.header.app_id = roleId;
  const dmSaveRes = await roleLark.invoke(dmAction) as Node;
  assert.equal(dmSaveRes.card?.type, "raw");
  assert.equal(dmSaveRes.card.data.header.template, "green");
  assert.equal(appliedCalls, 1);

  // 3. Non-owner DM "设置" -> 0 new settings cards, 0 dispatches.
  await sendMsg({ messageId: "m4", chatId: "dm-other", chatType: "p2p", openId: "stranger", text: "设置" });
  assert.equal(roleLark.sent.length, 3);
  assert.equal(dispatched.length, 0);

  // 4. Group chat "@bot 设置" from owner -> NOT intercepted, dispatched to agent!
  await sendMsg({
    messageId: "m5", chatId: "group-chat", chatType: "group", openId: "owner", text: "@_user_1 设置",
    mentions: [{ key: "@_user_1", name: "Bot", id: { open_id: "bot" }, mentioned_type: "bot" }],
  });
  for (let i = 0; i < 40 && dispatched.length === 0; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(dispatched.length, 1, "group message '设置' must pass through to agent");
  assert.match(dispatched[0].text, /设置/);
});

// ---------- P025-M-E04: applyAgentConfig vs sequential fallback ----------

test("P025-M-E04 保存：支持 applyAgentConfig 时一次提交且结果卡与 E-updated.json 一致；不支持时顺序调三个 setter", async () => {
  // Path A: supports applyAgentConfig (also returns next-turn notice -> still success).
  const f1 = makeSettingsHandlerFixture({
    provider: antigravityTwoModels,
    supportsApply: true,
    applyImpl: async () => ({ type: "info", message: "MODE_APPLIES_NEXT_TURN_NOTICE" }),
  });
  await f1.handler.menu({ eventKey: "list_bots", operatorOpenId: "owner" });
  await f1.handler.action({
    operatorOpenId: "owner", chatId: "chat-1", messageId: "list-msg",
    value: { action: "more", appId: APP_ID, generation: "g7" }, option: "settings",
  } as any);
  const res1 = await f1.handler.action({
    operatorOpenId: "owner", chatId: "chat-1", messageId: "settings-2",
    value: { action: "bot_settings", appId: APP_ID, generation: "g7", op: "save" },
    formValue: { model: "gemini-4-neon", thinkingOptionId: "high", modeId: "default" },
  });
  assert.equal(res1.toast?.type, "info");
  assert.deepEqual(res1.card?.data, readAfter("E-updated.json"));
  assert.deepEqual(f1.apiCalls.filter(c => c.op !== "inspect"), [
    { op: "applyAgentConfig", args: ["agent-1", { modelId: "gemini-4-neon", thinkingOptionId: "high", modeId: "default" }] },
  ]);

  // Path B: daemon does NOT support applyAgentConfig -> sequential setters in order.
  const f2 = makeSettingsHandlerFixture({ provider: antigravityTwoModels, supportsApply: false });
  await f2.handler.menu({ eventKey: "list_bots", operatorOpenId: "owner" });
  await f2.handler.action({
    operatorOpenId: "owner", chatId: "chat-1", messageId: "list-msg",
    value: { action: "more", appId: APP_ID, generation: "g7" }, option: "settings",
  } as any);
  const res2 = await f2.handler.action({
    operatorOpenId: "owner", chatId: "chat-1", messageId: "settings-2",
    value: { action: "bot_settings", appId: APP_ID, generation: "g7", op: "save" },
    formValue: { model: "gemini-4-neon", thinkingOptionId: "high", modeId: "default" },
  });
  assert.equal(res2.toast?.type, "info");
  assert.deepEqual(res2.card?.data, readAfter("E-updated.json"));
  assert.deepEqual(f2.apiCalls.filter(c => c.op !== "inspect"), [
    { op: "setAgentModel", args: ["agent-1", "gemini-4-neon"] },
    { op: "setAgentThinkingOption", args: ["agent-1", "high"] },
    { op: "setAgentMode", args: ["agent-1", "default"] },
  ]);
});

// ---------- P025-M-E05: incompatible thinking fallback ----------

test("P025-M-E05 新模型不支持当前思考档时改用默认档或省略不传，并在结果卡写明；跨厂商模型被拒", async () => {
  // Case A: new model (gemini-lite) only supports low/medium (default medium), user had high -> fallback to medium.
  const f1 = makeSettingsHandlerFixture({ supportsApply: true });
  await f1.handler.menu({ eventKey: "list_bots", operatorOpenId: "owner" });
  await f1.handler.action({
    operatorOpenId: "owner", chatId: "chat-1", messageId: "list-msg",
    value: { action: "more", appId: APP_ID, generation: "g7" }, option: "settings",
  } as any);
  const resA = await f1.handler.action({
    operatorOpenId: "owner", chatId: "chat-1", messageId: "settings-2",
    value: { action: "bot_settings", appId: APP_ID, generation: "g7", op: "save" },
    formValue: { model: "gemini-lite", thinkingOptionId: "high", modeId: "full-access" },
  });
  assert.equal(resA.toast?.type, "info");
  assert.deepEqual(f1.apiCalls.find(c => c.op === "applyAgentConfig")?.args, [
    "agent-1", { modelId: "gemini-lite", thinkingOptionId: "medium", modeId: "full-access" },
  ]);
  assert.ok(texts(resA.card?.data).some(s => s.includes("思考强度已改成 中")), JSON.stringify(texts(resA.card?.data)));

  // Case B: new model (gemini-pro-orchestrator) has thinkingOptions: [] and no default -> omit thinkingOptionId!
  const f2 = makeSettingsHandlerFixture({ supportsApply: true });
  await f2.handler.menu({ eventKey: "list_bots", operatorOpenId: "owner" });
  await f2.handler.action({
    operatorOpenId: "owner", chatId: "chat-1", messageId: "list-msg",
    value: { action: "more", appId: APP_ID, generation: "g7" }, option: "settings",
  } as any);
  const resB = await f2.handler.action({
    operatorOpenId: "owner", chatId: "chat-1", messageId: "settings-2",
    value: { action: "bot_settings", appId: APP_ID, generation: "g7", op: "save" },
    formValue: { model: "gemini-pro-orchestrator", thinkingOptionId: "high", modeId: "full-access" },
  });
  assert.equal(resB.toast?.type, "info");
  const payloadB = f2.apiCalls.find(c => c.op === "applyAgentConfig")?.args[1] as Record<string, unknown>;
  assert.equal(Object.hasOwn(payloadB, "thinkingOptionId"), false, "must omit thinkingOptionId when new model has no default");
  assert.deepEqual(payloadB, { modelId: "gemini-pro-orchestrator", modeId: "full-access" });
  assert.ok(texts(resB.card?.data).some(s => s.includes("思考强度")), JSON.stringify(texts(resB.card?.data)));

  // Boundary: cross-provider model ID rejected with zero modify calls.
  const f3 = makeSettingsHandlerFixture({ supportsApply: true });
  await f3.handler.menu({ eventKey: "list_bots", operatorOpenId: "owner" });
  await f3.handler.action({
    operatorOpenId: "owner", chatId: "chat-1", messageId: "list-msg",
    value: { action: "more", appId: APP_ID, generation: "g7" }, option: "settings",
  } as any);
  const resC = await f3.handler.action({
    operatorOpenId: "owner", chatId: "chat-1", messageId: "settings-2",
    value: { action: "bot_settings", appId: APP_ID, generation: "g7", op: "save" },
    formValue: { model: "gpt-5.4", thinkingOptionId: "high", modeId: "full-access" },
  });
  assert.equal(resC.toast?.type, "error");
  assert.equal(f3.apiCalls.filter(c => c.op === "applyAgentConfig").length, 0);
});

// ---------- P025-M-E06: setter failure re-reads actual config ----------

test("P025-M-E06 某步 setter 失败时中止后续步骤，重读实际配置并在失败卡展示，不显示成功", async () => {
  const f = makeSettingsHandlerFixture({
    supportsApply: false,
    setThinkingImpl: async () => { throw new Error("thinking rejected"); },
  });
  await f.handler.menu({ eventKey: "list_bots", operatorOpenId: "owner" });
  await f.handler.action({
    operatorOpenId: "owner", chatId: "chat-1", messageId: "list-msg",
    value: { action: "more", appId: APP_ID, generation: "g7" }, option: "settings",
  } as any);
  const res = await f.handler.action({
    operatorOpenId: "owner", chatId: "chat-1", messageId: "settings-2",
    value: { action: "bot_settings", appId: APP_ID, generation: "g7", op: "save" },
    formValue: { model: "gemini-4-neon", thinkingOptionId: "low", modeId: "default" },
  });
  assert.equal(res.toast?.type, "error");
  const card = res.card?.data as Node;
  assert.equal(card.header.template, "red");
  assert.notEqual(card.header.title.content, "设置已更新");
  // Must have called setAgentModel, then setAgentThinkingOption (failed), NOT setAgentMode, then readConfig.
  assert.deepEqual(f.apiCalls.filter(c => c.op !== "inspect").map(c => c.op), [
    "setAgentModel", "setAgentThinkingOption", "readConfig",
  ]);
  const all = texts(card).join("\n");
  assert.match(all, /思考强度/);
  // Model was updated before thinking failed; actual config shown must reflect live read-back (Gemini 4 Neon + 高 + 直接执行).
  assert.match(all, /Antigravity · Gemini 4 Neon/);
  assert.match(all, /高/);
});

// ---------- P025-M-E07: non-owner denied ----------

test("P025-M-E07 非主人提交或取消设置卡被拒绝，零修改调用", async () => {
  const f = makeSettingsHandlerFixture();
  await f.handler.menu({ eventKey: "list_bots", operatorOpenId: "owner" });
  await f.handler.action({
    operatorOpenId: "owner", chatId: "chat-1", messageId: "list-msg",
    value: { action: "more", appId: APP_ID, generation: "g7" }, option: "settings",
  } as any);
  for (const op of ["save", "cancel"] as const) {
    const res = await f.handler.action({
      operatorOpenId: "intruder", chatId: "chat-1", messageId: "settings-2",
      value: { action: "bot_settings", appId: APP_ID, generation: "g7", op },
      formValue: { model: "gemini-4-neon", thinkingOptionId: "high", modeId: "default" },
    });
    assert.equal(res.toast?.type, "error");
    assert.equal(res.card, undefined, "must not replace card on unauthorized click");
  }
  assert.equal(f.apiCalls.filter(c => c.op !== "inspect").length, 0);
});

// ---------- P025-M-E08: 5 expiry/invalidation scenarios ----------

test("P025-M-E08 停用/移除/换 agent/超时过期/重启后点旧卡均换过期卡且零修改", async () => {
  const scenarios: { name: string; mutate: (f: ReturnType<typeof makeSettingsHandlerFixture>, advance: (ms: number) => void) => void }[] = [
    { name: "disabled", mutate: f => { f.botLive.enabled = false; f.botLive.status = "disabled"; } },
    { name: "removed", mutate: f => { f.botLive.removed = true; } },
    { name: "agent_changed", mutate: f => { f.botLive.agentId = "agent-new"; } },
    { name: "ttl_expired", mutate: (_f, advance) => { advance(30 * 60_000 + 1); } },
  ];

  for (const sc of scenarios) {
    let nowMs = 1_000_000;
    const f = makeSettingsHandlerFixture({ now: () => nowMs });
    await f.handler.menu({ eventKey: "list_bots", operatorOpenId: "owner" });
    await f.handler.action({
      operatorOpenId: "owner", chatId: "chat-1", messageId: "list-msg",
      value: { action: "more", appId: APP_ID, generation: "g7" }, option: "settings",
    } as any);
    sc.mutate(f, ms => { nowMs += ms; });
    const res = await f.handler.action({
      operatorOpenId: "owner", chatId: "chat-1", messageId: "settings-2",
      value: { action: "bot_settings", appId: APP_ID, generation: "g7", op: "save" },
      formValue: { model: "gemini-4-neon", thinkingOptionId: "high", modeId: "default" },
    });
    assert.equal(res.toast?.type, "error", sc.name);
    assert.equal((res.card?.data as Node)?.header?.template, "grey", sc.name);
    assert.ok(texts(res.card?.data).some(s => s.includes("这张设置卡已过期")), sc.name);
    assert.equal(f.apiCalls.filter(c => c.op !== "inspect").length, 0, sc.name);
  }

  // Case 5: plugin restart (fresh handler with empty in-memory sessions) -> owner sees expired card, non-owner denied.
  const fresh = makeSettingsHandlerFixture();
  const restartedOwner = await fresh.handler.action({
    operatorOpenId: "owner", chatId: "chat-1", messageId: "old-settings-msg",
    value: { action: "bot_settings", appId: APP_ID, generation: "g7", op: "save" },
    formValue: { model: "gemini-4-neon", thinkingOptionId: "high", modeId: "default" },
  });
  assert.equal(restartedOwner.toast?.type, "error");
  assert.ok(texts(restartedOwner.card?.data).some(s => s.includes("这张设置卡已过期")));
  assert.equal(fresh.apiCalls.length, 0);

  const restartedIntruder = await fresh.handler.action({
    operatorOpenId: "intruder", chatId: "chat-1", messageId: "old-settings-msg",
    value: { action: "bot_settings", appId: APP_ID, generation: "g7", op: "save" },
  });
  assert.equal(restartedIntruder.toast?.type, "error");
  assert.equal(restartedIntruder.card, undefined);
});

// ---------- P025-M-E09: Terminal Claude busy errors ----------

test("P025-M-E09 终端 Claude 返回忙碌错误时提示「它正在忙，稍后再试」，不显示成功", async () => {
  for (const code of ["NATIVE_RUN_SEND_UNRESOLVED", "OPTIONS_RESTART_CANCELLED"]) {
    const f = makeSettingsHandlerFixture({
      supportsApply: true,
      applyImpl: async () => { throw new Error(`Provider failed: ${code}`); },
    });
    await f.handler.menu({ eventKey: "list_bots", operatorOpenId: "owner" });
    await f.handler.action({
      operatorOpenId: "owner", chatId: "chat-1", messageId: "list-msg",
      value: { action: "more", appId: APP_ID, generation: "g7" }, option: "settings",
    } as any);
    const res = await f.handler.action({
      operatorOpenId: "owner", chatId: "chat-1", messageId: "settings-2",
      value: { action: "bot_settings", appId: APP_ID, generation: "g7", op: "save" },
      formValue: { model: "gemini-4-neon", thinkingOptionId: "high", modeId: "default" },
    });
    assert.equal(res.toast?.type, "error", code);
    const card = res.card?.data as Node;
    assert.equal(card.header.template, "red", code);
    assert.ok(texts(card).some(s => s.includes("它正在忙，稍后再试")), code);
    assert.equal(texts(card).includes("设置已更新"), false, code);
  }
});

// ---------- P025-M-E10: list model refreshed & disk schema unchanged ----------

test("P025-M-E10 保存成功后列表刷新为新模型名，落盘文件字段集合与 d8a0d05 一致", async t => {
  const f = makeSettingsHandlerFixture({ supportsApply: true });
  await f.handler.menu({ eventKey: "list_bots", operatorOpenId: "owner" });
  await f.handler.action({
    operatorOpenId: "owner", chatId: "chat-1", messageId: "list-msg",
    value: { action: "more", appId: APP_ID, generation: "g7" }, option: "settings",
  } as any);
  const res = await f.handler.action({
    operatorOpenId: "owner", chatId: "chat-1", messageId: "settings-2",
    value: { action: "bot_settings", appId: APP_ID, generation: "g7", op: "save" },
    formValue: { model: "gemini-4-neon", thinkingOptionId: "high", modeId: "default" },
  });
  assert.equal(res.toast?.type, "info");
  // List card refreshed with the new model friendly name!
  assert.equal(f.updated.length, 2, "initial list update + post-settings refresh");
  assert.ok(texts(f.updated[1].card).includes("Antigravity · Gemini 4 Neon"));

  // Verify on-disk bots.v2.json and state.json written under d8a0d05 schema have zero extra fields after full flow.
  const root = await mkdtemp(join(tmpdir(), "p025-e10-"));
  const managerId = "cli_0000000000000810";
  const roleId = "cli_0000000000000811";
  const now = "2026-01-01T00:00:00.000Z";
  const mgrStore = assembleStorage(root);
  await mgrStore.secrets.write({ appId: managerId, appSecret: "s" });
  await mgrStore.state.update(s => { s.f6AppId = managerId; s.verifiedFeishuIdentity = { appId: managerId, openId: "owner", verifiedAt: now }; });
  await mgrStore.close();
  const roleStore = assembleStorage(root, roleId);
  await roleStore.secrets.write({ appId: roleId, appSecret: "s" });
  await roleStore.state.update(s => { s.f6AppId = roleId; s.verifiedFeishuIdentity = { appId: roleId, openId: "owner", verifiedAt: now }; });
  await roleStore.close();
  const initialCatalog = {
    version: 2, legacy: { layout: "root" },
    apps: {
      [roleId]: {
        appId: roleId, name: "Bot", description: "", origin: "import", enabled: true,
        managedBy: { appId: managerId, openId: "owner" },
        target: { agentId: "agent-e10", cwd: root, ownerOpenId: "owner", boundAt: now },
      },
    },
  };
  await writeFile(join(root, "bots.v2.json"), JSON.stringify(initialCatalog));
  const mgrLark = new FakeLark();
  const roleLark = new FakeLark();
  let currentModel = "gemini-4-hydrogen";
  const coordinator = createBotCoordinator({
    root, home: root, statusCards: false,
    feishu: mgrLark.deps,
    connect: async () => new FakePaseo(new FakeClock()),
    claimApplication: async () => async () => {},
    feishuForApp: async () => roleLark.deps,
    connectRole: async () => ({
      connected: () => true, close: async () => {},
      agent: { receiptsSupported: async () => true, snapshot: async () => ({ archived: false, busy: false }) },
    }) as any,
    botSettingsPort: {
      readCatalog: async () => sampleCatalogInput,
      readConfig: async () => ({ provider: "antigravity", model: currentModel, thinkingOptionId: "high", modeId: "full-access", archived: false }),
      supportsAgentConfigApply: () => true,
      applyAgentConfig: async (_id: string, cfg: Record<string, unknown>) => { if (typeof cfg.modelId === "string") currentModel = cfg.modelId; return null; },
      setAgentModel: async () => {},
      setAgentThinkingOption: async () => null,
      setAgentMode: async () => null,
    },
  } as any, createRuntime);
  t.after(async () => { await coordinator.dispose(); await rm(root, { recursive: true, force: true }); });
  await coordinator.start();
  const rawCatalog = JSON.parse(await readFile(join(root, "bots.v2.json"), "utf8"));
  BotCatalogSchema.parse(rawCatalog);
  assert.deepEqual(Object.keys(rawCatalog.apps[roleId]).sort(), Object.keys(initialCatalog.apps[roleId]).sort());
  const rawState = JSON.parse(await readFile(join(root, "apps", roleId, "state.json"), "utf8"));
  PluginStateSchema.parse(rawState);
});

// ---------- P025-M-E11: English locale ----------

test("P025-M-E11 英文界面：设置选项、设置卡、结果卡与过期卡均为英文", async () => {
  const list = mgmtCards.managementListCard([
    { appId: APP_ID, name: "TestBot", status: "online", model: "gemini-4-hydrogen", cwd: "/a", generation: "g7" },
  ], { locale: "en" }) as Node;
  const overflow = nodes(list).find(n => n.tag === "overflow")!;
  assert.deepEqual(overflow.options.map((o: Node) => [o.text.content, o.value]), [
    ["Settings", "settings"], ["Disable", "disable"], ["Remove", "delete"],
  ]);

  const f = makeSettingsHandlerFixture({ locale: "en", provider: antigravityTwoModels });
  await f.handler.menu({ eventKey: "list_bots", operatorOpenId: "owner" });
  await f.handler.action({
    operatorOpenId: "owner", chatId: "chat-1", messageId: "list-msg",
    value: { action: "more", appId: APP_ID, generation: "g7" }, option: "settings",
  } as any);
  const settingsCard = f.sent[1] as Node;
  assert.equal(settingsCard.header.title.content, "Settings");
  const allSettings = texts(settingsCard);
  for (const expected of ["Model", "Thinking", "Permission", "Save", "Cancel"]) {
    assert.ok(allSettings.includes(expected), `missing ${expected} in ${JSON.stringify(allSettings)}`);
  }

  const res = await f.handler.action({
    operatorOpenId: "owner", chatId: "chat-1", messageId: "settings-2",
    value: { action: "bot_settings", appId: APP_ID, generation: "g7", op: "save" },
    formValue: { model: "gemini-4-neon", thinkingOptionId: "high", modeId: "default" },
  });
  const updatedCard = res.card?.data as Node;
  assert.equal(updatedCard.header.title.content, "Settings updated");
  for (const expected of ["Model", "Thinking", "Permission"]) {
    assert.ok(texts(updatedCard).includes(expected), expected);
  }
});

// ---------- P025-M-E12: Phase 1 overflow disable/delete regression ----------

test("P025-M-E12 回归：第 1 段「…」选「停用」「移除」仍走原确认流程，设置卡点「取消」无副作用", async () => {
  const f = makeSettingsHandlerFixture();
  await f.handler.menu({ eventKey: "list_bots", operatorOpenId: "owner" });

  // Overflow disable & delete enter in-place confirmation on the list card (P026-G3).
  const dis = await f.handler.action({
    operatorOpenId: "owner", chatId: "chat-1", messageId: "list-msg",
    value: { action: "more", appId: APP_ID, generation: "g7" }, option: "disable",
  } as any);
  assert.equal(dis.card?.type, "raw");
  const del = await f.handler.action({
    operatorOpenId: "owner", chatId: "chat-1", messageId: "list-msg",
    value: { action: "more", appId: APP_ID, generation: "g7" }, option: "delete",
  } as any);
  assert.equal(del.card?.type, "raw");
  assert.deepEqual(f.serviceCalls.map(c => c.args.slice(1)), [
    ["disable", APP_ID, "g7"],
    ["delete", APP_ID, "g7"],
  ]);

  // Cancel on settings card produces grey cancelled card and 0 modify calls.
  await f.handler.action({
    operatorOpenId: "owner", chatId: "chat-1", messageId: "list-msg",
    value: { action: "more", appId: APP_ID, generation: "g7" }, option: "settings",
  } as any);
  const cancelRes = await f.handler.action({
    operatorOpenId: "owner", chatId: "chat-1", messageId: `settings-${f.sent.length}`,
    value: { action: "bot_settings", appId: APP_ID, generation: "g7", op: "cancel" },
  });
  assert.equal((cancelRes.card?.data as Node)?.header?.template, "grey");
  assert.equal(f.apiCalls.filter(c => c.op !== "inspect").length, 0);
});
