import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createSetupService } from "../../server/bots/manager-menu.ts";
import { setupWizardCard } from "../../server/bots/setup-cards.ts";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";
import { en } from "../../shared/i18n/en.ts";
import { zhCN } from "../../shared/i18n/zh-CN.ts";
import { createWizardSnapshot, encodeProviderModel } from "../../shared/provision.ts";
import type { Locale } from "../../shared/settings.ts";
import { waitUntil } from "../helpers/wait.ts";

type Node = Record<string, any>;

type NodeWithAncestors = {
  node: Node;
  ancestors: Node[];
};

function findNodesWithAncestors(
  root: unknown,
  predicate: (node: Node) => boolean,
  ancestors: Node[] = [],
  out: NodeWithAncestors[] = [],
): NodeWithAncestors[] {
  if (Array.isArray(root)) {
    for (const item of root) findNodesWithAncestors(item, predicate, ancestors, out);
    return out;
  }
  if (!root || typeof root !== "object") return out;
  const rec = root as Node;
  const nextAncestors = typeof rec.tag === "string" ? [...ancestors, rec] : ancestors;
  if (typeof rec.tag === "string" && predicate(rec)) {
    out.push({ node: rec, ancestors });
  }
  for (const value of Object.values(rec)) {
    findNodesWithAncestors(value, predicate, nextAncestors, out);
  }
  return out;
}

function findOneWithAncestors(card: unknown, predicate: (node: Node) => boolean): NodeWithAncestors | undefined {
  return findNodesWithAncestors(card, predicate)[0];
}

function allTexts(card: unknown): string[] {
  return findNodesWithAncestors(card, n => (n.tag === "plain_text" || n.tag === "markdown") && typeof n.content === "string")
    .map(hit => hit.node.content as string);
}

const VERIFIED_AT = "2026-11-29T08:00:00.000Z";
const MANAGER_ID = "cli_0000000000002660";
const CREATED_APP_ID = "cli_0000000000002669";

const THREE_PROVIDERS_CATALOG = [
  {
    provider: "codex",
    label: "Codex",
    enabled: true,
    status: "ready",
    modes: [
      { id: "auto", label: "Auto" },
      { id: "auto-review", label: "Auto Review" },
      { id: "full-access", label: "Full Access" },
      { id: "read-only", label: "Read Only" },
    ],
    models: [
      {
        id: "gpt-5.4",
        label: "GPT-5.4",
        isDefault: true,
        thinkingOptions: [
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" },
        ],
        defaultThinkingOptionId: "high",
      },
    ],
  },
  {
    provider: "antigravity",
    label: "Antigravity",
    enabled: true,
    status: "ready",
    modes: [
      { id: "default", label: "Default" },
      { id: "accept-edits", label: "Accept edits" },
      { id: "auto", label: "Auto" },
      { id: "plan", label: "Plan" },
      { id: "full-access", label: "Full Access" },
      { id: "yolo", label: "YOLO" },
    ],
    models: [
      {
        id: "gemini-4-hydrogen",
        label: "Gemini 4 Hydrogen",
        isDefault: true,
        thinkingOptions: [
          { id: "low", label: "Low" },
          { id: "high", label: "High" },
        ],
        defaultThinkingOptionId: "high",
      },
    ],
  },
  {
    provider: "terminal-claude",
    label: "Claude Code",
    enabled: true,
    status: "ready",
    modes: [
      { id: "default", label: "Default" },
      { id: "acceptEdits", label: "Accept edits" },
      { id: "auto", label: "Auto" },
      { id: "plan", label: "Plan" },
      { id: "bypassPermissions", label: "Bypass permissions" },
      { id: "dontAsk", label: "Don't ask" },
    ],
    models: [
      {
        id: "claude-sonnet-4",
        label: "Claude Sonnet 4",
        isDefault: true,
        thinkingOptions: [],
        defaultThinkingOptionId: null,
      },
    ],
  },
];

