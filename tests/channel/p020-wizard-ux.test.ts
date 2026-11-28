import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as cards from "../../server/bots/setup-cards.ts";
import { createManagerMenu, createSetupService } from "../../server/bots/manager-menu.ts";
import { FeishuChannel } from "../../server/channel/feishu/feishu-channel.ts";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";
import { createWizardSnapshot, decodeProviderModel, encodeProviderModel as encodePM } from "../../shared/provision.ts";
import { FakeLark, wireCardAction } from "../fakes/fake-lark.ts";
import { waitUntil } from "../helpers/wait.ts";

const cardsApi = cards as Record<string, any>;
const verifiedAt = "2026-01-01T00:00:00Z";

const richCatalog = [
  {
    provider: "codex",
    label: "Codex",
    enabled: true,
    status: "ready",
    modes: [
      { id: "auto", label: "Default Permissions" },
      { id: "full-access", label: "Full Access" },
    ],
    models: [
      {
        id: "gpt-5",
        label: "GPT-5",
        isDefault: true,
        thinkingOptions: [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" },
        ],
        defaultThinkingOptionId: "medium",
      },
    ],
  },
  {
    provider: "antigravity",
    label: "Antigravity",
    enabled: true,
    status: "ready",
    modes: [
      { id: "auto", label: "Ask" },
      { id: "full-access", label: "Full access" },
    ],
    models: [
      {
        id: "gemini-4-neon",
        label: "Gemini 4 Neon",
        isDefault: false,
        thinkingOptions: [
          { id: "low", label: "Low" },
          { id: "high", label: "High" },
        ],
        defaultThinkingOptionId: "high",
      },
      {
        id: "gemini-4-hydrogen",
        label: "Gemini 4 Hydrogen",
        isDefault: true,
        thinkingOptions: [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" },
          { id: "max", label: "Max" },
        ],
        defaultThinkingOptionId: "high",
      },
    ],
  },
  {
    provider: "grok",
    label: "Grok",
    enabled: true,
    status: "available",
    modes: [],
    models: [{ id: "grok-3", label: "Grok 3", isDefault: false, thinkingOptions: [], defaultThinkingOptionId: null }],
  },
];

function collectNodes(node: unknown, out: Record<string, unknown>[] = []): Record<string, unknown>[] {
  if (Array.isArray(node)) {
    for (const item of node) collectNodes(item, out);
  } else if (node && typeof node === "object") {
    const rec = node as Record<string, unknown>;
    if (typeof rec.tag === "string") out.push(rec);
    for (const val of Object.values(rec)) collectNodes(val, out);
  }
  return out;
}

function isWizardCard(card: unknown): boolean {
  const nodes = collectNodes(card);
  return nodes.some(n => n.tag === "form" && n.name === "new_bot_form");
}

function isPromptCard(card: unknown): boolean {
  const json = JSON.stringify(card);
  return json.includes("new_bot_prompt");
}

function findButtons(card: unknown): Record<string, any>[] {
  return collectNodes(card).filter(n => n.tag === "button");
}

function findColumnSets(card: unknown): Record<string, any>[] {
  return collectNodes(card).filter(n => n.tag === "column_set");
}

function encodeProviderModel(provider: string, model: string): string {
  return JSON.stringify([provider, model]);
}

async function createMenuFixture(
  t: { after(fn: () => Promise<void> | void): void },
  opts: {
    locale?: "zh-CN" | "en";
    catalogFn?: () => Promise<unknown>;
    startFn?: (id: string) => Promise<void>;
    cancelFn?: (input: any) => Promise<void>;
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "p020-"));
  const store = new BotOperationsStore({ root });
  await store.load();
  let seq = 0;
  let now = 1_000_000;
  let verified = verifiedAt;
  const sent: { owner: string; card: any; messageId: string }[] = [];
  const updated: { messageId: string; card: any }[] = [];
  const started: string[] = [];
  const cancelled: any[] = [];
  const wizard = createManagerMenu({
    appId: "cli_manager",
    locale: opts.locale ?? "zh-CN",
    store,
    now: () => now,
    identity: () => (verified ? { appId: "cli_manager", openId: "owner", verifiedAt: verified } : null),
    config: async () => ({
      directories: {
        version: 1,
        directories: [{ key: "work", name: "工作区", path: "C:\\secret-work" }],
        autoCreateRoot: "C:\\secret-auto-root",
      },
    }),
    catalog: opts.catalogFn ?? (async () => richCatalog),
    send: async (owner, card) => {
      const messageId = `msg-${sent.length + 1}`;
      sent.push({ owner, card, messageId });
      return { messageId, chatId: "private" };
    },
    update: async (messageId, card) => {
      updated.push({ messageId, card });
    },
    start: async id => {
      started.push(id);
      await opts.startFn?.(id);
    },
    cancel: async input => {
      cancelled.push(input);
      await opts.cancelFn?.(input);
    },
    randomId: () => `id-${++seq}`,
  });
  t.after(async () => {
    await wizard.stop();
    await store.close();
    await rm(root, { recursive: true, force: true });
  });
  return {
    root,
    store,
    wizard,
    sent,
    updated,
    started,
    cancelled,
    getNow: () => now,
    setNow: (v: number) => { now = v; },
    setVerified: (v: string) => { verified = v; },
  };
}

