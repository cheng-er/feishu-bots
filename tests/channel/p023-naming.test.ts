// P023: the create-bot form no longer asks for a name. The bot gets a default name that the
// owner can change on the Feishu confirmation page; old cards that still send `role` keep working.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as manager from "../../server/bots/manager-menu.ts";
import { setupConfirmationCard, setupSubmittedCard, setupWizardCard } from "../../server/bots/setup-cards.ts";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";
import { SecretStore } from "../../server/store/secret-store.ts";
import { createWizardSnapshot } from "../../shared/provision.ts";
import { en } from "../../shared/i18n/en.ts";
import { zhCN } from "../../shared/i18n/zh-CN.ts";

const naming = await import("../../server/bots/default-name.ts").catch(() => ({})) as Record<string, any>;
const register = await import("../../server/channel/feishu/register-app.ts") as Record<string, any>;
const channel = await import("../../server/channel/feishu/feishu-channel.ts") as Record<string, any>;

const catalog = [{ provider: "codex", label: "Codex", enabled: true, status: "ready",
  modes: [{ id: "auto", label: "Ask" }],
  models: [{ id: "m", label: "Model", isDefault: true, thinkingOptions: [{ id: "high", label: "High" }], defaultThinkingOptionId: "high" }] }];
const pm = JSON.stringify(["codex", "m"]);

function snapshotFor(root: string, auto = false) {
  return createWizardSnapshot(catalog, { version: 1, directories: [{ key: "w", name: "Work", path: root }],
    ...(auto ? { autoCreateRoot: root } : {}) });
}

// P023-01 (step 1 has no name input) was replaced by P024-01: P024 put the name input back.

test("P023-02 default name: a preset folder gives \"<folder>助手\"", () => {
  assert.equal(typeof naming.defaultBotName, "function");
  assert.equal(naming.defaultBotName({ locale: "zh-CN", directoryName: "研发", taken: [] }), "研发助手");
  assert.equal(naming.defaultBotName({ locale: "en", directoryName: "Work", taken: [] }), "Work Assistant");
});

test("P023-03 default name: auto-created or unsuitable folders give \"AI 助手\"", () => {
  assert.equal(typeof naming.defaultBotName, "function");
  for (const directoryName of [null, "", "   ", "a".repeat(199), "bad\u0007name"]) {
    assert.equal(naming.defaultBotName({ locale: "zh-CN", directoryName, taken: [] }), "AI 助手", JSON.stringify(directoryName));
    assert.equal(naming.defaultBotName({ locale: "en", directoryName, taken: [] }), "AI Assistant", JSON.stringify(directoryName));
  }
});

test("P023-04 default name: an existing bot with the same name gets a number", () => {
  assert.equal(typeof naming.defaultBotName, "function");
  // 返工 1（Minor-4）：断言落在 defaultBotName 的真实返回值上。
  const cases: [any, string][] = [
    [{ locale: "zh-CN", directoryName: null, taken: ["AI 助手"] }, "AI 助手 2"],
    [{ locale: "zh-CN", directoryName: null, taken: ["AI 助手", "AI 助手 2"] }, "AI 助手 3"],
    [{ locale: "zh-CN", directoryName: "研发", taken: [" 研发助手 ", "研发助手 2"] }, "研发助手 3"],
    [{ locale: "en", directoryName: "Work", taken: ["work assistant"] }, "Work Assistant 2"],
  ];
  for (const [input, expected] of cases) {
    const name = naming.defaultBotName(input);
    assert.equal(name, expected);
    assert.ok(name.length <= 200 && !/[\u0000-\u001f\u007f]/.test(name), name);
  }
});