const EXPECTED_G5_TABLE: Record<string, [string, string][]> = {
  codex: [
    ["auto", "需要时问我 · 会发确认卡"],
    ["auto-review", "自动审核 · 有风险才问我"],
    ["full-access", "直接执行 · 不用问我（推荐）"],
  ],
  antigravity: [
    ["default", "每步先问我 · 会发确认卡"],
    ["accept-edits", "改文件不问 · 跑命令前问我"],
    ["auto", "自动判断 · 有风险才问我"],
    ["plan", "只出方案 · 不动手执行"],
    ["full-access", "直接执行 · 不用问我（推荐）"],
  ],
  "terminal-claude": [
    ["default", "每步先问我 · 会发确认卡"],
    ["acceptEdits", "改文件不问 · 跑命令前问我"],
    ["auto", "自动判断 · 有风险才问我"],
    ["plan", "只出方案 · 不动手执行"],
    ["bypassPermissions", "直接执行 · 不用问我（推荐）"],
  ],
};

async function createSetupFixture(t: TestContext, opts: { locale?: Locale; catalog?: unknown[] } = {}) {
  const root = await mkdtemp(join(tmpdir(), "p026g6-"));
  const autoRoot = join(root, "bots");
  await mkdir(autoRoot, { recursive: true });
  const store = new BotOperationsStore({ root });
  await store.load();

  let seq = 0;
  let registerCalls = 0;
  let sessionCreateCalls = 0;
  const sent: { owner: string; card: Node; messageId: string }[] = [];
  const patched: { messageId: string; card: Node }[] = [];
  const secrets = new Map<string, { appId: string; appSecret: string }>();
  const regHold = Promise.withResolvers<any>();
  regHold.promise.catch(() => {});

  const setup = await createSetupService({
    appId: MANAGER_ID,
    locale: opts.locale ?? "zh-CN",
    store,
    identity: () => ({ appId: MANAGER_ID, openId: "owner", verifiedAt: VERIFIED_AT }),
    config: async () => ({ directories: { version: 1, directories: [], autoCreateRoot: autoRoot } }),
    catalog: async () => opts.catalog ?? THREE_PROVIDERS_CATALOG,
    send: async (owner, card) => {
      const messageId = `dm-msg-${sent.length + 1}`;
      sent.push({ owner, card: card as Node, messageId });
      return { messageId, chatId: "private-dm" };
    },
    update: async (messageId, card) => {
      patched.push({ messageId, card: card as Node });
    },
    secrets: appId => ({
      read: async () => secrets.get(appId) ?? null,
      write: async value => { secrets.set(appId, value); },
    }),
    registerApp: async regOpts => {
      registerCalls++;
      await regOpts.onQRCodeReady({ url: "https://open.feishu.cn/page/launcher?user_code=G6", expireIn: 300 });
      return regHold.promise;
    },
    randomId: () => `g6-${++seq}`,
    sweepIntervalMs: 60_000,
  });

  t.after(async () => {
    regHold.reject(new Error("cleanup"));
    await setup.stop();
    await store.close();
    await rm(root, { recursive: true, force: true });
  });

  return {
    root,
    autoRoot,
    store,
    setup,
    sent,
    patched,
    getRegisterCalls: () => registerCalls,
    getSessionCreateCalls: () => sessionCreateCalls,
    finishRegistration: () => {
      sessionCreateCalls++;
      regHold.resolve({
        client_id: CREATED_APP_ID,
        client_secret: "fixture-secret",
        user_info: { open_id: "owner" },
      });
    },
  };
}

