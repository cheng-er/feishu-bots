import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as cards from "../../server/bots/setup-cards.ts";
import { createManagerMenu, createSetupService } from "../../server/bots/manager-menu.ts";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";
import { waitUntil } from "../helpers/wait.ts";

const verifiedAt = "2026-01-01T00:00:00Z";
const catalog = [
  {
    provider: "antigravity",
    label: "Antigravity",
    enabled: true,
    status: "ready",
    modes: [{ id: "full-access", label: "Full access" }],
    models: [
      {
        id: "gemini-4-hydrogen",
        label: "Gemini 4 Hydrogen",
        isDefault: true,
        thinkingOptions: [{ id: "high", label: "High" }],
        defaultThinkingOptionId: "high",
      },
    ],
  },
];

const expectedTexts = {
  "zh-CN": {
    moved: "表单已移到下方最新的消息，请在那里继续。",
    abandoned: "已放弃这次新建。",
    expired: "表单已过期（30 分钟内没有提交）。需要的话，请点下方菜单「新建机器人」重新开始。",
    reconcile: "如果你已经在飞书页面上点了确认，机器人可能已经建好，请打开「我的机器人」看一下。",
    staleToast: "这张卡已过期",
    cancelToast: "已取消",
  },
  en: {
    moved: "This form moved to the latest message below. Continue there.",
    abandoned: "This setup was discarded.",
    expired: "This form expired (not submitted within 30 minutes). Tap “Create a bot” in the menu below to start again.",
    reconcile: "If you already confirmed on the Feishu page, the bot may have been created. Check “My bots”.",
    staleToast: "This card has expired",
    cancelToast: "Cancelled",
  },
} as const;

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

function findButtons(card: unknown): Record<string, any>[] {
  return collectNodes(card).filter(n => n.tag === "button");
}

function isPromptCard(card: unknown): boolean {
  return JSON.stringify(card).includes("new_bot_prompt");
}

// P022：卡片正文改为 plain_text 段落；取正文（body）里第一段文字，标题栏不算。
function markdownContent(card: unknown): string {
  const body = (card as { body?: unknown } | undefined)?.body;
  const node = collectNodes(body).find(n => n.tag === "plain_text" || n.tag === "markdown") as { content?: unknown } | undefined;
  return typeof node?.content === "string" ? node.content : JSON.stringify(card);
}
function bodyTexts(card: unknown): string[] {
  const body = (card as { body?: unknown } | undefined)?.body;
  return collectNodes(body).filter(n => n.tag === "plain_text" || n.tag === "markdown").map(n => String((n as { content?: unknown }).content));
}

async function createMenuFixture(
  t: { after(fn: () => Promise<void> | void): void },
  locale: "zh-CN" | "en",
) {
  const root = await mkdtemp(join(tmpdir(), "p021-menu-"));
  const store = new BotOperationsStore({ root });
  await store.load();
  let seq = 0;
  let now = 1_000_000;
  const sent: { owner: string; card: any; messageId: string }[] = [];
  const updated: { messageId: string; card: any }[] = [];
  let wizard = createManagerMenu({
    appId: "cli_manager",
    locale,
    store,
    now: () => now,
    identity: () => ({ appId: "cli_manager", openId: "owner", verifiedAt }),
    config: async () => ({
      directories: {
        version: 1,
        directories: [{ key: "work", name: "Work", path: root }], autoCreateRoot: root,
      },
    }),
    catalog: async () => catalog,
    send: async (owner, card) => {
      const messageId = `msg-${sent.length + 1}`;
      sent.push({ owner, card, messageId });
      return { messageId, chatId: "private" };
    },
    update: async (messageId, card) => {
      updated.push({ messageId, card });
    },
    start: async () => {},
    cancel: async () => {},
    randomId: () => `id-${++seq}`,
  });
  const rebuild = () => createManagerMenu({
    appId: "cli_manager",
    locale,
    store,
    now: () => now,
    identity: () => ({ appId: "cli_manager", openId: "owner", verifiedAt }),
    config: async () => ({
      directories: {
        version: 1,
        directories: [{ key: "work", name: "Work", path: root }], autoCreateRoot: root,
      },
    }),
    catalog: async () => catalog,
    send: async (owner, card) => {
      const messageId = `msg-${sent.length + 1}`;
      sent.push({ owner, card, messageId });
      return { messageId, chatId: "private" };
    },
    update: async (messageId, card) => {
      updated.push({ messageId, card });
    },
    start: async () => {},
    cancel: async () => {},
    randomId: () => `id-${++seq}`,
  });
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
    wizard = rebuild();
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
    getNow: () => now,
    setNow: (v: number) => { now = v; },
  };
}