test("P023-10 default name edge cases: control characters around the folder name and many duplicates", () => {
  // 目录名首尾带换行、制表符也算不合适，退回「AI 助手」，不是裁掉后照用。
  assert.equal(naming.defaultBotName({ locale: "zh-CN", directoryName: "\n研发\t", taken: [] }), "AI 助手");
  assert.equal(naming.defaultBotName({ locale: "en", directoryName: "Work ", taken: [] }), "AI Assistant");
  // 编号用到四位数也不能超过 200 字。
  const folder = "a".repeat(193);
  const base = folder + "助手";
  const taken = [base, ...Array.from({ length: 1200 }, (_, i) => base + " " + (i + 2))];
  const name = naming.defaultBotName({ locale: "zh-CN", directoryName: folder, taken });
  assert.ok(name.length <= 200, String(name.length));
  assert.ok(naming.isUsableBotName(name));
  assert.ok(!taken.includes(name));
});

test("P023-11 name check rejects C1 controls and line/paragraph separators, never looser than 3902412", () => {
  for (const bad of ["Bot\u0085", "Bot\u009f", "Bot x", "Bot x", "Bot\u0007", "Bot\nx", "   ", "", "a".repeat(201)]) {
    assert.equal(naming.isUsableBotName(bad), false, JSON.stringify(bad));
  }
  for (const good of ["研发助手", "Bot 🤖", "a".repeat(200), " padded "]) assert.equal(naming.isUsableBotName(good), true, good);
});

const loneSurrogate = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
test("P023-12 the bot name read from Feishu is cut on whole characters", () => {
  const cut = channel.botName({ bot: { app_name: "a".repeat(99) + "🤖tail" } });
  assert.equal(cut, "a".repeat(99));
  assert.doesNotMatch(cut, loneSurrogate);
  const family = "👨‍👩‍👧";
  const cutFamily = channel.botName({ bot: { app_name: "a".repeat(95) + family } });
  assert.equal(cutFamily, "a".repeat(95), "a ZWJ sequence crossing the limit is dropped whole");
  assert.equal(channel.botName({ bot: { app_name: "a".repeat(300) } }), "a".repeat(100));
  assert.equal(channel.botName({ bot: { app_name: "飞书名" } }), "飞书名");
  assert.equal(channel.botName({ bot: {} }), null);
});

async function wizardFixture(t: { after(fn: () => Promise<void>): void }, opts: { auto?: boolean; existingNames?: string[]; locale?: "en" | "zh-CN" } = {}) {
  const root = await mkdtemp(join(tmpdir(), "p023-wizard-"));
  const store = new BotOperationsStore({ root }); await store.load();
  const sent: any[] = []; let started = 0;
  const wizard = (manager as Record<string, any>).createManagerMenu({ appId: "cli_manager", locale: opts.locale ?? "en", store,
    identity: () => ({ appId: "cli_manager", openId: "owner", verifiedAt: "time" }),
    config: async () => ({ directories: { version: 1, directories: [{ key: "w", name: "Work", path: root }], autoCreateRoot: root } }),
    catalog: async () => catalog,
    ...(opts.existingNames ? { existingNames: async () => opts.existingNames } : {}),
    send: async (_: string, card: any) => { sent.push(card); return { messageId: "msg", chatId: "private" }; },
    start: async () => { started++; }, cancel: async () => {}, randomId: () => "id" });
  t.after(async () => { await wizard.stop(); await store.close(); await rm(root, { recursive: true, force: true }); });
  await wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const act = (revision: number, formValue: any, direction = "next") => wizard.action({ operatorOpenId: "owner", chatId: "private",
    messageId: "msg", value: { action: "new_bot_submit", formId: "id", revision, direction }, formValue });
  async function finish(step1: Record<string, unknown>) {
    const two = await act(0, step1);
    assert.equal(two.card?.type, "raw", "step 1 accepted: " + JSON.stringify(two).slice(0, 300));
    const done = await act(1, { thinkingOptionId: "high", modeId: "auto" });
    assert.equal(done.toast?.type, "info");
    for (let i = 0; i < 100 && started === 0; i++) await new Promise(r => setTimeout(r, 10));
    assert.equal(started, 1);
    return { step2: two.card.data, submitted: done.card?.data, op: store.get().operations.id };
  }
  return { root, store, sent, finish, act };
}