test("P026-G6-01 打开新建表单：providerModel 在任何 form 之外且带 callback，form 内依次是 role、modeId、目录灰字、「创建」按钮", () => {
  const snapshot = createWizardSnapshot(THREE_PROVIDERS_CATALOG, {
    version: 1,
    directories: [],
    autoCreateRoot: "D:\\Bots",
  });
  const card = setupWizardCard({
    locale: "zh-CN",
    formId: "form-g6-01",
    revision: 0,
    snapshot,
    draft: {},
  });

  const pmHit = findOneWithAncestors(card, n => n.tag === "select_static" && n.name === "providerModel");
  assert.ok(pmHit, "providerModel select must exist");
  assert.equal(
    pmHit.ancestors.some(a => a.tag === "form"),
    false,
    "providerModel select MUST NOT be inside any tag: 'form' ancestor",
  );
  const pmCallback = pmHit.node.behaviors?.find((b: Node) => b.type === "callback");
  assert.ok(pmCallback, "providerModel select outside form must keep callback behavior");
  assert.equal(pmCallback.value?.action, "new_bot_submit");
  assert.equal(pmCallback.value?.direction, "provider");
  assert.equal(pmCallback.value?.formId, "form-g6-01");

  const formHit = findOneWithAncestors(card, n => n.tag === "form" && n.name === "new_bot_form");
  assert.ok(formHit, "new_bot_form must exist");
  assert.equal(
    findNodesWithAncestors(formHit.node, n => n.name === "providerModel").length,
    0,
    "new_bot_form must NOT contain providerModel",
  );

  // Top-to-bottom order in card.body.elements: providerModel header -> providerModel select -> new_bot_form
  const bodyElements = (card as Node).body.elements as Node[];
  const pmIdx = bodyElements.findIndex(e => e.tag === "select_static" && e.name === "providerModel");
  const formIdx = bodyElements.findIndex(e => e.tag === "form" && e.name === "new_bot_form");
  assert.ok(pmIdx > 0, "providerModel field header must precede providerModel select outside form");
  assert.ok(formIdx > pmIdx, "new_bot_form must appear after providerModel select");

  // Inside form: role, modeId, auto-dir note, create submit button
  const roleHit = findOneWithAncestors(card, n => n.tag === "input" && n.name === "role");
  const modeHit = findOneWithAncestors(card, n => n.tag === "select_static" && n.name === "modeId");
  const createHit = findOneWithAncestors(card, n => n.tag === "button" && n.form_action_type === "submit");
  assert.ok(roleHit && roleHit.ancestors.some(a => a.tag === "form" && a.name === "new_bot_form"), "role input must be inside new_bot_form");
  assert.ok(modeHit && modeHit.ancestors.some(a => a.tag === "form" && a.name === "new_bot_form"), "modeId select must be inside new_bot_form");
  assert.ok(createHit && createHit.ancestors.some(a => a.tag === "form" && a.name === "new_bot_form"), "create button must be inside new_bot_form");
  assert.equal(createHit.node.text?.content, "创建");

  const formElements = formHit.node.elements as Node[];
  const roleIdx = formElements.findIndex(e => e.tag === "input" && e.name === "role");
  const modeIdx = formElements.findIndex(e => e.tag === "select_static" && e.name === "modeId");
  const noteIdx = formElements.findIndex(e => e.tag === "div" && e.text?.content === zhCN.m3AutoDirNote);
  const btnRowIdx = formElements.findIndex(e => e.tag === "column_set");
  assert.ok(roleIdx >= 0 && modeIdx > roleIdx && noteIdx > modeIdx && btnRowIdx > noteIdx,
    `expected role < modeId < autoDirNote < createBtn inside form, got ${[roleIdx, modeIdx, noteIdx, btnRowIdx]}`);

  // Boundary: provider without modes still keeps providerModel outside form and omits modeId
  const noModeSnapshot = createWizardSnapshot([
    {
      provider: "grok",
      label: "Grok",
      enabled: true,
      status: "ready",
      modes: [],
      models: [{ id: "grok-3", label: "Grok 3", isDefault: true, thinkingOptions: [] }],
    },
  ], { version: 1, directories: [], autoCreateRoot: "D:\\Bots" });
  const noModeCard = setupWizardCard({
    locale: "zh-CN",
    formId: "form-g6-01-nomode",
    revision: 0,
    snapshot: noModeSnapshot,
    draft: {},
  });
  const noModePm = findOneWithAncestors(noModeCard, n => n.tag === "select_static" && n.name === "providerModel");
  assert.ok(noModePm && !noModePm.ancestors.some(a => a.tag === "form"));
  assert.equal(findOneWithAncestors(noModeCard, n => n.name === "modeId"), undefined);
});

