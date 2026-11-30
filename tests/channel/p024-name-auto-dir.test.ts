// P024 (change 1): step 1 has the bot-name input back (phones show Feishu's editing window; the owner
// accepted that) and the model; there is no folder choice. Every new bot gets its own sub-folder under
// the auto-create root, named after the name the owner typed. Old cards keep working.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as manager from "../../server/bots/manager-menu.ts";
import { setupSubmittedCard, setupWizardCard } from "../../server/bots/setup-cards.ts";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";
import { SecretStore } from "../../server/store/secret-store.ts";
import { createWizardSnapshot } from "../../shared/provision.ts";
import { en } from "../../shared/i18n/en.ts";
import { zhCN } from "../../shared/i18n/zh-CN.ts";

const register = await import("../../server/channel/feishu/register-app.ts") as Record<string, any>;
const catalog = [{ provider: "codex", label: "Codex", enabled: true, status: "ready", modes: [{ id: "auto", label: "Ask" }],
  models: [{ id: "m", label: "Model", isDefault: true, thinkingOptions: [{ id: "high", label: "High" }], defaultThinkingOptionId: "high" }] }];
const pm = JSON.stringify(["codex", "m"]);

function nodes(card: unknown): any[] {
  const out: any[] = [];
  (function walk(node: any) {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== "object") return;
    out.push(node);
    for (const value of Object.values(node)) walk(value);
  })(card);
  return out;
}

test("P024-01 single form has required name input, model, mode and auto-folder note, no folder select (both languages)", () => {
  for (const [locale, m] of [["zh-CN", zhCN], ["en", en]] as const) {
    const snapshot = createWizardSnapshot(catalog, { version: 1, directories: [{ key: "w", name: "Work", path: "/w" }], autoCreateRoot: "/r" });
    const card = setupWizardCard({ locale, formId: "f", revision: 0, step: 1, snapshot, draft: {} });
    const form = nodes(card).find(n => n.tag === "form");
    assert.ok(form, locale + " fields are inside a form");
    const pmOutside = (card as any).body.elements.find((n: any) => n.tag === "select_static" && n.name === "providerModel");
    assert.ok(pmOutside, locale + " providerModel select is outside form");
    const fields = nodes(form).filter(n => n.tag === "input" || n.tag === "select_static").map(n => [n.tag, n.name, n.required]);
    assert.deepEqual(fields, [["input", "role", true], ["select_static", "modeId", true]], locale);
    const input = nodes(form).find(n => n.tag === "input");
    assert.equal(input.placeholder.content, m.m3RolePlaceholder);
    const json = JSON.stringify(card);
    assert.ok(json.includes(m.m3Role) && json.includes(m.m3RoleDesc), locale + " name field title and description");
    assert.doesNotMatch(json, /directoryKey/);
    assert.doesNotMatch(json, /名字和头像在后面打开的飞书页面里设置|You set the name and avatar on the Feishu page that opens later/,
      locale + " no P023 'set the name later' note");
    assert.ok(json.includes(m.m3AutoDirNote), locale + " auto-dir grey note present");
    assert.equal(card.header.subtitle, undefined, locale + " single form has no step subtitle");
  }
});

test("P024-02 submitted card shows no folder and wizard form leaks no server paths", () => {
  for (const [locale] of [["zh-CN", zhCN], ["en", en]] as const) {
    const snapshot = createWizardSnapshot(catalog, { version: 1, directories: [], autoCreateRoot: "/r" });
    const draft = { role: "研发助手", directoryKey: "__auto__", provider: "codex", model: "m" };
    const submitted = setupSubmittedCard({ locale, snapshot, selection: { ...draft, thinkingOptionId: "high", modeId: "auto" } });
    const json = JSON.stringify(submitted);
    assert.ok(!json.includes(locale === "en" ? "\"Folder\"" : "\"目录\""), locale + " no folder row");
    assert.ok(!json.includes(locale === "en" ? "Create automatically" : "自动新建"), locale + " no auto-folder label");
    assert.ok(json.includes("研发助手"));
    const formCard = setupWizardCard({ locale, formId: "f", revision: 1, step: 2, snapshot, draft });
    assert.ok(!JSON.stringify(formCard).includes("\"/r\""), locale + " must not leak autoCreateRoot");
    assert.ok(JSON.stringify(formCard).includes("研发助手"));
  }
});