test("P020-01 two-step wizard card has Chinese labels/descriptions, merged provider·model, Chinese options, recommendations, same-row buttons, and summary", () => {
  const snapshot = createWizardSnapshot(richCatalog, {
    version: 1,
    directories: [{ key: "work", name: "项目目录", path: "C:\\secret-path" }],
    autoCreateRoot: "C:\\secret-root",
  });

  const step1 = cardsApi.setupWizardCard({
    locale: "zh-CN",
    formId: "form-1",
    revision: 0,
    step: 1,
    snapshot,
    draft: {},
  });
  assert.equal(step1.schema, "2.0");
  assert.equal(step1.header.title.content, "新建机器人");
  assert.match(step1.header.subtitle.content, /第\s*1\s*\/\s*2\s*步/);
  const step1Json = JSON.stringify(step1);
  assert.doesNotMatch(step1Json, /secret-path|secret-root/);
  // P024：名字输入框放回第 1 步；不再选工作目录，一律建在自动新建目录下。
  assert.match(step1Json, /在飞书里显示的名字/);
  assert.doesNotMatch(step1Json, /工作目录|名字和头像在后面打开的飞书页面里设置/);

  const step1Nodes = collectNodes(step1);
  const roleInput = step1Nodes.find(n => n.tag === "input" && n.name === "role") as any;
  const dirSelect = step1Nodes.find(n => n.tag === "select_static" && n.name === "directoryKey") as any;
  const pmSelect = step1Nodes.find(n => n.tag === "select_static" && n.name === "providerModel") as any;
  assert.ok(roleInput, "Step 1 must have role input");
  assert.equal(roleInput.required, true);
  assert.equal(dirSelect, undefined, "P024: Step 1 has no directoryKey select");
  assert.ok(pmSelect, "Step 1 must have merged providerModel select_static");
  assert.equal(step1Nodes.some(n => n.tag === "select_static" && n.name === "provider"), false);

  const recommendedPm = pmSelect.options.find((o: any) => o.value === encodeProviderModel("antigravity", "gemini-4-hydrogen"));
  assert.ok(recommendedPm, "Merged select must contain Antigravity + Gemini 4 Hydrogen");
  assert.match(recommendedPm.text.content, /Antigravity.*Gemini 4 Hydrogen.*推荐/);
  assert.equal(pmSelect.initial_option, recommendedPm.value);

  assert.equal(pmSelect.options.filter((o: any) => /推荐/.test(o.text.content)).length, 1);

  const step2 = cardsApi.setupWizardCard({
    locale: "zh-CN",
    formId: "form-1",
    revision: 1,
    step: 2,
    snapshot,
    draft: {
      role: "测试小助",
      directoryKey: "work",
      provider: "antigravity",
      model: "gemini-4-hydrogen",
    },
  });
  assert.equal(step2.schema, "2.0");
  assert.match(step2.header.subtitle.content, /第\s*2\s*\/\s*2\s*步/);
  const step2Nodes = collectNodes(step2);
  const thinking = step2Nodes.find(n => n.tag === "select_static" && n.name === "thinkingOptionId") as any;
  const mode = step2Nodes.find(n => n.tag === "select_static" && n.name === "modeId") as any;
  assert.ok(thinking, "Step 2 must have thinkingOptionId select_static");
  assert.ok(mode, "Step 2 must have modeId select_static");

  assert.equal(thinking.initial_option, "high");
  assert.deepEqual(
    thinking.options.map((o: any) => [o.value, o.text.content]),
    [
      ["low", "低"],
      ["medium", "中"],
      ["high", "高（推荐）"],
      ["max", "最高"],
    ],
  );
  assert.equal(thinking.options.filter((o: any) => /推荐/.test(o.text.content)).length, 1);

  assert.equal(mode.initial_option, "full-access");
  const modeAuto = mode.options.find((o: any) => o.value === "auto");
  const modeOpen = mode.options.find((o: any) => o.value === "full-access");
  assert.equal(modeAuto.text.content, "每步先问我 · 会发确认卡");
  assert.equal(modeOpen.text.content, "直接执行 · 不用问我（推荐）");
  assert.equal(mode.options.filter((o: any) => /推荐/.test(o.text.content)).length, 1);

  const step2Json = JSON.stringify(step2);
  assert.doesNotMatch(step2Json, /）（|\)\(/, "Must not stack adjacent parentheses in labels");
  assert.match(step2Json, /已填写/);
  // 第 1 步摘要：顶部「标签 | 值」两栏，只有名字、模型两行（P024 起没有目录），不含第 2 步的选项。
  const formElements = (step2.body.elements[0] as any).elements as any[];
  const summaryRows = formElements.slice(0, formElements.findIndex(e => e.tag === "hr")).filter(e => e.tag === "column_set");
  const summary = summaryRows.map(row => row.columns.map((c: any) => c.elements[0].text.content));
  // P023：创建前名字只是预填，注明可在飞书页面里修改。
  assert.deepEqual(summary, [["名字", "测试小助（可在飞书页面里修改）"], ["模型", "Antigravity · Gemini 4 Hydrogen"]]);
  assert.doesNotMatch(JSON.stringify(summary), /思考强度|操作权限|推荐|可在上方/);
  assert.doesNotMatch(step2Json, /secret-path|secret-root/);

  // English mode wording also avoids stacked parentheses and summary excludes Step 2 controls
  const step2En = cardsApi.setupWizardCard({
    locale: "en",
    formId: "form-1",
    revision: 1,
    step: 2,
    snapshot,
    draft: { role: "DevBot", directoryKey: "work", provider: "antigravity", model: "gemini-4-hydrogen" },
  });
  const step2EnJson = JSON.stringify(step2En);
  assert.doesNotMatch(step2EnJson, /\)\s*\(/, "English options must not stack parentheses");
  assert.match(step2EnJson, /Ask me first · sends approval cards/);
  assert.match(step2EnJson, /Just do it · no approvals \(Recommended\)/);
  assert.match(step2EnJson, /Your choices/);
  const summaryEn = collectNodes(step2En).find(n => n.tag === "div" && typeof (n.text as any)?.content === "string" && (n.text as any).content.includes("DevBot")) as any;
  assert.doesNotMatch(summaryEn.text.content, /Thinking|Permission|Recommended|adjustable/);

  const step2BtnRow = findColumnSets(step2).find(cs => cs.columns?.some((c: any) => c.elements?.some((e: any) => e.tag === "button")));
  assert.ok(step2BtnRow, "Step 2 buttons must be placed in a column_set row");
  assert.equal(step2BtnRow!.flex_mode, "none");
  assert.equal(step2BtnRow!.columns.length, 2);
  const rowButtons = step2BtnRow!.columns.flatMap((c: any) => c.elements);
  assert.deepEqual(rowButtons.map((b: any) => [b.name, b.type]), [["back", "default"], ["next", "primary_filled"]]);
  assert.equal(rowButtons[0].text.content, "上一步");
  assert.equal(rowButtons[1].text.content, "创建机器人");

  // Boundary: provider without thinkingOptions or modes (Grok) still renders Step 2 summary + buttons row
  const grokStep2 = cardsApi.setupWizardCard({
    locale: "zh-CN",
    formId: "form-1",
    revision: 1,
    step: 2,
    snapshot,
    draft: { role: "GrokBot", directoryKey: "__auto__", provider: "grok", model: "grok-3" },
  });
  const grokJson = JSON.stringify(grokStep2);
  assert.match(grokJson, /GrokBot/);
  assert.doesNotMatch(grokJson, /自动新建/, "P024: no folder in the summary");
  assert.match(grokJson, /Grok.*Grok 3/);
  assert.equal(findButtons(grokStep2).length, 2);
});

