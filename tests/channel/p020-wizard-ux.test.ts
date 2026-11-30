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
  const makeWizard = () => createManagerMenu({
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
  let wizard = makeWizard();
  const seedLegacyPrompt = async (targetKind: "form" | "operation", targetId: string) => {
    const promptId = `prompt-${++seq}`;
    const messageId = `prompt-msg-${seq}`;
    await store.update(d => {
      d.wizardPrompts ??= {};
      d.wizardPrompts[promptId] = {
        appId: "cli_manager", owner: "owner", verifiedAt, messageId, chatId: "private",
        expiresAt: now + 30 * 60_000, targetKind, targetId,
      };
    });
    await wizard.stop();
    wizard = makeWizard();
    return { promptId, messageId };
  };
  t.after(async () => {
    await wizard.stop();
    await store.close();
    await rm(root, { recursive: true, force: true });
  });
  return {
    root,
    store,
    get wizard() { return wizard; },
    seedLegacyPrompt,
    sent,
    updated,
    started,
    cancelled,
    getNow: () => now,
    setNow: (v: number) => { now = v; },
    setVerified: (v: string) => { verified = v; },
  };
}

test("P020-01 single-page wizard card has Chinese labels/descriptions, merged provider·model, G5 mode labels, recommendations, auto-dir note, and no secret path leaks", () => {
  const snapshot = createWizardSnapshot(richCatalog, {
    version: 1,
    directories: [{ key: "work", name: "项目目录", path: "C:\\secret-path" }],
    autoCreateRoot: "C:\\secret-root",
  });

  const formCard = cardsApi.setupWizardCard({
    locale: "zh-CN",
    formId: "form-1",
    revision: 0,
    step: 1,
    snapshot,
    draft: {},
  });
  assert.equal(formCard.schema, "2.0");
  assert.equal(formCard.header.title.content, "新建机器人");
  assert.equal(formCard.header.subtitle, undefined, "P026-G4: single-page form has no step subtitle");
  const formJson = JSON.stringify(formCard);
  assert.doesNotMatch(formJson, /secret-path|secret-root/);
  assert.match(formJson, /在飞书里显示的名字/);
  assert.match(formJson, /目录：自动新建/);
  assert.doesNotMatch(formJson, /名字和头像在后面打开的飞书页面里设置/);

  const formNodes = collectNodes(formCard);
  const roleInput = formNodes.find(n => n.tag === "input" && n.name === "role") as any;
  const dirSelect = formNodes.find(n => n.tag === "select_static" && n.name === "directoryKey") as any;
  const pmSelect = formNodes.find(n => n.tag === "select_static" && n.name === "providerModel") as any;
  const mode = formNodes.find(n => n.tag === "select_static" && n.name === "modeId") as any;
  assert.ok(roleInput, "Single form must have role input");
  assert.equal(roleInput.required, true);
  assert.equal(dirSelect, undefined, "P024: no directoryKey select");
  assert.ok(pmSelect, "Single form must have merged providerModel select_static");
  assert.ok(mode, "Single form must have modeId select_static");
  assert.equal(formNodes.some(n => n.tag === "select_static" && n.name === "provider"), false);

  const recommendedPm = pmSelect.options.find((o: any) => o.value === encodeProviderModel("antigravity", "gemini-4-hydrogen"));
  assert.ok(recommendedPm, "Merged select must contain Antigravity + Gemini 4 Hydrogen");
  assert.match(recommendedPm.text.content, /Antigravity.*Gemini 4 Hydrogen.*推荐/);
  assert.equal(pmSelect.initial_option, recommendedPm.value);
  assert.equal(pmSelect.options.filter((o: any) => /推荐/.test(o.text.content)).length, 1);

  assert.equal(mode.initial_option, "full-access");
  const modeAuto = mode.options.find((o: any) => o.value === "auto");
  const modeOpen = mode.options.find((o: any) => o.value === "full-access");
  assert.equal(modeAuto.text.content, "自动判断 · 有风险才问我");
  assert.equal(modeOpen.text.content, "直接执行 · 不用问我（推荐）");
  assert.equal(mode.options.filter((o: any) => /推荐/.test(o.text.content)).length, 1);
  assert.doesNotMatch(formJson, /）（|\)\(/, "Must not stack adjacent parentheses in labels");

  // English mode wording also avoids stacked parentheses
  const formEn = cardsApi.setupWizardCard({
    locale: "en",
    formId: "form-1",
    revision: 1,
    step: 1,
    snapshot,
    draft: { role: "DevBot", directoryKey: "__auto__", provider: "antigravity", model: "gemini-4-hydrogen" },
  });
  const formEnJson = JSON.stringify(formEn);
  assert.doesNotMatch(formEnJson, /\)\s*\(/, "English options must not stack parentheses");
  assert.match(formEnJson, /Auto-decide · ask on risky actions/);
  assert.match(formEnJson, /Just do it · no approvals \(Recommended\)/);

  const btnRow = findColumnSets(formCard).find(cs => cs.columns?.some((c: any) => c.elements?.some((e: any) => e.tag === "button")));
  assert.ok(btnRow, "Create button must be placed in a column_set row");
  assert.equal(btnRow!.flex_mode, "none");
  const rowButtons = btnRow!.columns.flatMap((c: any) => c.elements);
  assert.deepEqual(rowButtons.map((b: any) => [b.name, b.type]), [["create", "primary_filled"]]);
  assert.equal(rowButtons[0].text.content, "创建");

  // Boundary: provider without modes (Grok) still renders single form cleanly without modeId select
  const grokCard = cardsApi.setupWizardCard({
    locale: "zh-CN",
    formId: "form-1",
    revision: 1,
    step: 1,
    snapshot,
    draft: { role: "GrokBot", directoryKey: "__auto__", provider: "grok", model: "grok-3" },
  });
  const grokJson = JSON.stringify(grokCard);
  assert.match(grokJson, /GrokBot/);
  assert.match(grokJson, /Grok.*Grok 3/);
  assert.equal(collectNodes(grokCard).some(n => n.tag === "select_static" && n.name === "modeId"), false);
  assert.equal(findButtons(grokCard).length, 1);
});

test("P020-02 re-tapping new_bot sends a fresh single form and closes old form without sending prompt card; terminal phases allow new form", async t => {
  const f = await createMenuFixture(t);
  await f.wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  assert.equal(f.sent.length, 1);
  assert.equal(isWizardCard(f.sent[0].card), true);
  const firstFormId = findButtons(f.sent[0].card)[0].behaviors[0].value.formId;

  // Clicking again sends a fresh form card (NO prompt card!) and closes the old form
  await f.wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  assert.equal(f.sent.length, 2);
  assert.equal(isWizardCard(f.sent[1].card), true);
  assert.equal(isPromptCard(f.sent[1].card), false);
  assert.equal(f.store.get().wizardForms?.[firstFormId]?.closed, true);

  // Terminal phases (complete, cancelled, expired) allow new wizard form
  await f.store.update(d => {
    d.operations["op-active"] = {
      id: "op-active",
      managerAppId: "cli_manager",
      managerOwnerOpenId: "owner",
      managerVerifiedAt: verifiedAt,
      formMessageId: "msg-old",
      formChatId: "private",
      phase: "complete",
      name: "运行中Bot",
      description: "",
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      cwd: f.root,
    };
  });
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

test("P020-03 form draft survives provider switch and plugin restart; superseded old form returns '这张卡已过期'", async t => {
  const f = await createMenuFixture(t);
  await f.wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const pmSelect = collectNodes(f.sent[0].card).find(n => n.tag === "select_static" && n.name === "providerModel") as any;
  const switched = await f.wizard.action({
    operatorOpenId: "owner",
    chatId: "private",
    messageId: f.sent[0].messageId,
    value: pmSelect.behaviors[0].value,
    option: encodeProviderModel("codex", "gpt-5"),
    formValue: { role: "研发小助" },
  });
  assert.equal(switched.card?.type, "raw");
  const createBtn = findButtons(switched.card.data)[0];
  assert.equal(createBtn.behaviors[0].value.draft.role, "研发小助");

  // Simulate plugin restart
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

  // Open a newer form -> supersedes old form
  await restarted.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  assert.equal(restartedSent.length, 1);
  assert.equal(Object.values(reopened.get().wizardForms ?? {}).filter(x => !x.closed).length, 1);

  // Old form card message must now be stale and reject with toast "这张卡已过期"
  const oldClick = await restarted.action({
    operatorOpenId: "owner",
    chatId: "private",
    messageId: f.sent[0].messageId,
    value: createBtn.behaviors[0].value,
    formValue: { role: "研发小助", providerModel: encodeProviderModel("codex", "gpt-5"), modeId: "full-access" },
  });
  assert.equal(oldClick.toast?.type, "error");
  assert.equal(oldClick.toast?.content, "这张卡已过期");
  assert.equal(Object.keys(reopened.get().operations).length, 0);
});

test("P020-04 re-tapping new_bot supersedes old form; cancelling awaiting confirmation allows fresh creation; locked op with appId rejects legacy abandon", async t => {
  // Part A: Opening a new form supersedes old wizard form
  const f = await createMenuFixture(t);
  await f.wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const oldFormId = findButtons(f.sent[0].card)[0].behaviors[0].value.formId;
  await f.wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const roleInput = collectNodes(f.sent[1].card).find(n => n.tag === "input" && n.name === "role") as any;
  assert.equal(roleInput.default_value, undefined, "Fresh form must not carry superseded draft");
  assert.equal(f.store.get().wizardForms?.[oldFormId]?.closed, true);

  // Clicking old superseded form gives "这张卡已过期"
  const staleRes = await f.wizard.action({
    operatorOpenId: "owner",
    chatId: "private",
    messageId: f.sent[0].messageId,
    value: findButtons(f.sent[0].card)[0].behaviors[0].value,
    formValue: { role: "旧机器人", providerModel: encodeProviderModel("codex", "gpt-5"), modeId: "full-access" },
  });
  assert.equal(staleRes.toast?.type, "error");
  assert.equal(staleRes.toast?.content, "这张卡已过期");
  assert.equal(Object.keys(f.store.get().operations).length, 0);

  // Part B: Cancelling an awaiting_confirmation operation via createSetupService on the single card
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
  const createValB1 = findButtons(sentB[0].card)[0].behaviors[0].value;
  await setup.action({
    operatorOpenId: "owner",
    chatId: "private",
    messageId: sentB[0].messageId,
    value: createValB1,
    formValue: { role: "第一只", providerModel: encodeProviderModel("antigravity", "gemini-4-hydrogen"), modeId: "full-access" },
  });
  await waitUntil(() => Object.values(storeB.get().operations).some(o => o.phase === "awaiting_confirmation" && o.confirmationMessageId), "first op awaiting confirmation");
  const firstOp = Object.values(storeB.get().operations)[0];
  assert.equal(firstOp.confirmationMessageId, sentB[0].messageId, "single card reuses form messageId");

  const resCancel = await setup.action({
    operatorOpenId: "owner",
    chatId: "private",
    messageId: firstOp.confirmationMessageId!,
    value: { action: "new_bot_cancel", operationId: firstOp.id },
  });
  assert.equal(resCancel.card?.type, "raw");
  await waitUntil(() => storeB.get().operations[firstOp.id]?.phase === "cancelled", "first op cancelled");

  // Part C (reverse/boundary): legacy prompt abandon on operation that already has appId/CREDENTIAL_SAVE_UNKNOWN is rejected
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
    d.wizardPrompts = {
      "p-locked": {
        appId: "cli_manager", owner: "owner", verifiedAt, messageId: "m-prompt-lock", chatId: "private",
        expiresAt: Date.now() + 30 * 60_000, targetKind: "operation", targetId: "op-locked",
      },
    };
  });
  const setupReloaded = await createSetupService({
    appId: "cli_manager",
    locale: "zh-CN",
    store: storeB,
    identity: () => ({ appId: "cli_manager", openId: "owner", verifiedAt }),
    config: async () => ({ directories: { version: 1, directories: [{ key: "work", name: "工作区", path: rootB }], autoCreateRoot: rootB } }),
    catalog: async () => richCatalog,
    send: async (_owner, card) => ({ messageId: "unused", chatId: "private" }),
    update: async () => {},
    secrets: () => ({ read: async () => null, write: async () => {} }),
    registerApp: async () => { throw new Error("unexpected"); },
    sweepIntervalMs: 60_000,
  });
  t.after(() => setupReloaded.stop());
  const lockedRes = await setupReloaded.action({
    operatorOpenId: "owner",
    chatId: "private",
    messageId: "m-prompt-lock",
    value: { action: "new_bot_prompt", promptId: "p-locked", choice: "abandon" },
  });
  assert.equal(lockedRes.toast?.type, "error");
  assert.equal(storeB.get().operations["op-locked"].phase, "needs_reconciliation");
  assert.equal(Object.values(storeB.get().wizardForms ?? {}).filter(w => !w.closed).length, 0);
});

test("P020-05 double-tapping menu rapidly leaves at most one active wizard form", async t => {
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

  const openForms = Object.values(f.store.get().wizardForms ?? {}).filter(form => !form.closed);
  assert.equal(openForms.length, 1, "Store must hold strictly 1 open wizard form");
});

test("P020-06 stale, expired, closed, or already-used cards show toast '这张卡已过期' and never create a second bot", async t => {
  const f = await createMenuFixture(t);
  await f.wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const formId = findButtons(f.sent[0].card)[0].behaviors[0].value.formId;
  const pmSelect = collectNodes(f.sent[0].card).find(n => n.tag === "select_static" && n.name === "providerModel") as any;

  // Advance revision via provider switch (revision becomes 1)
  await f.wizard.action({
    operatorOpenId: "owner",
    chatId: "private",
    messageId: f.sent[0].messageId,
    value: pmSelect.behaviors[0].value,
    option: encodeProviderModel("antigravity", "gemini-4-hydrogen"),
    formValue: { role: "BotA" },
  });

  // Stale revision click
  const staleRev = await f.wizard.action({
    operatorOpenId: "owner",
    chatId: "private",
    messageId: f.sent[0].messageId,
    value: { action: "new_bot_submit", formId, revision: 0, direction: "create" },
    formValue: { role: "BotB", providerModel: encodeProviderModel("antigravity", "gemini-4-hydrogen"), modeId: "full-access" },
  });
  assert.equal(staleRev.toast?.type, "error");
  assert.equal(staleRev.toast?.content, "这张卡已过期");

  // Unknown formId click
  const unknownForm = await f.wizard.action({
    operatorOpenId: "owner",
    chatId: "private",
    messageId: f.sent[0].messageId,
    value: { action: "new_bot_submit", formId: "missing-form", revision: 0, direction: "create" },
    formValue: {},
  });
  assert.equal(unknownForm.toast?.type, "error");
  assert.equal(unknownForm.toast?.content, "这张卡已过期");

  // Superseded form click
  await f.wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const newFormMsg = f.sent[1];
  const newFormId = findButtons(newFormMsg.card)[0].behaviors[0].value.formId;
  const oldSupersededClick = await f.wizard.action({
    operatorOpenId: "owner",
    chatId: "private",
    messageId: f.sent[0].messageId,
    value: { action: "new_bot_submit", formId, revision: 1, direction: "create" },
    formValue: { role: "BotOld", providerModel: encodeProviderModel("antigravity", "gemini-4-hydrogen"), modeId: "full-access" },
  });
  assert.equal(oldSupersededClick.toast?.type, "error");
  assert.equal(oldSupersededClick.toast?.content, "这张卡已过期");

  // Expired form click
  f.setNow(f.getNow() + 31 * 60_000);
  const expiredRes = await f.wizard.action({
    operatorOpenId: "owner",
    chatId: "private",
    messageId: newFormMsg.messageId,
    value: { action: "new_bot_submit", formId: newFormId, revision: 0, direction: "create" },
    formValue: { role: "BotExp", providerModel: encodeProviderModel("antigravity", "gemini-4-hydrogen"), modeId: "full-access" },
  });
  assert.equal(expiredRes.toast?.type, "error");
  assert.equal(expiredRes.toast?.content, "这张卡已过期");
  assert.equal(Object.keys(f.store.get().operations).length, 0);
});

test("P020-07 FeishuChannel + single-form completion saves exact internal provider, model, auto thinkingOptionId, and modeId", async t => {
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
  const createBtn = findButtons(sent[0].card)[0];

  const rawCreate = wireCardAction(createBtn.behaviors[0].value, {
    openId: "owner",
    chatId: "private",
    messageId: sent[0].messageId,
    eventId: "evt-create",
  });
  (rawCreate.header as any).app_id = appId;
  (rawCreate.event.action as any).form_value = {
    role: "氢助手",
    providerModel: encodeProviderModel("antigravity", "gemini-4-hydrogen"),
    modeId: "full-access",
  };
  const createRes = await fake.invoke(rawCreate) as any;
  assert.equal(createRes.toast?.type, "info");
  assert.equal(createRes.card?.type, "raw");

  await waitUntil(() => Object.keys(store.get().operations).length === 1, "operation created");
  const op = Object.values(store.get().operations)[0];
  assert.equal(op.name, "氢助手");
  assert.equal(op.provider, "antigravity");
  assert.equal(op.model, "gemini-4-hydrogen");
  assert.equal(op.thinkingOptionId, "high");
  assert.equal(op.modeId, "full-access");
});

test("P020-RW1-Major1 (REPRO-1A/1B/1C): legacy stale prompt abandon rejects completed/closed target and re-checks other incomplete ops", async t => {
  // REPRO-1A: legacy prompt1 -> form1 whose op1 became complete while op-active-2 is connecting
  const fA = await createMenuFixture(t);
  await fA.wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const form1Id = Object.keys(fA.store.get().wizardForms ?? {})[0]!;
  const form1 = fA.store.get().wizardForms![form1Id]!;
  const prompt1 = await fA.seedLegacyPrompt("form", form1Id);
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
    value: { action: "new_bot_prompt", promptId: prompt1.promptId, choice: "abandon" },
  });
  assert.equal(res1A.toast?.type, "error", "completed target prompt must reject abandon");
  assert.equal(res1A.toast?.content, "这张卡已过期");
  assert.equal(isWizardCard(res1A.card?.data), false, "REPRO-1A must not open a new wizard form");
  assert.equal(fA.store.get().operations["op-active-2"]?.phase, "connecting");
  assert.equal(
    Object.values(fA.store.get().wizardForms ?? {}).filter(w => !w.closed && !fA.store.get().operations[w.operationId]).length,
    0,
  );

  // REPRO-1B: legacy prompt2 targets op-awaiting which later became complete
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
  const prompt2 = await fB.seedLegacyPrompt("operation", "op-awaiting");
  await fB.store.update(d => { d.operations["op-awaiting"].phase = "complete"; });
  const res1B = await fB.wizard.action({
    operatorOpenId: "owner",
    chatId: "private",
    messageId: prompt2.messageId,
    value: { action: "new_bot_prompt", promptId: prompt2.promptId, choice: "abandon" },
  });
  assert.equal(res1B.toast?.type, "error");
  assert.equal(res1B.toast?.content, "这张卡已过期");
  assert.equal(isWizardCard(res1B.card?.data), false, "REPRO-1B must not open a new wizard form");
  assert.equal(Object.values(fB.store.get().wizardForms ?? {}).filter(w => !w.closed).length, 0);

  // REPRO-1C: legacy prompt points to live draft form1, while op-other appears before createFreshFormOnPrompt opens new form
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
  const formCId = Object.keys(fC.store.get().wizardForms ?? {})[0]!;
  const promptC = await fC.seedLegacyPrompt("form", formCId);
  const pendingAbandon = fC.wizard.action({
    operatorOpenId: "owner",
    chatId: "private",
    messageId: promptC.messageId,
    value: { action: "new_bot_prompt", promptId: promptC.promptId, choice: "abandon" },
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

test("P020-RW1-Major2: legacy prompt abandon blocks fresh form unless cancelled without appId and converts phase-race / withdraw errors to toast", async t => {
  // Case 2a (restored from 0ab9ac7f via seeded legacy operation prompt):
  // registerApp ignores abort past 800ms -> stays needs_reconciliation -> must not open new form
  const rootA = await mkdtemp(join(tmpdir(), "p020-rw1-m2a-"));
  const storeA = new BotOperationsStore({ root: rootA });
  await storeA.load();
  await storeA.update(d => {
    d.wizardPrompts ??= {};
    d.wizardPrompts["prompt-m2a"] = {
      appId: "cli_manager",
      owner: "owner",
      verifiedAt,
      messageId: "m2a-prompt",
      chatId: "private",
      expiresAt: Date.now() + 30 * 60_000,
      targetKind: "operation",
      targetId: "m2a-2",
    };
  });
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
    formValue: { role: "超时只", directoryKey: "work", providerModel: encodePM("antigravity", "gemini-4-hydrogen") },
  });
  await setupA.action({
    operatorOpenId: "owner", chatId: "private", messageId: sentA[0].messageId,
    value: { action: "new_bot_submit", formId: fIdA, revision: 1, direction: "next" },
    formValue: { thinkingOptionId: "high", modeId: "full-access" },
  });
  await waitUntil(() => Object.values(storeA.get().operations).some(o => o.phase === "awaiting_confirmation" && o.confirmationMessageId), "opA awaiting");
  const res2A = await setupA.action({
    operatorOpenId: "owner", chatId: "private", messageId: "m2a-prompt",
    value: { action: "new_bot_prompt", promptId: "prompt-m2a", choice: "abandon" },
  });
  assert.equal(res2A.toast?.type, "error");
  assert.match(res2A.toast?.content ?? "", /收尾|稍后再试/);
  assert.equal(isWizardCard(res2A.card?.data), false, "Must NOT open new form while old op is still finishing");
  assert.equal(Object.keys(storeA.get().wizardForms ?? {}).length, 1, "Only original submitted form may exist; no fresh form created");

  // Case 2b (restored from 0ab9ac7f via seeded legacy operation prompt):
  // registerApp resolves appId during abort race -> stays needs_reconciliation with appId -> blocked with active toast
  const rootB = await mkdtemp(join(tmpdir(), "p020-rw1-m2b-"));
  const storeB = new BotOperationsStore({ root: rootB });
  await storeB.load();
  await storeB.update(d => {
    d.wizardPrompts ??= {};
    d.wizardPrompts["prompt-m2b"] = {
      appId: "cli_manager",
      owner: "owner",
      verifiedAt,
      messageId: "m2b-prompt",
      chatId: "private",
      expiresAt: Date.now() + 30 * 60_000,
      targetKind: "operation",
      targetId: "m2b-2",
    };
  });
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
    formValue: { role: "抢先确认", directoryKey: "work", providerModel: encodePM("antigravity", "gemini-4-hydrogen") },
  });
  await setupB.action({
    operatorOpenId: "owner", chatId: "private", messageId: sentB[0].messageId,
    value: { action: "new_bot_submit", formId: fIdB, revision: 1, direction: "next" },
    formValue: { thinkingOptionId: "high", modeId: "full-access" },
  });
  await waitUntil(() => Object.values(storeB.get().operations).some(o => o.phase === "awaiting_confirmation" && o.confirmationMessageId), "opB awaiting");
  const res2B = await setupB.action({
    operatorOpenId: "owner", chatId: "private", messageId: "m2b-prompt",
    value: { action: "new_bot_prompt", promptId: "prompt-m2b", choice: "abandon" },
  });
  assert.equal(res2B.toast?.type, "error");
  assert.equal(isWizardCard(res2B.card?.data), false, "Must NOT open new form when appId was assigned during abort race");
  const opB = Object.values(storeB.get().operations)[0];
  assert.equal(opB.appId, "cli_0000000000000123");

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
    d.wizardPrompts = {
      "p-race": {
        appId: "cli_manager", owner: "owner", verifiedAt, messageId: "m-prompt-d", chatId: "private",
        expiresAt: Date.now() + 30 * 60_000, targetKind: "operation", targetId: "op-race",
      },
    };
  });
  const menuD = createManagerMenu({
    appId: "cli_manager", locale: "zh-CN", store: storeD,
    identity: () => ({ appId: "cli_manager", openId: "owner", verifiedAt }),
    config: async () => ({ directories: { version: 1, directories: [{ key: "work", name: "工作区", path: rootD }], autoCreateRoot: rootD } }),
    catalog: async () => richCatalog,
    send: async () => ({ messageId: "unused", chatId: "private" }),
    update: async () => {},
    start: async () => {},
    cancel: async () => {},
    abandon: async () => { throw new Error("Operation cannot be abandoned"); },
    randomId: () => "m2d-id-1",
  });
  t.after(async () => { await menuD.stop(); await storeD.close(); await rm(rootD, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); });
  const res2D = await menuD.action({
    operatorOpenId: "owner", chatId: "private", messageId: "m-prompt-d",
    value: { action: "new_bot_prompt", promptId: "p-race", choice: "abandon" },
  });
  assert.equal(res2D.toast?.type, "error");
  assert.match(res2D.toast?.content ?? "", /不能放弃/);
  assert.equal(isWizardCard(res2D.card?.data), false, "phase-race throw must not open new wizard form");

  // Case 2c: withdraw error in abandon converts to error toast without unhandled rejection
  const menuErr = createManagerMenu({
    appId: "cli_manager", locale: "zh-CN", store: storeD,
    identity: () => ({ appId: "cli_manager", openId: "owner", verifiedAt }),
    config: async () => ({ directories: { version: 1, directories: [{ key: "work", name: "工作区", path: rootD }], autoCreateRoot: rootD } }),
    catalog: async () => richCatalog,
    send: async () => ({ messageId: "unused", chatId: "private" }),
    update: async () => {},
    start: async () => {},
    cancel: async () => {},
    abandon: async () => { throw new Error("network patch error"); },
    randomId: () => "m2c-id-1",
  });
  t.after(() => menuErr.stop());
  const res2C = await menuErr.action({
    operatorOpenId: "owner", chatId: "private", messageId: "m-prompt-d",
    value: { action: "new_bot_prompt", promptId: "p-race", choice: "abandon" },
  });
  assert.equal(res2C.toast?.type, "error");
  assert.equal(isWizardCard(res2C.card?.data), false);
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