type Opts = { auto?: boolean; presets?: boolean };
async function fixture(t: { after(fn: () => Promise<void>): void }, opts: Opts = {}) {
  const root = await mkdtemp(join(tmpdir(), "p024-"));
  await mkdir(join(root, "bots"));
  const store = new BotOperationsStore({ root }); await store.load();
  const sent: any[] = []; let started = 0;
  const directories = { version: 1, directories: opts.presets === false ? [] : [{ key: "w", name: "Work", path: root }],
    ...(opts.auto === false ? {} : { autoCreateRoot: join(root, "bots") }) };
  const wizard = (manager as Record<string, any>).createManagerMenu({ appId: "cli_manager", locale: "zh-CN", store,
    identity: () => ({ appId: "cli_manager", openId: "owner", verifiedAt: "time" }),
    config: async () => ({ directories }), catalog: async () => catalog,
    send: async (_: string, card: any) => { sent.push(card); return { messageId: "msg", chatId: "private" }; },
    start: async () => { started++; }, cancel: async () => {}, randomId: () => "id" });
  t.after(async () => { await wizard.stop(); await store.close(); await rm(root, { recursive: true, force: true }); });
  const act = (revision: number, formValue: any, direction = "next") => wizard.action({ operatorOpenId: "owner", chatId: "private",
    messageId: "msg", value: { action: "new_bot_submit", formId: "id", revision, direction }, formValue });
  async function finish(step1: Record<string, unknown>) {
    await wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
    const two = await act(0, step1);
    assert.equal(two.card?.type, "raw", "step 1 accepted");
    const done = await act(1, { thinkingOptionId: "high", modeId: "auto" });
    assert.equal(done.toast?.type, "info");
    for (let i = 0; i < 100 && started === 0; i++) await new Promise(r => setTimeout(r, 10));
    assert.equal(started, 1);
    return { step2: two.card.data, op: store.get().operations.id };
  }
  return { root, store, sent, wizard, act, finish, autoRoot: join(root, "bots") };
}

test("P024-03 the typed name is the prefill for Feishu and names the bot's sub-folder under the auto root", async t => {
  const f = await fixture(t);
  const { op } = await f.finish({ role: "  研发助手 ", providerModel: pm });
  assert.equal(op.name, "研发助手");
  assert.equal(op.directoryKey, "__auto__");
  assert.ok(op.cwd.startsWith(f.autoRoot), op.cwd);
  assert.match(op.cwd, /[\\/]研发助手-[^\\/]+$/);
  let preset: any;
  const sdk = async (options: any) => { preset = options.appPreset; await options.onQRCodeReady({ url: "https://example.test/x", expireIn: 120 });
    return { client_id: "cli_new", client_secret: "test-only", user_info: { open_id: "candidate" } }; };
  const secrets = new Map<string, SecretStore>();
  const service = new register.ProvisionRegistration({ store: f.store, registerApp: sdk, locale: "zh-CN",
    secrets: (appId: string) => { let s = secrets.get(appId); if (!s) { s = new SecretStore(join(f.root, appId)); secrets.set(appId, s); } return s; },
    cards: { send: async () => "confirm1", update: async () => {} }, now: () => new Date("2026-01-01T00:00:00Z") });
  await service.start("id");
  for (const s of secrets.values()) await s.close();
  assert.equal(preset?.name, "研发助手", "the typed name is passed to Feishu unchanged");
});

test("P024-04 a P023 card (folder and model, no name) falls back to the default name in the auto folder", async t => {
  const f = await fixture(t);
  const { op } = await f.finish({ directoryKey: "w", providerModel: pm });
  assert.equal(op.name, "AI 助手");
  assert.equal(op.directoryKey, "__auto__", "the old folder choice is ignored");
  assert.match(op.cwd, /[\\/]AI 助手-[^\\/]+$/);
});

test("P024-05 an older card with a name and a folder keeps the name and ignores the folder", async t => {
  const f = await fixture(t);
  const { op } = await f.finish({ role: "Legacy", directoryKey: "w", providerModel: pm });
  assert.equal(op.name, "Legacy");
  assert.equal(op.directoryKey, "__auto__");
  assert.ok(op.cwd.startsWith(f.autoRoot));
});