test("P020-02 incomplete bot creation blocks second wizard form and sends prompt card; terminal phases allow new form", async t => {
  const f = await createMenuFixture(t);
  await f.wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  assert.equal(f.sent.length, 1);
  assert.equal(isWizardCard(f.sent[0].card), true);

  // Clicking again at Step 1 (no name yet) sends prompt card with "未命名"
  await f.wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  assert.equal(f.sent.length, 2);
  assert.equal(isWizardCard(f.sent[1].card), false);
  assert.equal(isPromptCard(f.sent[1].card), true);
  assert.match(JSON.stringify(f.sent[1].card), /「未命名」上次没有建完/);
  const promptBtns = findButtons(f.sent[1].card);
  assert.deepEqual(promptBtns.map(b => b.text.content), ["继续填写", "放弃重来"]);
  assert.equal(findColumnSets(f.sent[1].card).length, 1, "Prompt buttons must be in one row");

  // Advance Step 1 -> Step 2 with name "测试小助"
  const step1FormId = findButtons(f.sent[0].card)[0].behaviors[0].value.formId;
  await f.wizard.action({
    operatorOpenId: "owner",
    chatId: "private",
    messageId: f.sent[0].messageId,
    value: { action: "new_bot_submit", formId: step1FormId, revision: 0, direction: "next" },
    formValue: { role: "测试小助", directoryKey: "work", providerModel: encodeProviderModel("antigravity", "gemini-4-hydrogen") },
  });
  await f.wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  assert.equal(f.sent.length, 3);
  assert.equal(isWizardCard(f.sent[2].card), false);
  assert.match(JSON.stringify(f.sent[2].card), /「测试小助」上次没有建完/);

  // Close form and test active operation vs terminal operations in bot-operations
  await f.store.update(d => {
    if (d.wizardForms?.[step1FormId]) d.wizardForms[step1FormId].closed = true;
    d.operations["op-active"] = {
      id: "op-active",
      managerAppId: "cli_manager",
      managerOwnerOpenId: "owner",
      managerVerifiedAt: verifiedAt,
      formMessageId: "msg-old",
      formChatId: "private",
      phase: "awaiting_confirmation",
      name: "运行中Bot",
      description: "",
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      cwd: f.root,
    };
  });
  await f.wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  assert.equal(f.sent.length, 4);
  assert.equal(isWizardCard(f.sent[3].card), false);
  assert.match(JSON.stringify(f.sent[3].card), /「运行中Bot」上次没有建完/);

  // Terminal phases (complete, cancelled, expired) do NOT block a new wizard form
  for (const phase of ["complete", "cancelled", "expired"] as const) {
    await f.store.update(d => {
      d.operations["op-active"].phase = phase;
      for (const form of Object.values(d.wizardForms ?? {})) form.closed = true;
    });
    const beforeCount = f.sent.length;
    await f.wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
    assert.equal(f.sent.length, beforeCount + 1);
    assert.equal(isWizardCard(f.sent.at(-1)!.card), true, `phase=${phase} must allow new wizard form`);
  }
});

test("P020-03 Continue button resumes at original step with preserved draft across restarts", async t => {
  const f = await createMenuFixture(t);
  await f.wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const formId = findButtons(f.sent[0].card)[0].behaviors[0].value.formId;

  // Move to Step 2 with user selections
  await f.wizard.action({
    operatorOpenId: "owner",
    chatId: "private",
    messageId: f.sent[0].messageId,
    value: { action: "new_bot_submit", formId, revision: 0, direction: "next" },
    formValue: { role: "研发小助", directoryKey: "work", providerModel: encodeProviderModel("antigravity", "gemini-4-hydrogen") },
  });

  // Trigger prompt card
  await f.wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const promptCard = f.sent[1];
  assert.equal(isPromptCard(promptCard.card), true);
  const resumeBtn = findButtons(promptCard.card).find(b => b.name === "resume")!;

  // Simulate plugin restart before clicking Continue
  await f.wizard.stop();
  const reopened = new BotOperationsStore({ root: f.root });
  await reopened.load();
  const restartedSent: any[] = [];
  const restarted = createManagerMenu({
    appId: "cli_manager",
    locale: "zh-CN",
    store: reopened,
    now: f.getNow,
    identity: () => ({ appId: "cli_manager", openId: "owner", verifiedAt }),
    config: async () => ({
      directories: {
        version: 1,
        directories: [{ key: "work", name: "工作区", path: "C:\\secret-work" }],
        autoCreateRoot: "C:\\secret-auto-root",
      },
    }),
    catalog: async () => richCatalog,
    send: async (owner, card) => { restartedSent.push({ owner, card }); return { messageId: "msg-r", chatId: "private" }; },
    update: async () => {},
    start: async () => {},
    cancel: async () => {},
  });
  t.after(async () => { await restarted.stop(); await reopened.close(); });

  const resumed = await restarted.action({
    operatorOpenId: "owner",
    chatId: "private",
    messageId: promptCard.messageId,
    value: resumeBtn.behaviors[0].value,
  });
  assert.equal(resumed.card?.type, "raw");
  assert.match(JSON.stringify(resumed.card?.data), /第\s*2\s*\/\s*2\s*步/);
  assert.match(JSON.stringify(resumed.card?.data), /研发小助/);
  assert.doesNotMatch(JSON.stringify(resumed.card?.data), /工作区/, "P024: no folder in the summary");
  assert.match(JSON.stringify(resumed.card?.data), /Antigravity.*Gemini 4 Hydrogen/);
  assert.equal(Object.values(reopened.get().wizardForms ?? {}).filter(x => !x.closed).length, 1);

  // Old form card message must now be stale and reject with toast "这张表单已失效"
  const oldClick = await restarted.action({
    operatorOpenId: "owner",
    chatId: "private",
    messageId: f.sent[0].messageId,
    value: { action: "new_bot_submit", formId, revision: 1, direction: "next" },
    formValue: { thinkingOptionId: "high", modeId: "full-access" },
  });
  assert.equal(oldClick.toast?.type, "error");
  assert.equal(oldClick.toast?.content, "这张表单已失效");
  assert.equal(Object.keys(reopened.get().operations).length, 0);

  // Also test going Back to Step 1, clicking menu, and resuming Step 1 with filled draft preserved
  const backRes = await restarted.action({
    operatorOpenId: "owner",
    chatId: "private",
    messageId: promptCard.messageId,
    value: { action: "new_bot_submit", formId, revision: 2, direction: "back" },
  });
  assert.match(JSON.stringify(backRes.card?.data), /第\s*1\s*\/\s*2\s*步/);
  await restarted.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const prompt2 = restartedSent.at(-1)!;
  const resumeBtn2 = findButtons(prompt2.card).find(b => b.name === "resume")!;
  const resumedStep1 = await restarted.action({
    operatorOpenId: "owner",
    chatId: "private",
    messageId: "msg-r",
    value: resumeBtn2.behaviors[0].value,
  });
  assert.match(JSON.stringify(resumedStep1.card?.data), /第\s*1\s*\/\s*2\s*步/);
  const nodes1 = collectNodes(resumedStep1.card?.data);
  // P024：名字输入框带回之前填的名字；没有目录下拉。
  assert.equal((nodes1.find(n => n.tag === "input" && n.name === "role") as any).default_value, "研发小助");
  assert.equal(nodes1.some(n => n.tag === "select_static" && n.name === "directoryKey"), false);
  assert.equal(
    (nodes1.find(n => n.tag === "select_static" && n.name === "providerModel") as any).initial_option,
    encodeProviderModel("antigravity", "gemini-4-hydrogen"),
  );
});