test("P026-G6-02 表单外的厂商回调（不带 formValue）从 Gemini 换到 GPT：原地更新，权限为 GPT 的 G5 列表且预选推荐档，不发新卡", async t => {
  const f = await createSetupFixture(t);
  await f.setup.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  assert.equal(f.sent.length, 1);
  const initialCard = f.sent[0]!.card;
  const msgId = f.sent[0]!.messageId;

  const pmHit = findOneWithAncestors(initialCard, n => n.tag === "select_static" && n.name === "providerModel")!;
  assert.equal(pmHit.ancestors.some(a => a.tag === "form"), false);
  assert.equal(pmHit.node.initial_option, encodeProviderModel("antigravity", "gemini-4-hydrogen"));
  const pmCallback = pmHit.node.behaviors.find((b: Node) => b.type === "callback");

  // Feishu outside-form select callback sends option, NO formValue
  const switched = await f.setup.action({
    operatorOpenId: "owner",
    chatId: "private-dm",
    messageId: msgId,
    value: pmCallback.value,
    option: encodeProviderModel("codex", "gpt-5.4"),
  });
  assert.equal(switched.card?.type, "raw", "must update card in place via callback response");
  assert.equal(f.sent.length, 1, "must NOT send a new card");

  const gptCard = switched.card.data as Node;
  const gptPmHit = findOneWithAncestors(gptCard, n => n.tag === "select_static" && n.name === "providerModel")!;
  assert.equal(gptPmHit.ancestors.some(a => a.tag === "form"), false, "updated card must keep providerModel outside form");
  assert.equal(gptPmHit.node.initial_option, encodeProviderModel("codex", "gpt-5.4"));

  const gptModeHit = findOneWithAncestors(gptCard, n => n.tag === "select_static" && n.name === "modeId")!;
  assert.equal(gptModeHit.ancestors.some(a => a.tag === "form"), true, "modeId must remain inside form");
  assert.deepEqual(
    gptModeHit.node.options.map((o: Node) => [o.value, o.text.content]),
    EXPECTED_G5_TABLE.codex,
  );
  assert.equal(gptModeHit.node.initial_option, "full-access", "must pre-select GPT recommended mode");

  // Negative/boundary: unauthorized caller cannot switch provider
  const denied = await f.setup.action({
    operatorOpenId: "intruder",
    chatId: "private-dm",
    messageId: msgId,
    value: gptPmHit.node.behaviors[0].value,
    option: encodeProviderModel("terminal-claude", "claude-sonnet-4"),
  });
  assert.equal(denied.toast?.type, "error");
  assert.equal(denied.card, undefined);
  assert.equal(f.sent.length, 1);
  assert.equal(f.getRegisterCalls(), 0);
});

test("P026-G6-03 草稿里有名字「小助手」时，表单外无 formValue 换厂商：名字保留", async t => {
  const f = await createSetupFixture(t);
  await f.setup.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const initialCard = f.sent[0]!.card;
  const msgId = f.sent[0]!.messageId;

  // Put "小助手" into persisted draft (e.g., via prior echoed form state)
  const createBtn0 = findOneWithAncestors(initialCard, n => n.tag === "button" && n.form_action_type === "submit")!.node;
  const formId = createBtn0.behaviors[0].value.formId as string;
  // Trigger a mismatch echo on GPT + accept-edits so "小助手" enters draft naturally
  const mismatch = await f.setup.action({
    operatorOpenId: "owner",
    chatId: "private-dm",
    messageId: msgId,
    value: createBtn0.behaviors[0].value,
    formValue: {
      role: "小助手",
      providerModel: encodeProviderModel("codex", "gpt-5.4"),
      modeId: "accept-edits",
    },
  });
  assert.equal(mismatch.card?.type, "raw");
  const echoedCard = mismatch.card.data as Node;
  assert.equal(findOneWithAncestors(echoedCard, n => n.tag === "input" && n.name === "role")?.node.default_value, "小助手");

  // Switch provider outside form WITHOUT formValue: GPT -> Gemini -> Terminal Claude
  const pm1 = findOneWithAncestors(echoedCard, n => n.tag === "select_static" && n.name === "providerModel")!.node;
  const toGemini = await f.setup.action({
    operatorOpenId: "owner",
    chatId: "private-dm",
    messageId: msgId,
    value: pm1.behaviors[0].value,
    option: encodeProviderModel("antigravity", "gemini-4-hydrogen"),
  });
  assert.equal(toGemini.card?.type, "raw");
  const geminiCard = toGemini.card.data as Node;
  assert.equal(findOneWithAncestors(geminiCard, n => n.tag === "input" && n.name === "role")?.node.default_value, "小助手");
  assert.equal(f.store.get().wizardForms?.[formId]?.draft.role, "小助手");

  const pm2 = findOneWithAncestors(geminiCard, n => n.tag === "select_static" && n.name === "providerModel")!.node;
  const toClaude = await f.setup.action({
    operatorOpenId: "owner",
    chatId: "private-dm",
    messageId: msgId,
    value: pm2.behaviors[0].value,
    option: encodeProviderModel("terminal-claude", "claude-sonnet-4"),
  });
  assert.equal(toClaude.card?.type, "raw");
  const claudeCard = toClaude.card.data as Node;
  assert.equal(findOneWithAncestors(claudeCard, n => n.tag === "input" && n.name === "role")?.node.default_value, "小助手");
  assert.deepEqual(
    findOneWithAncestors(claudeCard, n => n.tag === "select_static" && n.name === "modeId")!.node.options.map((o: Node) => [o.value, o.text.content]),
    EXPECTED_G5_TABLE["terminal-claude"],
  );
  assert.equal(f.sent.length, 1);
});