test("P024-06 a saved step-2 form that still has a preset folder is created in the auto folder", async t => {
  const f = await fixture(t);
  await f.wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  await f.store.update(state => {
    const form = state.wizardForms!.id;
    const snapshot = createWizardSnapshot(catalog, { version: 1, directories: [{ key: "w", name: "Work", path: f.root }], autoCreateRoot: f.autoRoot });
    Object.assign(form, { step: 2, revision: 1, snapshot, draft: { role: "Old", directoryKey: "w", provider: "codex", model: "m" } });
  });
  await f.wizard.stop();
  const reopened = (manager as Record<string, any>).createManagerMenu({ appId: "cli_manager", locale: "zh-CN", store: f.store,
    identity: () => ({ appId: "cli_manager", openId: "owner", verifiedAt: "time" }),
    config: async () => ({ directories: { version: 1, directories: [{ key: "w", name: "Work", path: f.root }], autoCreateRoot: f.autoRoot } }),
    catalog: async () => catalog, send: async () => ({ messageId: "msg", chatId: "private" }),
    start: async () => {}, cancel: async () => {}, randomId: () => "id2" });
  t.after(() => reopened.stop());
  const done = await reopened.action({ operatorOpenId: "owner", chatId: "private", messageId: "msg",
    value: { action: "new_bot_submit", formId: "id", revision: 1, direction: "next" }, formValue: { thinkingOptionId: "high", modeId: "auto" } });
  assert.equal(done.toast?.type, "info");
  for (let i = 0; i < 100 && !f.store.get().operations.id; i++) await new Promise(r => setTimeout(r, 10));
  const op = f.store.get().operations.id;
  assert.equal(op.directoryKey, "__auto__");
  assert.ok(op.cwd.startsWith(f.autoRoot), op.cwd);
});

test("P024-07 without an auto-create root setup is unavailable even when preset folders exist", async t => {
  const f = await fixture(t, { auto: false });
  await f.wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  assert.equal(f.sent.length, 1);
  assert.ok(JSON.stringify(f.sent[0]).includes(zhCN.m3UnavailableTitle));
  assert.equal(Object.keys(f.store.get().wizardForms ?? {}).length, 0);
});

test("P024-08 with no preset folders (the live setup) the wizard still works", async t => {
  const f = await fixture(t, { presets: false });
  const { op } = await f.finish({ role: "研发助手", providerModel: pm });
  assert.match(op.cwd, /[\\/]研发助手-[^\\/]+$/);
});

// ---- P024 补 1：名字填了但不可用时，提示重填，不再悄悄换成默认名 ----
test("P024-09 an unusable typed name gets an error toast and the same form stays open", async t => {
  const f = await fixture(t);
  await f.wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const cases: [string, string][] = [["   ", zhCN.m3NameUnusable], ["两行\n名字", zhCN.m3NameUnusable], ["Bot\u0007", zhCN.m3NameUnusable],
    ["a".repeat(201), zhCN.m3NameTooLongToast]];
  for (const [role, message] of cases) {
    const response = await f.act(0, { role, providerModel: pm });
    assert.deepEqual(response.toast, { type: "error", content: message }, JSON.stringify(role));
    assert.equal(response.card, undefined, "the card is left as it is, so the model the owner picked stays");
    const form = f.store.get().wizardForms!.id;
    assert.equal(form.step, 1);
    assert.equal(form.revision, 0, "the same card can be submitted again");
    assert.equal(form.draft.role, undefined);
  }
  assert.equal(Object.keys(f.store.get().operations).length, 0);
  const fixed = await f.act(0, { role: "研发助手", providerModel: pm });
  assert.equal(fixed.card?.type, "raw", "a corrected name on the same card goes on");
  assert.equal(f.store.get().wizardForms!.id.draft.role, "研发助手");
});

test("P024-10 the name input limits the length on the client", () => {
  for (const locale of ["zh-CN", "en"] as const) {
    const snapshot = createWizardSnapshot(catalog, { version: 1, directories: [], autoCreateRoot: "/r" });
    const input = nodes(setupWizardCard({ locale, formId: "f", revision: 0, step: 1, snapshot, draft: {} })).find(n => n.tag === "input");
    assert.equal(input.max_length, 200, locale);
  }
});

test("P024-11 the toast wording follows the word list (no full stop, both languages)", () => {
  for (const m of [zhCN, en]) for (const text of [m.m3NameUnusable, m.m3NameTooLongToast]) {
    assert.equal(typeof text, "string");
    assert.doesNotMatch(text, /[。.]$/);
  }
  assert.match(zhCN.m3NameTooLongToast, /200/);
  assert.match(en.m3NameTooLongToast, /200/);
});