for (const locale of ["zh-CN", "en"] as const) {
  const tExp = expectedTexts[locale];

  test(`P021-01 ${locale} legacy prompt resume closes old form or old confirmation card with moved-below wording`, async t => {
    // Legacy prompt form resume (L-PUBLISHED-FORMAT compatibility)
    const f = await createMenuFixture(t, locale);
    await f.wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
    const formMsgId = f.sent[0].messageId;
    const formId = Object.keys(f.store.get().wizardForms ?? {})[0]!;
    const promptMsg = await f.seedLegacyPrompt("form", formId);
    const resumed = await f.wizard.action({
      operatorOpenId: "owner",
      chatId: "private",
      messageId: promptMsg.messageId,
      value: { action: "new_bot_prompt", promptId: promptMsg.promptId, choice: "resume" },
    });
    assert.equal(resumed.card?.type, "raw");
    assert.equal(f.updated.length, 1);
    assert.equal(f.updated[0].messageId, formMsgId);
    assert.equal(markdownContent(f.updated[0].card), tExp.moved);
    assert.doesNotMatch(JSON.stringify(f.updated[0].card), /如果你已经在飞书页面上点了确认|If you already confirmed/);

    // Confirmation card resume via legacy operation prompt (G-R07 restored from 0ab9ac7f)
    const rootOp = await mkdtemp(join(tmpdir(), "p021-resume-op-"));
    const storeOp = new BotOperationsStore({ root: rootOp });
    await storeOp.load();
    await storeOp.update(d => {
      d.wizardPrompts ??= {};
      d.wizardPrompts["legacy-op-prompt"] = {
        appId: "cli_manager",
        owner: "owner",
        verifiedAt,
        messageId: "op-prompt-msg",
        chatId: "private",
        expiresAt: Date.now() + 30 * 60_000,
        targetKind: "operation",
        targetId: "op-2",
      };
    });
    const sentOp: { card: any; messageId: string }[] = [];
    const patchedOp: { messageId: string; card: any }[] = [];
    let seqOp = 0;
    const lateResult = Promise.withResolvers<any>();
    lateResult.promise.catch(() => {});
    const setup = await createSetupService({
      appId: "cli_manager",
      locale,
      store: storeOp,
      identity: () => ({ appId: "cli_manager", openId: "owner", verifiedAt }),
      config: async () => ({ directories: { version: 1, directories: [{ key: "work", name: "Work", path: rootOp }], autoCreateRoot: rootOp } }),
      catalog: async () => catalog,
      send: async (_owner, card) => {
        const messageId = `op-msg-${sentOp.length + 1}`;
        sentOp.push({ card, messageId });
        return { messageId, chatId: "private" };
      },
      update: async (messageId, card) => {
        patchedOp.push({ messageId, card });
      },
      secrets: () => ({ read: async () => null, write: async () => {} }),
      registerApp: async opts => {
        await opts.onQRCodeReady({ url: "https://example.test/confirm", expireIn: 300 });
        opts.signal?.addEventListener("abort", () => lateResult.reject(new Error("aborted")), { once: true });
        return lateResult.promise;
      },
      randomId: () => `op-${++seqOp}`,
      sweepIntervalMs: 60_000,
    });
    t.after(async () => {
      lateResult.reject(new Error("test cleanup"));
      await setup.stop();
      await storeOp.close();
      await rm(rootOp, { recursive: true, force: true });
    });

    await setup.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
    const formIdOp = findButtons(sentOp[0].card)[0].behaviors[0].value.formId;
    await setup.action({
      operatorOpenId: "owner",
      chatId: "private",
      messageId: sentOp[0].messageId,
      value: { action: "new_bot_submit", formId: formIdOp, revision: 0, direction: "next" },
      formValue: { role: "BotOne", directoryKey: "work", providerModel: JSON.stringify(["antigravity", "gemini-4-hydrogen"]) },
    });
    await setup.action({
      operatorOpenId: "owner",
      chatId: "private",
      messageId: sentOp[0].messageId,
      value: { action: "new_bot_submit", formId: formIdOp, revision: 1, direction: "next" },
      formValue: { thinkingOptionId: "high", modeId: "full-access" },
    });
    await waitUntil(() => Object.values(storeOp.get().operations).some(o => o.phase === "awaiting_confirmation" && o.confirmationMessageId), "op awaiting confirmation");
    const oldConfMsgId = Object.values(storeOp.get().operations)[0].confirmationMessageId!;

    const opResumed = await setup.action({
      operatorOpenId: "owner",
      chatId: "private",
      messageId: "op-prompt-msg",
      value: { action: "new_bot_prompt", promptId: "legacy-op-prompt", choice: "resume" },
    });
    assert.equal(opResumed.card?.type, "raw");
    assert.match(JSON.stringify(opResumed.card?.data), /new_bot_cancel/);
    const confPatch = patchedOp.filter(p => p.messageId === oldConfMsgId).at(-1);
    assert.ok(confPatch, "Old confirmation card must be updated when resumed onto prompt card");
    assert.equal(markdownContent(confPatch.card), tExp.moved);
    assert.doesNotMatch(JSON.stringify(confPatch.card), /如果你已经在飞书页面上点了确认|If you already confirmed/);

    // Reverse/boundary: clicking Continue on an expired legacy prompt returns expired wording instead of moved-below
    const fExpired = await createMenuFixture(t, locale);
    await fExpired.wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
    const expFormId = Object.keys(fExpired.store.get().wizardForms ?? {})[0]!;
    const expiredPrompt = await fExpired.seedLegacyPrompt("form", expFormId);
    fExpired.setNow(fExpired.getNow() + 31 * 60_000);
    const staleResume = await fExpired.wizard.action({
      operatorOpenId: "owner",
      chatId: "private",
      messageId: expiredPrompt.messageId,
      value: { action: "new_bot_prompt", promptId: expiredPrompt.promptId, choice: "resume" },
    });
    assert.equal(staleResume.toast?.type, "error");
    assert.equal(markdownContent(staleResume.card?.data), tExp.expired);
    assert.equal(fExpired.updated.length, 0);
  });

  test(`P021-02 ${locale} legacy prompt abandon closes old form with abandoned wording in both fresh-form and replaceWithPrompt paths`, async t => {
    // Path A: Abandon opens fresh form
    const fA = await createMenuFixture(t, locale);
    await fA.wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
    const oldFormMsgId = fA.sent[0].messageId;
    const oldFormIdA = Object.keys(fA.store.get().wizardForms ?? {})[0]!;
    const promptA = await fA.seedLegacyPrompt("form", oldFormIdA);
    const resA = await fA.wizard.action({
      operatorOpenId: "owner",
      chatId: "private",
      messageId: promptA.messageId,
      value: { action: "new_bot_prompt", promptId: promptA.promptId, choice: "abandon" },
    });
    assert.equal(resA.card?.type, "raw");
    assert.equal(fA.updated.length, 1);
    assert.equal(fA.updated[0].messageId, oldFormMsgId);
    assert.equal(markdownContent(fA.updated[0].card), tExp.abandoned);
    assert.doesNotMatch(JSON.stringify(fA.updated[0].card), /如果你已经在飞书页面上点了确认|If you already confirmed|移到下方|moved to the latest/);

    // Path B: Abandon encounters another incomplete op -> replaceWithPrompt closes oldForm
    const fB = await createMenuFixture(t, locale);
    await fB.wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
    const oldFormMsgIdB = fB.sent[0].messageId;
    const oldFormIdB = Object.keys(fB.store.get().wizardForms ?? {})[0]!;
    await fB.store.update(s => {
      s.operations["op-other"] = {
        id: "op-other",
        managerAppId: "cli_manager",
        managerOwnerOpenId: "owner",
        managerVerifiedAt: verifiedAt,
        formMessageId: "m-other",
        formChatId: "private",
        phase: "connecting",
        appId: "cli_0000000000000077",
        name: "OtherBot",
        description: "",
        provider: "antigravity",
        model: "gemini-4-hydrogen",
        cwd: fB.root,
      };
    });
    const promptB = await fB.seedLegacyPrompt("form", oldFormIdB);
    const resB = await fB.wizard.action({
      operatorOpenId: "owner",
      chatId: "private",
      messageId: promptB.messageId,
      value: { action: "new_bot_prompt", promptId: promptB.promptId, choice: "abandon" },
    });
    assert.equal(isPromptCard(resB.card?.data), true);
    assert.equal(fB.updated.length, 1);
    assert.equal(fB.updated[0].messageId, oldFormMsgIdB);
    assert.equal(markdownContent(fB.updated[0].card), tExp.abandoned);
    assert.doesNotMatch(JSON.stringify(fB.updated[0].card), /如果你已经在飞书页面上点了确认|If you already confirmed|移到下方|moved to the latest/);

    // Reverse/boundary: abandoning an active op with appId is blocked and sends no abandoned card
    const fC = await createMenuFixture(t, locale);
    await fC.store.update(s => {
      s.operations["op-locked"] = {
        id: "op-locked",
        managerAppId: "cli_manager",
        managerOwnerOpenId: "owner",
        managerVerifiedAt: verifiedAt,
        formMessageId: "m-locked",
        formChatId: "private",
        phase: "needs_reconciliation",
        appId: "cli_0000000000000099",
        name: "LockedBot",
        description: "",
        provider: "antigravity",
        model: "gemini-4-hydrogen",
        cwd: fC.root,
      };
    });
    const promptC = await fC.seedLegacyPrompt("operation", "op-locked");
    const resC = await fC.wizard.action({
      operatorOpenId: "owner",
      chatId: "private",
      messageId: promptC.messageId,
      value: { action: "new_bot_prompt", promptId: promptC.promptId, choice: "abandon" },
    });
    assert.equal(resC.toast?.type, "error");
    assert.equal(resC.card, undefined);
    assert.equal(fC.updated.length, 0);
  });

  test(`P021-03 ${locale} stale/expired cards and sweepExpiredForms show expired-restart wording, while non-withdrawn stale keeps card absent`, async t => {
    // Superseded old form click after re-tapping new_bot (P026-G4)
    const f = await createMenuFixture(t, locale);
    await f.wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
    const oldFormMsgId = f.sent[0].messageId;
    const oldFormId = findButtons(f.sent[0].card)[0].behaviors[0].value.formId;
    await f.wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
    const newFormMsg = f.sent[1];
    const newFormId = findButtons(newFormMsg.card)[0].behaviors[0].value.formId;

    const staleOldClick = await f.wizard.action({
      operatorOpenId: "owner",
      chatId: "private",
      messageId: oldFormMsgId,
      value: { action: "new_bot_submit", formId: oldFormId, revision: 0, direction: "create" },
      formValue: { role: "BotA", providerModel: JSON.stringify(["antigravity", "gemini-4-hydrogen"]), modeId: "full-access" },
    });
    assert.equal(staleOldClick.toast?.type, "error");
    assert.equal(staleOldClick.toast?.content, tExp.staleToast);
    assert.equal(staleOldClick.card?.type, "raw");
    assert.equal(markdownContent(staleOldClick.card?.data), tExp.expired);
    assert.doesNotMatch(JSON.stringify(staleOldClick.card?.data), /如果你已经在飞书页面上点了确认|If you already confirmed/);

    // Reverse/boundary: stale revision with matching messageId does NOT withdraw card
    await f.wizard.action({
      operatorOpenId: "owner",
      chatId: "private",
      messageId: newFormMsg.messageId,
      value: { action: "new_bot_submit", formId: newFormId, revision: 0, direction: "provider" },
      option: JSON.stringify(["antigravity", "gemini-4-hydrogen"]),
    });
    const staleRevClick = await f.wizard.action({
      operatorOpenId: "owner",
      chatId: "private",
      messageId: newFormMsg.messageId,
      value: { action: "new_bot_submit", formId: newFormId, revision: 0, direction: "create" },
      formValue: {},
    });
    assert.equal(staleRevClick.toast?.type, "error");
    assert.equal(staleRevClick.card, undefined);

    // Reverse/boundary: wrong chat does not withdraw card
    const wrongChatClick = await f.wizard.action({
      operatorOpenId: "owner",
      chatId: "group",
      messageId: newFormMsg.messageId,
      value: { action: "new_bot_submit", formId: newFormId, revision: 1, direction: "create" },
      formValue: {},
    });
    assert.equal(wrongChatClick.toast?.type, "error");
    assert.equal(wrongChatClick.card, undefined);

    // Expired form click
    f.setNow(f.getNow() + 31 * 60_000);
    const expiredClick = await f.wizard.action({
      operatorOpenId: "owner",
      chatId: "private",
      messageId: newFormMsg.messageId,
      value: { action: "new_bot_submit", formId: newFormId, revision: 1, direction: "create" },
      formValue: {},
    });
    assert.equal(expiredClick.toast?.type, "error");
    assert.equal(expiredClick.card?.type, "raw");
    assert.equal(markdownContent(expiredClick.card?.data), tExp.expired);

    // Background sweepExpiredForms
    const fSweep = await createMenuFixture(t, locale);
    await fSweep.wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
    const sweepFormMsgId = fSweep.sent[0].messageId;
    fSweep.setNow(fSweep.getNow() + 31 * 60_000);
    await fSweep.wizard.expireForms();
    assert.equal(fSweep.updated.length, 1);
    assert.equal(fSweep.updated[0].messageId, sweepFormMsgId);
    assert.equal(markdownContent(fSweep.updated[0].card), tExp.expired);
    assert.doesNotMatch(JSON.stringify(fSweep.updated[0].card), /如果你已经在飞书页面上点了确认|If you already confirmed/);
  });

  test(`P021-04 ${locale} confirmation card withdrawal keeps reconciliation wording`, async t => {
    const cancelledCard = cards.setupWithdrawnCard({ locale, reason: "cancelled" });
    const expiredCard = cards.setupWithdrawnCard({ locale, reason: "expired" });
    assert.ok(bodyTexts(cancelledCard).includes(tExp.reconcile));
    assert.ok(bodyTexts(expiredCard).includes(tExp.reconcile));

    const root = await mkdtemp(join(tmpdir(), "p021-cancel-conf-"));
    const store = new BotOperationsStore({ root });
    await store.load();
    const sent: { card: any; messageId: string }[] = [];
    let seq = 0;
    const setup = await createSetupService({
      appId: "cli_manager",
      locale,
      store,
      identity: () => ({ appId: "cli_manager", openId: "owner", verifiedAt }),
      config: async () => ({ directories: { version: 1, directories: [{ key: "work", name: "Work", path: root }], autoCreateRoot: root } }),
      catalog: async () => catalog,
      send: async (_owner, card) => {
        const messageId = `c-msg-${sent.length + 1}`;
        sent.push({ card, messageId });
        return { messageId, chatId: "private" };
      },
      update: async () => {},
      secrets: () => ({ read: async () => null, write: async () => {} }),
      registerApp: async opts => {
        await opts.onQRCodeReady({ url: "https://example.test/confirm", expireIn: 300 });
        return await new Promise((_, reject) => {
          opts.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      },
      randomId: () => `c-${++seq}`,
      sweepIntervalMs: 60_000,
    });
    t.after(async () => {
      await setup.stop();
      await store.close();
      await rm(root, { recursive: true, force: true });
    });

    await setup.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
    const formId = findButtons(sent[0].card)[0].behaviors[0].value.formId;
    await setup.action({
      operatorOpenId: "owner",
      chatId: "private",
      messageId: sent[0].messageId,
      value: { action: "new_bot_submit", formId, revision: 0, direction: "next" },
      formValue: { role: "ConfBot", directoryKey: "work", providerModel: JSON.stringify(["antigravity", "gemini-4-hydrogen"]) },
    });
    await setup.action({
      operatorOpenId: "owner",
      chatId: "private",
      messageId: sent[0].messageId,
      value: { action: "new_bot_submit", formId, revision: 1, direction: "next" },
      formValue: { thinkingOptionId: "high", modeId: "full-access" },
    });
    await waitUntil(() => Object.values(store.get().operations).some(o => o.phase === "awaiting_confirmation" && o.confirmationMessageId), "awaiting confirmation");
    const op = Object.values(store.get().operations)[0];

    const cancelRes = await setup.action({
      operatorOpenId: "owner",
      chatId: "private",
      messageId: op.confirmationMessageId!,
      value: { action: "new_bot_cancel", operationId: op.id },
    });
    assert.equal(cancelRes.toast?.type, "info");
    assert.equal(cancelRes.toast?.content, tExp.cancelToast);
    assert.equal(cancelRes.card?.type, "raw");
    assert.ok(bodyTexts(cancelRes.card?.data).includes(tExp.reconcile));

    // Reverse/boundary: clicking cancel again after confirmationClosedReason is set rejects without another withdrawal card
    const secondCancel = await setup.action({
      operatorOpenId: "owner",
      chatId: "private",
      messageId: op.confirmationMessageId!,
      value: { action: "new_bot_cancel", operationId: op.id },
    });
    assert.equal(secondCancel.toast?.type, "error");
    assert.equal(secondCancel.card, undefined);
  });
}