test("P026-G6-04 提交 GPT + accept-edits（名字「小助手」）：0 次建会话/注册，原地回显 GPT 权限列表，保留名字「小助手」，弹指定 toast", async t => {
  const f = await createSetupFixture(t);
  await f.setup.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const initialCard = f.sent[0]!.card;
  const msgId = f.sent[0]!.messageId;

  // Switch outside-form to GPT first
  const pm0 = findOneWithAncestors(initialCard, n => n.tag === "select_static" && n.name === "providerModel")!.node;
  const switched = await f.setup.action({
    operatorOpenId: "owner",
    chatId: "private-dm",
    messageId: msgId,
    value: pm0.behaviors[0].value,
    option: encodeProviderModel("codex", "gpt-5.4"),
  });
  const gptCard = switched.card!.data as Node;
  const createBtn = findOneWithAncestors(gptCard, n => n.tag === "button" && n.form_action_type === "submit")!.node;

  // Submit mismatched modeId (accept-edits belongs to Gemini, not GPT)
  const res = await f.setup.action({
    operatorOpenId: "owner",
    chatId: "private-dm",
    messageId: msgId,
    value: createBtn.behaviors[0].value,
    formValue: { role: "小助手", modeId: "accept-edits" },
  });

  // Zero side effects: no bot/operation/registration/session created, no new card sent
  assert.equal(Object.keys(f.store.get().operations).length, 0, "must NOT create any operation");
  assert.equal(f.getRegisterCalls(), 0, "must NOT call registerApp");
  assert.equal(f.getSessionCreateCalls(), 0, "must NOT create any session");
  assert.equal(f.sent.length, 1, "must NOT send a new card");

  // Exact toast wording
  assert.equal(res.toast?.type, "error");
  assert.equal(res.toast?.content, "GPT 没有这一档，请重新选操作权限");

  // In-place re-rendered card (NOT restart/invalid card), preserving name and showing GPT's G5 list
  assert.equal(res.card?.type, "raw");
  const nextCard = res.card.data as Node;
  assert.equal(JSON.stringify(nextCard).includes('"direction":"restart"'), false, "must NOT fall back to fail()/restart card");
  assert.equal(findOneWithAncestors(nextCard, n => n.tag === "input" && n.name === "role")?.node.default_value, "小助手");
  const modeSelect = findOneWithAncestors(nextCard, n => n.tag === "select_static" && n.name === "modeId")!.node;
  assert.deepEqual(
    modeSelect.options.map((o: Node) => [o.value, o.text.content]),
    EXPECTED_G5_TABLE.codex,
  );
  assert.equal(modeSelect.initial_option, "full-access");

  // Boundary: also verify Gemini and Terminal Claude display names on mismatch toast
  const pmNext = findOneWithAncestors(nextCard, n => n.tag === "select_static" && n.name === "providerModel")!.node;
  const toClaude = await f.setup.action({
    operatorOpenId: "owner",
    chatId: "private-dm",
    messageId: msgId,
    value: pmNext.behaviors[0].value,
    option: encodeProviderModel("terminal-claude", "claude-sonnet-4"),
  });
  const claudeBtn = findOneWithAncestors(toClaude.card!.data, n => n.tag === "button" && n.form_action_type === "submit")!.node;
  const claudeMismatch = await f.setup.action({
    operatorOpenId: "owner",
    chatId: "private-dm",
    messageId: msgId,
    value: claudeBtn.behaviors[0].value,
    formValue: { role: "小助手", modeId: "accept-edits" },
  });
  assert.equal(claudeMismatch.toast?.content, "终端 Claude 没有这一档，请重新选操作权限");
  assert.equal(findOneWithAncestors(claudeMismatch.card!.data, n => n.tag === "input" && n.name === "role")?.node.default_value, "小助手");

  const pmClaude = findOneWithAncestors(claudeMismatch.card!.data, n => n.tag === "select_static" && n.name === "providerModel")!.node;
  const toGemini = await f.setup.action({
    operatorOpenId: "owner",
    chatId: "private-dm",
    messageId: msgId,
    value: pmClaude.behaviors[0].value,
    option: encodeProviderModel("antigravity", "gemini-4-hydrogen"),
  });
  const geminiBtn = findOneWithAncestors(toGemini.card!.data, n => n.tag === "button" && n.form_action_type === "submit")!.node;
  const geminiMismatch = await f.setup.action({
    operatorOpenId: "owner",
    chatId: "private-dm",
    messageId: msgId,
    value: geminiBtn.behaviors[0].value,
    formValue: { role: "小助手", modeId: "auto-review" },
  });
  assert.equal(geminiMismatch.toast?.content, "Gemini 没有这一档，请重新选操作权限");
  assert.equal(f.getRegisterCalls(), 0);
  assert.equal(Object.keys(f.store.get().operations).length, 0);

  // Also verify unlisted mode (codex read-only) is rejected with the same in-place re-selection
  const pmGemini = findOneWithAncestors(geminiMismatch.card!.data, n => n.tag === "select_static" && n.name === "providerModel")!.node;
  const backToGpt = await f.setup.action({
    operatorOpenId: "owner",
    chatId: "private-dm",
    messageId: msgId,
    value: pmGemini.behaviors[0].value,
    option: encodeProviderModel("codex", "gpt-5.4"),
  });
  const gptBtn2 = findOneWithAncestors(backToGpt.card!.data, n => n.tag === "button" && n.form_action_type === "submit")!.node;
  const unlistedMismatch = await f.setup.action({
    operatorOpenId: "owner",
    chatId: "private-dm",
    messageId: msgId,
    value: gptBtn2.behaviors[0].value,
    formValue: { role: "小助手", modeId: "read-only" },
  });
  assert.equal(unlistedMismatch.toast?.content, "GPT 没有这一档，请重新选操作权限");
  assert.equal(f.getRegisterCalls(), 0);
  assert.equal(Object.keys(f.store.get().operations).length, 0);

  // English locale mismatch toast
  const fEn = await createSetupFixture(t, { locale: "en" });
  await fEn.setup.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const enBtn = findOneWithAncestors(fEn.sent[0]!.card, n => n.tag === "button" && n.form_action_type === "submit")!.node;
  const enMismatch = await fEn.setup.action({
    operatorOpenId: "owner",
    chatId: "private-dm",
    messageId: fEn.sent[0]!.messageId,
    value: enBtn.behaviors[0].value,
    formValue: { role: "Helper", providerModel: encodeProviderModel("codex", "gpt-5.4"), modeId: "accept-edits" },
  });
  assert.equal(enMismatch.toast?.type, "error");
  assert.match(enMismatch.toast?.content ?? "", /GPT.*permission/i);
  assert.doesNotMatch(enMismatch.toast?.content ?? "", /[\u4e00-\u9fff]/);
  assert.equal(findOneWithAncestors(enMismatch.card?.data, n => n.tag === "input" && n.name === "role")?.node.default_value, "Helper");
});