// P024: a submit without a name only comes from a P023 card. The folder it chose is ignored (auto
// folder), so the P023 default is the auto-folder one.
test("P023-05 a step-1 submit without a name (P023 card) uses the default name and registers it with Feishu", async t => {
  const f = await wizardFixture(t);
  const { step2, submitted, op } = await f.finish({ directoryKey: "w", providerModel: pm });
  assert.equal(op.name, "AI Assistant");
  assert.ok(JSON.stringify(step2).includes(en.m3NameEditable.replace("{{name}}", "AI Assistant")), "step 2 summary marks the name as editable");
  assert.ok(JSON.stringify(submitted).includes(en.m3NameEditable.replace("{{name}}", "AI Assistant")), "submitted card marks the name as editable");

  let preset: any;
  const sdk = async (options: any) => { preset = options.appPreset; await options.onQRCodeReady({ url: "https://example.test/x", expireIn: 120 });
    return { client_id: "cli_new", client_secret: "test-only", user_info: { open_id: "candidate" } }; };
  const secrets = new Map<string, SecretStore>();
  const service = new register.ProvisionRegistration({ store: f.store, registerApp: sdk, locale: "en",
    secrets: (appId: string) => { let s = secrets.get(appId); if (!s) { s = new SecretStore(join(f.root, appId)); secrets.set(appId, s); } return s; },
    cards: { send: async () => "confirm1", update: async () => {} }, now: () => new Date("2026-01-01T00:00:00Z") });
  await service.start("id");
  for (const s of secrets.values()) await s.close();
  assert.equal(preset?.name, "AI Assistant");
});

test("P023-06 the auto-created folder default is \"AI Assistant\" and taken names get a number", async t => {
  const f = await wizardFixture(t, { auto: true, existingNames: ["AI Assistant"] });
  const { op } = await f.finish({ directoryKey: "__auto__", providerModel: pm });
  assert.equal(op.name, "AI Assistant 2");
  assert.match(op.cwd, /[\\/]AI Assistant 2-[^\\/]+$/, "the auto folder is named after the default name");
});

test("P023-07 an old card that still sends a valid role keeps that name", async t => {
  const f = await wizardFixture(t);
  const { op } = await f.finish({ role: "Legacy Bot", directoryKey: "w", providerModel: pm });
  assert.equal(op.name, "Legacy Bot");
});

// P024 补 1: a name that was typed but cannot be used is no longer replaced by the default name;
// the owner gets an error toast and fills it in again (see P024-09). Only a card without a name field
// (P023) still falls back to the default name (P023-05).
test("P023-08 a typed but unusable name asks the owner to fill it in again", async t => {
  const f = await wizardFixture(t);
  const response = await f.act(0, { role: "bad", directoryKey: "w", providerModel: pm });
  assert.deepEqual(response.toast, { type: "error", content: en.m3NameUnusable });
  assert.equal(Object.keys(f.store.get().operations).length, 0);
});

test("P023-09 the confirmation card shows the default name and says it can change there", () => {
  const card = setupConfirmationCard({ locale: "zh-CN", operationId: "op", url: "https://example.test/x", expiresInSeconds: 600, name: "AI 助手" });
  const json = JSON.stringify(card);
  assert.ok(json.includes("AI 助手"));
  assert.ok(json.includes(zhCN.m3ConfirmNameHint), "confirmation card tells the owner the name and avatar can change on the page");
  const submitted = setupSubmittedCard({ locale: "zh-CN", snapshot: snapshotFor("/w"),
    selection: { role: "Work助手", directoryKey: "w", provider: "codex", model: "m" } });
  assert.ok(JSON.stringify(submitted).includes(zhCN.m3NameEditable.replace("{{name}}", "Work助手")));
});