test("P020-04 Abandon and restart closes old wizard form or cancels awaiting operation and opens fresh Step 1", async t => {
  // Part A: Abandoning an in-progress wizard form
  const f = await createMenuFixture(t);
  await f.wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const oldFormId = findButtons(f.sent[0].card)[0].behaviors[0].value.formId;
  await f.wizard.action({
    operatorOpenId: "owner",
    chatId: "private",
    messageId: f.sent[0].messageId,
    value: { action: "new_bot_submit", formId: oldFormId, revision: 0, direction: "next" },
    formValue: { role: "旧机器人", directoryKey: "work", providerModel: encodeProviderModel("codex", "gpt-5") },
  });
  await f.wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const prompt1 = f.sent[1];
  const abandonBtn = findButtons(prompt1.card).find(b => b.name === "abandon")!;
  const restarted = await f.wizard.action({
    operatorOpenId: "owner",
    chatId: "private",
    messageId: prompt1.messageId,
    value: abandonBtn.behaviors[0].value,
  });
  assert.equal(restarted.card?.type, "raw");
  assert.match(JSON.stringify(restarted.card?.data), /第\s*1\s*\/\s*2\s*步/);
  const roleInput = collectNodes(restarted.card?.data).find(n => n.tag === "input" && n.name === "role") as any;
  assert.equal(roleInput.default_value, undefined, "Fresh form must not carry abandoned draft");
  assert.equal(f.store.get().wizardForms?.[oldFormId]?.closed, true);

  // Clicking old abandoned form gives "这张表单已失效"
  const staleRes = await f.wizard.action({
    operatorOpenId: "owner",
    chatId: "private",
    messageId: f.sent[0].messageId,
    value: { action: "new_bot_submit", formId: oldFormId, revision: 1, direction: "next" },
    formValue: { thinkingOptionId: "medium", modeId: "full-access" },
  });
  assert.equal(staleRes.toast?.type, "error");
  assert.equal(staleRes.toast?.content, "这张表单已失效");
  assert.equal(Object.keys(f.store.get().operations).length, 0);

  // Part B: Abandoning an awaiting_confirmation operation via createSetupService
  const rootB = await mkdtemp(join(tmpdir(), "p020-abandon-op-"));
  const storeB = new BotOperationsStore({ root: rootB });
  await storeB.load();
  const sentB: any[] = [];
  const patchedB: any[] = [];
  let seqB = 0;
  let registerCalls = 0;
  const setup = await createSetupService({
    appId: "cli_manager",
    locale: "zh-CN",
    store: storeB,
    identity: () => ({ appId: "cli_manager", openId: "owner", verifiedAt }),
    config: async () => ({ directories: { version: 1, directories: [{ key: "work", name: "工作区", path: rootB }], autoCreateRoot: rootB } }),
    catalog: async () => richCatalog,
    send: async (_owner, card) => {
      const messageId = `b-msg-${sentB.length + 1}`;
      sentB.push({ card, messageId });
      return { messageId, chatId: "private" };
    },
    update: async (messageId, card) => { patchedB.push({ messageId, card }); },
    secrets: () => ({ read: async () => null, write: async () => {} }),
    registerApp: async opts => {
      registerCalls++;
      await opts.onQRCodeReady({ url: `https://example.test/confirm/${registerCalls}`, expireIn: 300 });
      return await new Promise((_, reject) => {
        opts.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    },
    randomId: () => `op-b-${++seqB}`,
    sweepIntervalMs: 60_000,
  });
  t.after(async () => {
    await setup.stop();
    await storeB.close();
    await rm(rootB, { recursive: true, force: true });
  });

  await setup.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const formIdB1 = findButtons(sentB[0].card)[0].behaviors[0].value.formId;
  await setup.action({
    operatorOpenId: "owner",
    chatId: "private",
    messageId: sentB[0].messageId,
    value: { action: "new_bot_submit", formId: formIdB1, revision: 0, direction: "next" },
    formValue: { role: "第一只", directoryKey: "work", providerModel: encodeProviderModel("antigravity", "gemini-4-hydrogen") },
  });
  await setup.action({
    operatorOpenId: "owner",
    chatId: "private",
    messageId: sentB[0].messageId,
    value: { action: "new_bot_submit", formId: formIdB1, revision: 1, direction: "next" },
    formValue: { thinkingOptionId: "high", modeId: "full-access" },
  });
  await waitUntil(() => Object.values(storeB.get().operations).some(o => o.phase === "awaiting_confirmation" && o.confirmationMessageId), "first op awaiting confirmation");
  const firstOp = Object.values(storeB.get().operations)[0];

  await setup.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const promptB = sentB.find(s => isPromptCard(s.card))!;
  assert.ok(promptB, "Must send prompt card when operation is awaiting_confirmation");
  const abandonB = findButtons(promptB.card).find(b => b.name === "abandon")!;
  const resAbandon = await setup.action({
    operatorOpenId: "owner",
    chatId: "private",
    messageId: promptB.messageId,
    value: abandonB.behaviors[0].value,
  });
  assert.equal(resAbandon.card?.type, "raw");
  assert.match(JSON.stringify(resAbandon.card?.data), /第\s*1\s*\/\s*2\s*步/);
  await waitUntil(() => storeB.get().operations[firstOp.id]?.phase === "cancelled", "first op cancelled after abandon");
  assert.ok(patchedB.some(p => p.messageId === firstOp.confirmationMessageId), "confirmation card withdrawn");

  // Part C (reverse/boundary): operation that already has appId/CREDENTIAL_SAVE_UNKNOWN cannot be abandoned
  await storeB.update(d => {
    d.operations["op-locked"] = {
      id: "op-locked",
      managerAppId: "cli_manager",
      managerOwnerOpenId: "owner",
      managerVerifiedAt: verifiedAt,
      formMessageId: "m-lock",
      formChatId: "private",
      phase: "needs_reconciliation",
      errorCode: "CREDENTIAL_SAVE_UNKNOWN",
      appId: "cli_0000000000000099",
      name: "已建应用待核对",
      description: "",
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      cwd: rootB,
    };
    for (const wf of Object.values(d.wizardForms ?? {})) wf.closed = true;
  });
  const beforeSent = sentB.length;
  await setup.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const lockedPrompt = sentB.slice(beforeSent).find(s => isPromptCard(s.card))!;
  assert.ok(lockedPrompt, "Locked active operation triggers prompt card");
  const abandonLocked = findButtons(lockedPrompt.card).find(b => b.name === "abandon")!;
  const lockedRes = await setup.action({
    operatorOpenId: "owner",
    chatId: "private",
    messageId: lockedPrompt.messageId,
    value: abandonLocked.behaviors[0].value,
  });
  assert.equal(lockedRes.toast?.type, "error");
  assert.equal(storeB.get().operations["op-locked"].phase, "needs_reconciliation");
  assert.equal(Object.values(storeB.get().wizardForms ?? {}).filter(w => !w.closed).length, 0);
});

test("P020-05 double-tapping menu rapidly produces at most one active wizard form", async t => {
  const gate = Promise.withResolvers<void>();
  let catalogCalls = 0;
  const f = await createMenuFixture(t, {
    catalogFn: async () => {
      catalogCalls++;
      if (catalogCalls === 1) await gate.promise;
      return richCatalog;
    },
  });

  const first = f.wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const second = f.wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  gate.resolve();
  await Promise.all([first, second]);

  const wizardCards = f.sent.filter(s => isWizardCard(s.card));
  assert.equal(wizardCards.length, 1, "Rapid double tap must produce strictly 1 wizard form card");
  const openForms = Object.values(f.store.get().wizardForms ?? {}).filter(form => !form.closed);
  assert.equal(openForms.length, 1, "Store must hold strictly 1 open wizard form");
});

test("P020-06 stale, expired, closed, or already-used cards show toast '这张表单已失效' and never create a second bot", async t => {
  const f = await createMenuFixture(t);
  await f.wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const formId = findButtons(f.sent[0].card)[0].behaviors[0].value.formId;

  // Advance to step 2 (revision becomes 1)
  await f.wizard.action({
    operatorOpenId: "owner",
    chatId: "private",
    messageId: f.sent[0].messageId,
    value: { action: "new_bot_submit", formId, revision: 0, direction: "next" },
    formValue: { role: "BotA", directoryKey: "work", providerModel: encodeProviderModel("antigravity", "gemini-4-hydrogen") },
  });

  // Stale revision click
  const staleRev = await f.wizard.action({
    operatorOpenId: "owner",
    chatId: "private",
    messageId: f.sent[0].messageId,
    value: { action: "new_bot_submit", formId, revision: 0, direction: "next" },
    formValue: { role: "BotB", directoryKey: "work", providerModel: encodeProviderModel("antigravity", "gemini-4-hydrogen") },
  });
  assert.equal(staleRev.toast?.type, "error");
  assert.equal(staleRev.toast?.content, "这张表单已失效");

  // Unknown formId click
  const unknownForm = await f.wizard.action({
    operatorOpenId: "owner",
    chatId: "private",
    messageId: f.sent[0].messageId,
    value: { action: "new_bot_submit", formId: "missing-form", revision: 0, direction: "next" },
    formValue: {},
  });
  assert.equal(unknownForm.toast?.type, "error");
  assert.equal(unknownForm.toast?.content, "这张表单已失效");

  // Prompt card used twice
  await f.wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const promptMsg = f.sent[1];
  const resumeBtn = findButtons(promptMsg.card).find(b => b.name === "resume")!;
  await f.wizard.action({
    operatorOpenId: "owner",
    chatId: "private",
    messageId: promptMsg.messageId,
    value: resumeBtn.behaviors[0].value,
  });
  const secondPromptClick = await f.wizard.action({
    operatorOpenId: "owner",
    chatId: "private",
    messageId: promptMsg.messageId,
    value: resumeBtn.behaviors[0].value,
  });
  assert.equal(secondPromptClick.toast?.type, "error");
  assert.equal(secondPromptClick.toast?.content, "这张表单已失效");

  // Expired form click
  f.setNow(f.getNow() + 31 * 60_000);
  const expiredRes = await f.wizard.action({
    operatorOpenId: "owner",
    chatId: "private",
    messageId: promptMsg.messageId,
    value: { action: "new_bot_submit", formId, revision: 2, direction: "next" },
    formValue: { thinkingOptionId: "high", modeId: "full-access" },
  });
  assert.equal(expiredRes.toast?.type, "error");
  assert.equal(expiredRes.toast?.content, "这张表单已失效");
  assert.equal(Object.keys(f.store.get().operations).length, 0);
});

test("P020-07 FeishuChannel + 2-step completion saves exact internal provider, model, thinkingOptionId, and modeId", async t => {
  const root = await mkdtemp(join(tmpdir(), "p020-e2e-"));
  const store = new BotOperationsStore({ root });
  await store.load();
  const appId = "cli_0000000000000001";
  const fake = new FakeLark();
  const channel = new FeishuChannel({ appId, appSecret: "secret" }, fake.deps);
  const sent: any[] = [];
  let seq = 0;
  const lateResult = Promise.withResolvers<any>();
  lateResult.promise.catch(() => {});
  const setup = await createSetupService({
    appId,
    locale: "zh-CN",
    store,
    identity: () => ({ appId, openId: "owner", verifiedAt }),
    config: async () => ({ directories: { version: 1, directories: [{ key: "work", name: "工作区", path: root }], autoCreateRoot: root } }),
    catalog: async () => richCatalog,
    send: async (_owner, card) => {
      const messageId = `e2e-${sent.length + 1}`;
      sent.push({ card, messageId });
      return { messageId, chatId: "private" };
    },
    update: async () => {},
    secrets: () => ({ read: async () => null, write: async () => {} }),
    registerApp: async opts => {
      await opts.onQRCodeReady({ url: "https://example.test/confirm", expireIn: 120 });
      opts.signal?.addEventListener("abort", () => lateResult.reject(new Error("aborted")), { once: true });
      return lateResult.promise;
    },
    randomId: () => `e2e-${++seq}`,
    sweepIntervalMs: 60_000,
  });
  t.after(async () => {
    lateResult.reject(new Error("test cleanup"));
    await setup.stop();
    await channel.stop();
    await store.close();
    await rm(root, { recursive: true, force: true });
  });

  await channel.start(async () => {}, undefined, undefined, action => setup.action(action), undefined, event => setup.menu(event), appId);
  await setup.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const formId = findButtons(sent[0].card)[0].behaviors[0].value.formId;

  // Step 1 -> Step 2 via real dispatcher
  const rawStep1 = wireCardAction(
    { action: "new_bot_submit", formId, revision: 0, direction: "next" },
    { openId: "owner", chatId: "private", messageId: sent[0].messageId, eventId: "evt-1" },
  );
  (rawStep1.header as any).app_id = appId;
  (rawStep1.event.action as any).form_value = {
    role: "氢助手",
    directoryKey: "work",
    providerModel: encodeProviderModel("antigravity", "gemini-4-hydrogen"),
  };
  const step2Res = await fake.invoke(rawStep1) as any;
  assert.equal(step2Res.card?.type, "raw");

  // Trigger prompt card and resume via real dispatcher (verifies FeishuChannel allows new_bot_prompt!)
  await setup.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const promptCard = sent.find(s => isPromptCard(s.card))!;
  const resumeBtn = findButtons(promptCard.card).find(b => b.name === "resume")!;
  const rawResume = wireCardAction(resumeBtn.behaviors[0].value, {
    openId: "owner",
    chatId: "private",
    messageId: promptCard.messageId,
    eventId: "evt-resume",
  });
  (rawResume.header as any).app_id = appId;
  const resumedCard = await fake.invoke(rawResume) as any;
  assert.equal(resumedCard.card?.type, "raw");

  const createBtn = findButtons(resumedCard.card.data).find(b => b.name === "next")!;
  const rawCreate = wireCardAction(createBtn.behaviors[0].value, {
    openId: "owner",
    chatId: "private",
    messageId: promptCard.messageId,
    eventId: "evt-2",
  });
  (rawCreate.header as any).app_id = appId;
  (rawCreate.event.action as any).form_value = { thinkingOptionId: "high", modeId: "full-access" };
  const createRes = await fake.invoke(rawCreate) as any;
  assert.equal(createRes.toast?.type, "info");

  await waitUntil(() => Object.keys(store.get().operations).length === 1, "operation created");
  const op = Object.values(store.get().operations)[0];
  assert.equal(op.name, "氢助手");
  assert.equal(op.provider, "antigravity");
  assert.equal(op.model, "gemini-4-hydrogen");
  assert.equal(op.thinkingOptionId, "high");
  assert.equal(op.modeId, "full-access");
});

test("P020-RW1-Major1 (REPRO-1A/1B/1C): stale prompt abandon rejects completed/closed target and re-checks other incomplete ops", async t => {
  // REPRO-1A: prompt1 -> form1 whose op1 became complete while op-active-2 is connecting
  const fA = await createMenuFixture(t);
  await fA.wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  await fA.wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const form1 = Object.values(fA.store.get().wizardForms ?? {})[0];
  const prompt1 = fA.sent.find(s => isPromptCard(s.card))!;
  const abandon1 = findButtons(prompt1.card).find(b => b.name === "abandon")!;
  await fA.store.update(d => {
    d.operations[form1.operationId] = {
      id: form1.operationId,
      managerAppId: "cli_manager",
      managerOwnerOpenId: "owner",
      managerVerifiedAt: verifiedAt,
      formMessageId: form1.messageId,
      formChatId: "private",
      phase: "complete",
      name: "已建完",
      description: "",
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      cwd: fA.root,
    };
    d.operations["op-active-2"] = {
      id: "op-active-2",
      managerAppId: "cli_manager",
      managerOwnerOpenId: "owner",
      managerVerifiedAt: verifiedAt,
      formMessageId: "m-active-2",
      formChatId: "private",
      phase: "connecting",
      appId: "cli_0000000000000088",
      name: "第二只进行中",
      description: "",
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      cwd: fA.root,
    };
  });
  const res1A = await fA.wizard.action({
    operatorOpenId: "owner",
    chatId: "private",
    messageId: prompt1.messageId,
    value: abandon1.behaviors[0].value,
  });
  assert.equal(res1A.toast?.type, "error", "completed target prompt must reject abandon");
  assert.equal(res1A.toast?.content, "这张表单已失效");
  assert.equal(isWizardCard(res1A.card?.data), false, "REPRO-1A must not open a new wizard form");
  assert.equal(fA.store.get().operations["op-active-2"]?.phase, "connecting");
  assert.equal(
    Object.values(fA.store.get().wizardForms ?? {}).filter(w => !w.closed && !fA.store.get().operations[w.operationId]).length,
    0,
  );

  // REPRO-1B: prompt2 targets op-awaiting which later became complete
  const fB = await createMenuFixture(t);
  await fB.store.update(d => {
    d.operations["op-awaiting"] = {
      id: "op-awaiting",
      managerAppId: "cli_manager",
      managerOwnerOpenId: "owner",
      managerVerifiedAt: verifiedAt,
      formMessageId: "m-op",
      formChatId: "private",
      confirmationMessageId: "c-op",
      phase: "awaiting_confirmation",
      name: "待确认",
      description: "",
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      cwd: fB.root,
    };
  });
  await fB.wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const prompt2 = fB.sent.find(s => isPromptCard(s.card))!;
  const abandon2 = findButtons(prompt2.card).find(b => b.name === "abandon")!;
  await fB.store.update(d => { d.operations["op-awaiting"].phase = "complete"; });
  const res1B = await fB.wizard.action({
    operatorOpenId: "owner",
    chatId: "private",
    messageId: prompt2.messageId,
    value: abandon2.behaviors[0].value,
  });
  assert.equal(res1B.toast?.type, "error");
  assert.equal(res1B.toast?.content, "这张表单已失效");
  assert.equal(isWizardCard(res1B.card?.data), false, "REPRO-1B must not open a new wizard form");
  assert.equal(Object.values(fB.store.get().wizardForms ?? {}).filter(w => !w.closed).length, 0);

  // REPRO-1C: prompt points to live draft form1, while op-other appears before createFreshFormOnPrompt opens new form
  const snapGate = Promise.withResolvers<void>();
  let callsC = 0;
  const fC = await createMenuFixture(t, {
    catalogFn: async () => {
      callsC++;
      if (callsC === 2) await snapGate.promise;
      return richCatalog;
    },
  });
  await fC.wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  await fC.wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const promptC = fC.sent.find(s => isPromptCard(s.card))!;
  const abandonC = findButtons(promptC.card).find(b => b.name === "abandon")!;
  const pendingAbandon = fC.wizard.action({
    operatorOpenId: "owner",
    chatId: "private",
    messageId: promptC.messageId,
    value: abandonC.behaviors[0].value,
  });
  await waitUntil(() => callsC >= 2, "entered snapshot inside createFreshFormOnPrompt");
  await fC.store.update(d => {
    d.operations["op-other"] = {
      id: "op-other",
      managerAppId: "cli_manager",
      managerOwnerOpenId: "owner",
      managerVerifiedAt: verifiedAt,
      formMessageId: "m-other",
      formChatId: "private",
      phase: "connecting",
      appId: "cli_0000000000000077",
      name: "并发第二只",
      description: "",
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      cwd: fC.root,
    };
  });
  snapGate.resolve();
  const res1C = await pendingAbandon;
  assert.equal(isWizardCard(res1C.card?.data), false, "Must not open new wizard form when another op is incomplete");
  assert.equal(isPromptCard(res1C.card?.data), true, "Must show incomplete prompt card for the other operation");
  assert.match(JSON.stringify(res1C.card?.data), /并发第二只/);
  assert.equal(Object.values(fC.store.get().wizardForms ?? {}).filter(w => !w.closed).length, 0);
});

test("P020-RW1-Major2: abandon blocks fresh form unless cancelled without appId and converts phase-race / withdraw errors to toast", async t => {
  // Case 2a: registerApp ignores abort past 800ms -> stays needs_reconciliation -> must not open new form
  const rootA = await mkdtemp(join(tmpdir(), "p020-rw1-m2a-"));
  const storeA = new BotOperationsStore({ root: rootA });
  await storeA.load();
  const sentA: any[] = [];
  let seqA = 0;
  const slowGateA = Promise.withResolvers<any>();
  slowGateA.promise.catch(() => {});
  const setupA = await createSetupService({
    appId: "cli_manager",
    locale: "zh-CN",
    store: storeA,
    identity: () => ({ appId: "cli_manager", openId: "owner", verifiedAt }),
    config: async () => ({ directories: { version: 1, directories: [{ key: "work", name: "工作区", path: rootA }], autoCreateRoot: rootA } }),
    catalog: async () => richCatalog,
    send: async (_owner, card) => {
      const messageId = `m2a-${sentA.length + 1}`;
      sentA.push({ card, messageId });
      return { messageId, chatId: "private" };
    },
    update: async () => {},
    secrets: () => ({ read: async () => null, write: async () => {} }),
    registerApp: async opts => {
      await opts.onQRCodeReady({ url: "https://example.test/m2a", expireIn: 120 });
      return slowGateA.promise;
    },
    randomId: () => `m2a-${++seqA}`,
    sweepIntervalMs: 60_000,
  });
  t.after(async () => {
    slowGateA.reject(new Error("cleanup"));
    await setupA.stop();
    await storeA.close();
    await rm(rootA, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  await setupA.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const fIdA = findButtons(sentA[0].card)[0].behaviors[0].value.formId;
  await setupA.action({
    operatorOpenId: "owner", chatId: "private", messageId: sentA[0].messageId,
    value: { action: "new_bot_submit", formId: fIdA, revision: 0, direction: "next" },
    formValue: { role: "超时只", directoryKey: "work", providerModel: encodeProviderModel("antigravity", "gemini-4-hydrogen") },
  });
  await setupA.action({
    operatorOpenId: "owner", chatId: "private", messageId: sentA[0].messageId,
    value: { action: "new_bot_submit", formId: fIdA, revision: 1, direction: "next" },
    formValue: { thinkingOptionId: "high", modeId: "full-access" },
  });
  await waitUntil(() => Object.values(storeA.get().operations).some(o => o.phase === "awaiting_confirmation" && o.confirmationMessageId), "opA awaiting");
  await setupA.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const promptA = sentA.find(s => isPromptCard(s.card))!;
  const res2A = await setupA.action({
    operatorOpenId: "owner", chatId: "private", messageId: promptA.messageId,
    value: findButtons(promptA.card).find(b => b.name === "abandon")!.behaviors[0].value,
  });
  assert.equal(res2A.toast?.type, "error");
  assert.match(res2A.toast?.content ?? "", /收尾|稍后再试/);
  assert.equal(isWizardCard(res2A.card?.data), false, "Must NOT open new form while old op is still finishing");
  assert.equal(Object.keys(storeA.get().wizardForms ?? {}).length, 1, "Only original submitted form may exist; no fresh form created");

  // Case 2b: registerApp resolves appId during abort race -> stays needs_reconciliation with appId -> blocked with active toast
  const rootB = await mkdtemp(join(tmpdir(), "p020-rw1-m2b-"));
  const storeB = new BotOperationsStore({ root: rootB });
  await storeB.load();
  const sentB: any[] = [];
  let seqB = 0;
  const setupB = await createSetupService({
    appId: "cli_manager",
    locale: "zh-CN",
    store: storeB,
    identity: () => ({ appId: "cli_manager", openId: "owner", verifiedAt }),
    config: async () => ({ directories: { version: 1, directories: [{ key: "work", name: "工作区", path: rootB }], autoCreateRoot: rootB } }),
    catalog: async () => richCatalog,
    send: async (_owner, card) => {
      const messageId = `m2b-${sentB.length + 1}`;
      sentB.push({ card, messageId });
      return { messageId, chatId: "private" };
    },
    update: async () => {},
    secrets: () => ({ read: async () => null, write: async () => {} }),
    registerApp: async opts => {
      await opts.onQRCodeReady({ url: "https://example.test/m2b", expireIn: 120 });
      return await new Promise(resolve => {
        opts.signal?.addEventListener("abort", () => resolve({
          client_id: "cli_0000000000000123",
          client_secret: "sec-123",
          user_info: { open_id: "owner" },
        }), { once: true });
      });
    },
    randomId: () => `m2b-${++seqB}`,
    sweepIntervalMs: 60_000,
  });
  t.after(async () => {
    await setupB.stop();
    await storeB.close();
    await rm(rootB, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  await setupB.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const fIdB = findButtons(sentB[0].card)[0].behaviors[0].value.formId;
  await setupB.action({
    operatorOpenId: "owner", chatId: "private", messageId: sentB[0].messageId,
    value: { action: "new_bot_submit", formId: fIdB, revision: 0, direction: "next" },
    formValue: { role: "抢先确认", directoryKey: "work", providerModel: encodeProviderModel("antigravity", "gemini-4-hydrogen") },
  });
  await setupB.action({
    operatorOpenId: "owner", chatId: "private", messageId: sentB[0].messageId,
    value: { action: "new_bot_submit", formId: fIdB, revision: 1, direction: "next" },
    formValue: { thinkingOptionId: "high", modeId: "full-access" },
  });
  await waitUntil(() => Object.values(storeB.get().operations).some(o => o.phase === "awaiting_confirmation" && o.confirmationMessageId), "opB awaiting");
  await setupB.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const promptB = sentB.find(s => isPromptCard(s.card))!;
  const res2B = await setupB.action({
    operatorOpenId: "owner", chatId: "private", messageId: promptB.messageId,
    value: findButtons(promptB.card).find(b => b.name === "abandon")!.behaviors[0].value,
  });
  assert.equal(res2B.toast?.type, "error");
  assert.equal(isWizardCard(res2B.card?.data), false, "Must NOT open new form when appId was assigned during abort race");
  const opB = Object.values(storeB.get().operations)[0];
  assert.equal(opB.appId, "cli_0000000000000123");

  // Case 2c: withdraw card patch failure or phase-race error must convert to error toast, never unhandled rejection
  const rootC = await mkdtemp(join(tmpdir(), "p020-rw1-m2c-"));
  const storeC = new BotOperationsStore({ root: rootC });
  await storeC.load();
  const sentC: any[] = [];
  let seqC = 0;
  const setupC = await createSetupService({
    appId: "cli_manager",
    locale: "zh-CN",
    store: storeC,
    identity: () => ({ appId: "cli_manager", openId: "owner", verifiedAt }),
    config: async () => ({ directories: { version: 1, directories: [{ key: "work", name: "工作区", path: rootC }], autoCreateRoot: rootC } }),
    catalog: async () => richCatalog,
    send: async (_owner, card) => {
      const messageId = `m2c-${sentC.length + 1}`;
      sentC.push({ card, messageId });
      return { messageId, chatId: "private" };
    },
    update: async () => { throw new Error("network patch error"); },
    secrets: () => ({ read: async () => null, write: async () => {} }),
    registerApp: async opts => {
      await opts.onQRCodeReady({ url: "https://example.test/m2c", expireIn: 120 });
      return await new Promise((_, reject) => {
        opts.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    },
    randomId: () => `m2c-${++seqC}`,
    sweepIntervalMs: 60_000,
  });
  t.after(async () => {
    await setupC.stop();
    await storeC.close();
    await rm(rootC, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  await setupC.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const fIdC = findButtons(sentC[0].card)[0].behaviors[0].value.formId;
  await setupC.action({
    operatorOpenId: "owner", chatId: "private", messageId: sentC[0].messageId,
    value: { action: "new_bot_submit", formId: fIdC, revision: 0, direction: "next" },
    formValue: { role: "撤卡异常", directoryKey: "work", providerModel: encodeProviderModel("antigravity", "gemini-4-hydrogen") },
  });
  await setupC.action({
    operatorOpenId: "owner", chatId: "private", messageId: sentC[0].messageId,
    value: { action: "new_bot_submit", formId: fIdC, revision: 1, direction: "next" },
    formValue: { thinkingOptionId: "high", modeId: "full-access" },
  });
  await waitUntil(() => Object.values(storeC.get().operations).some(o => o.phase === "awaiting_confirmation" && o.confirmationMessageId), "opC awaiting");
  await setupC.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const promptC = sentC.find(s => isPromptCard(s.card))!;
  const res2C = await setupC.action({
    operatorOpenId: "owner", chatId: "private", messageId: promptC.messageId,
    value: findButtons(promptC.card).find(b => b.name === "abandon")!.behaviors[0].value,
  });
  assert.equal(res2C.toast?.type, "error", "withdraw failure must return error toast instead of throwing");
  assert.ok((res2C.toast?.content ?? "").length > 0);
  assert.equal(isWizardCard(res2C.card?.data), false, "withdraw failure must not open new wizard form");

  // Case 2d: phase-race error thrown inside ProvisionRegistration.abandon converts to active error toast
  const rootD = await mkdtemp(join(tmpdir(), "p020-rw1-m2d-"));
  const storeD = new BotOperationsStore({ root: rootD });
  await storeD.load();
  await storeD.update(d => {
    d.operations["op-race"] = {
      id: "op-race", managerAppId: "cli_manager", managerOwnerOpenId: "owner", managerVerifiedAt: verifiedAt,
      formMessageId: "m-d", formChatId: "private", confirmationMessageId: "c-d",
      phase: "awaiting_confirmation", name: "竞态", description: "",
      provider: "antigravity", model: "gemini-4-hydrogen", cwd: rootD,
    };
  });
  const sentD: any[] = [];
  const menuD = createManagerMenu({
    appId: "cli_manager", locale: "zh-CN", store: storeD,
    identity: () => ({ appId: "cli_manager", openId: "owner", verifiedAt }),
    config: async () => ({ directories: { version: 1, directories: [{ key: "work", name: "工作区", path: rootD }], autoCreateRoot: rootD } }),
    catalog: async () => richCatalog,
    send: async (_o, card) => {
      const messageId = `m2d-${sentD.length + 1}`;
      sentD.push({ card, messageId });
      return { messageId, chatId: "private" };
    },
    update: async () => {},
    start: async () => {},
    cancel: async () => {},
    abandon: async () => { throw new Error("Operation cannot be abandoned"); },
    randomId: () => `m2d-id-${sentD.length + 1}`,
  });
  t.after(async () => { await menuD.stop(); await storeD.close(); await rm(rootD, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); });
  await menuD.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const promptD = sentD.find(s => isPromptCard(s.card))!;
  const res2D = await menuD.action({
    operatorOpenId: "owner", chatId: "private", messageId: promptD.messageId,
    value: findButtons(promptD.card).find(b => b.name === "abandon")!.behaviors[0].value,
  });
  assert.equal(res2D.toast?.type, "error");
  assert.match(res2D.toast?.content ?? "", /不能放弃/);
  assert.equal(isWizardCard(res2D.card?.data), false, "phase-race throw must not open new wizard form");
});

test("P020-RW1-Minor1: decodeProviderModel handles special chars and rejects malformed inputs (kills M6a)", () => {
  for (const model of ["gemini·4", 'm"q', "m\\s", "a:b", "x[0]", "org/sub", "Model · Name"]) {
    const encoded = encodePM("antigravity", model);
    assert.deepEqual(decodeProviderModel(encoded), { provider: "antigravity", model });
  }
  const malformed: unknown[] = [
    null,
    undefined,
    123,
    {},
    ["antigravity", "m"],
    "",
    "not-json",
    JSON.stringify("antigravity"),
    JSON.stringify(["antigravity"]),
    JSON.stringify(["antigravity", "m", "extra"]),
    JSON.stringify([123, "m"]),
    JSON.stringify(["antigravity", 123]),
    JSON.stringify(["", "m"]),
    JSON.stringify(["antigravity", ""]),
    JSON.stringify({ provider: "antigravity", model: "m" }),
  ];
  for (const bad of malformed) {
    assert.equal(decodeProviderModel(bad), null, `Expected null for malformed input: ${JSON.stringify(bad)}`);
  }
});

test("P020-RW1-Minor2: name replacement patterns like $& and $$ are not expanded in prompt/status cards", () => {
  const tricky = "Test$&Bot$$1$'!";
  for (const locale of ["zh-CN", "en"] as const) {
    const prompt = cardsApi.setupIncompletePromptCard({ locale, promptId: "p-1", name: tricky });
    const promptStr = JSON.stringify(prompt);
    assert.ok(promptStr.includes(tricky), `promptCard (${locale}) must preserve literal ${tricky}`);
    assert.ok(!promptStr.includes("{{name}}"), `promptCard (${locale}) must replace placeholder`);
    for (const kind of ["in_progress", "needs_attention"] as const) {
      const status = cardsApi.setupOperationStatusCard({ locale, name: tricky, kind });
      const statusStr = JSON.stringify(status);
      assert.ok(statusStr.includes(tricky), `statusCard (${locale}/${kind}) must preserve literal ${tricky}`);
      assert.ok(!statusStr.includes("{{name}}"), `statusCard (${locale}/${kind}) must replace placeholder`);
    }
  }
});