test("P026-G6-05 提交 GPT + full-access：正常创建（回归）", async t => {
  const f = await createSetupFixture(t);
  await f.setup.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const initialCard = f.sent[0]!.card;
  const msgId = f.sent[0]!.messageId;

  const pm0 = findOneWithAncestors(initialCard, n => n.tag === "select_static" && n.name === "providerModel")!.node;
  const switched = await f.setup.action({
    operatorOpenId: "owner",
    chatId: "private-dm",
    messageId: msgId,
    value: pm0.behaviors[0].value,
    option: encodeProviderModel("codex", "gpt-5.4"),
  });
  const gptCard = switched.card!.data as Node;
  const createBtn = findOneWithAncestors(gptCard, n => n.tag === "button" && n.form_action_type === "submit")!.node;

  // Real new-card submit: formValue has ONLY role + modeId (providerModel is outside form)
  const submitRes = await f.setup.action({
    operatorOpenId: "owner",
    chatId: "private-dm",
    messageId: msgId,
    value: createBtn.behaviors[0].value,
    formValue: { role: "小助手", modeId: "full-access" },
  });
  assert.equal(submitRes.card?.type, "raw");
  assert.match(allTexts(submitRes.card.data).join("\n"), /正在创建…/);

  await waitUntil(() => Object.values(f.store.get().operations).some(o => o.phase === "awaiting_confirmation"), "operation accepted and awaiting confirmation");
  const op = Object.values(f.store.get().operations)[0]!;
  assert.equal(op.name, "小助手");
  assert.equal(op.provider, "codex");
  assert.equal(op.model, "gpt-5.4");
  assert.equal(op.modeId, "full-access");
  assert.equal(f.getRegisterCalls(), 1);
  assert.equal(f.sent.length, 1);
});

test("P026-G6-06 050b1536 格式旧卡（providerModel 在表单里）：provider 和 mode 对得上，正常创建", async t => {
  const f = await createSetupFixture(t);
  await f.setup.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const initialCard = f.sent[0]!.card;
  const msgId = f.sent[0]!.messageId;
  const createBtn = findOneWithAncestors(initialCard, n => n.tag === "button" && n.form_action_type === "submit")!.node;

  // 050b1536 old card: initial draft was Gemini, user changed in-form providerModel to GPT and kept full-access
  const oldCardValue = {
    action: "new_bot_submit",
    formId: createBtn.behaviors[0].value.formId,
    revision: 0,
    direction: "create",
    draft: { provider: "antigravity", model: "gemini-4-hydrogen", modeId: "full-access" },
  };
  const res = await f.setup.action({
    operatorOpenId: "owner",
    chatId: "private-dm",
    messageId: msgId,
    value: oldCardValue,
    formValue: {
      role: "旧卡正常Bot",
      providerModel: encodeProviderModel("codex", "gpt-5.4"),
      modeId: "full-access",
    },
  });
  assert.equal(res.card?.type, "raw");
  assert.match(allTexts(res.card.data).join("\n"), /正在创建…/);

  await waitUntil(() => Object.values(f.store.get().operations).some(o => o.phase === "awaiting_confirmation"), "old card matching submission must create normally");
  const op = Object.values(f.store.get().operations)[0]!;
  assert.equal(op.name, "旧卡正常Bot");
  assert.equal(op.provider, "codex");
  assert.equal(op.model, "gpt-5.4");
  assert.equal(op.modeId, "full-access");
  assert.equal(f.getRegisterCalls(), 1);
  assert.equal(f.sent.length, 1);
});

test("P026-G6-07 050b1536 格式旧卡（providerModel 在表单里）：provider 和 mode 对不上，走 G6-04 行为不报错，重选后可正常创建", async t => {
  const f = await createSetupFixture(t);
  await f.setup.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const initialCard = f.sent[0]!.card;
  const msgId = f.sent[0]!.messageId;
  const createBtn = findOneWithAncestors(initialCard, n => n.tag === "button" && n.form_action_type === "submit")!.node;

  // 050b1536 old card: user changed in-form providerModel from Gemini to GPT while modeId stayed accept-edits
  const oldCardValue = {
    action: "new_bot_submit",
    formId: createBtn.behaviors[0].value.formId,
    revision: 0,
    direction: "create",
    draft: { provider: "antigravity", model: "gemini-4-hydrogen", modeId: "full-access" },
  };
  const res = await f.setup.action({
    operatorOpenId: "owner",
    chatId: "private-dm",
    messageId: msgId,
    value: oldCardValue,
    formValue: {
      role: "小助手",
      providerModel: encodeProviderModel("codex", "gpt-5.4"),
      modeId: "accept-edits",
    },
  });

  assert.equal(Object.keys(f.store.get().operations).length, 0);
  assert.equal(f.getRegisterCalls(), 0);
  assert.equal(f.sent.length, 1);
  assert.equal(res.toast?.type, "error");
  assert.equal(res.toast?.content, "GPT 没有这一档，请重新选操作权限");
  assert.equal(res.card?.type, "raw");

  const reRendered = res.card.data as Node;
  assert.equal(JSON.stringify(reRendered).includes('"direction":"restart"'), false);
  const pmHit = findOneWithAncestors(reRendered, n => n.tag === "select_static" && n.name === "providerModel")!;
  assert.equal(pmHit.ancestors.some(a => a.tag === "form"), false, "re-rendered card upgrades layout with providerModel outside form");
  assert.equal(pmHit.node.initial_option, encodeProviderModel("codex", "gpt-5.4"));
  assert.equal(findOneWithAncestors(reRendered, n => n.tag === "input" && n.name === "role")?.node.default_value, "小助手");
  const modeHit = findOneWithAncestors(reRendered, n => n.tag === "select_static" && n.name === "modeId")!;
  assert.deepEqual(
    modeHit.node.options.map((o: Node) => [o.value, o.text.content]),
    EXPECTED_G5_TABLE.codex,
  );
  assert.equal(modeHit.node.initial_option, "full-access");

  // User re-selects a valid GPT mode and submits on the SAME card -> succeeds
  const nextCreateBtn = findOneWithAncestors(reRendered, n => n.tag === "button" && n.form_action_type === "submit")!.node;
  const followUp = await f.setup.action({
    operatorOpenId: "owner",
    chatId: "private-dm",
    messageId: msgId,
    value: nextCreateBtn.behaviors[0].value,
    formValue: { role: "小助手", modeId: "auto-review" },
  });
  assert.equal(followUp.card?.type, "raw");
  assert.match(allTexts(followUp.card.data).join("\n"), /正在创建…/);
  await waitUntil(() => Object.values(f.store.get().operations).some(o => o.phase === "awaiting_confirmation"), "follow-up create must succeed");
  const op = Object.values(f.store.get().operations)[0]!;
  assert.equal(op.name, "小助手");
  assert.equal(op.provider, "codex");
  assert.equal(op.modeId, "auto-review");
  assert.equal(f.getRegisterCalls(), 1);
});

test("P026-G6-08 灰字说明：中文含「先选模型，再填名字」，英文同义", () => {
  const snapshot = createWizardSnapshot(THREE_PROVIDERS_CATALOG, {
    version: 1,
    directories: [],
    autoCreateRoot: "D:\\Bots",
  });

  const zhCard = setupWizardCard({
    locale: "zh-CN",
    formId: "form-g6-08-zh",
    revision: 0,
    snapshot,
    draft: {},
  });
  const zhTexts = allTexts(zhCard).join("\n");
  assert.ok(zhCN.b6ProviderModelDesc.includes("先选模型，再填名字"), `zhCN.b6ProviderModelDesc must contain 先选模型，再填名字, got: ${zhCN.b6ProviderModelDesc}`);
  assert.ok(zhTexts.includes("先选模型，再填名字"), `zh card must render 先选模型，再填名字, got:\n${zhTexts}`);

  const enCard = setupWizardCard({
    locale: "en",
    formId: "form-g6-08-en",
    revision: 0,
    snapshot,
    draft: {},
  });
  const enTexts = allTexts(enCard).join("\n");
  assert.match(en.b6ProviderModelDesc, /model.*before.*name|choose.*model.*first/i, `en.b6ProviderModelDesc must advise selecting model before name, got: ${en.b6ProviderModelDesc}`);
  assert.doesNotMatch(en.b6ProviderModelDesc, /[\u4e00-\u9fff]/, "en.b6ProviderModelDesc must contain no CJK");
  assert.ok(enTexts.includes(en.b6ProviderModelDesc), "en card must render en.b6ProviderModelDesc");
});
