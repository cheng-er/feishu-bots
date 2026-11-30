import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { encodeProviderModel, createWizardSnapshot } from "../../shared/provision.ts";
import { botSettingsCard, managementConfirmCard, managementListCard } from "../../server/bots/management-cards.ts";
import { createManagementHandler } from "../../server/bots/management-handler.ts";
import { ManagementService, roleGeneration } from "../../server/bots/management.ts";
import { createSetupService } from "../../server/bots/manager-menu.ts";
import { modeLabel, providerModeOptions, setupWizardCard } from "../../server/bots/setup-cards.ts";
import { provisionAgent } from "../../server/paseo/provision-agent.ts";
import { AgentOwnership, BotCatalogStore } from "../../server/store/bot-catalog.ts";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { waitUntil } from "../helpers/wait.ts";

const MANAGER_ID = "cli_0000000000002600";
const VERIFIED_AT = "2026-01-01T00:00:00.000Z";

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
function allTexts(card: unknown): string[] {
  const out: string[] = [];
  const walk = (x: unknown) => {
    if (Array.isArray(x)) for (const item of x) walk(item);
    else if (x && typeof x === "object") {
      const rec = x as Record<string, unknown>;
      if (typeof rec.content === "string") out.push(rec.content);
      for (const value of Object.values(rec)) walk(value);
    }
  };
  walk(card);
  return out;
}
const findButtons = (card: unknown) => nodes(card).filter(n => n.tag === "button");
const buttonByText = (card: unknown, label: string) => findButtons(card).find(b => b.text?.content === label);
const buttonByDirection = (card: unknown, direction: string) =>
  findButtons(card).find(b => b.behaviors?.[0]?.value?.direction === direction);

const CATALOG = [
  {
    provider: "codex",
    label: "Codex",
    enabled: true,
    status: "ready",
    modes: [
      { id: "auto", label: "Auto" },
      { id: "auto-review", label: "Auto Review" },
      { id: "full-access", label: "Full Access" },
    ],
    models: [
      {
        id: "gpt-5.4",
        label: "GPT-5.4",
        isDefault: true,
        thinkingOptions: [{ id: "high", label: "High" }],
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
      { id: "accept-edits", label: "Accept Edits" },
      { id: "auto", label: "Auto" },
      { id: "plan", label: "Plan" },
      { id: "full-access", label: "Full Access" },
    ],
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
  {
    provider: "terminal-claude",
    label: "Claude Code",
    enabled: true,
    status: "ready",
    modes: [
      { id: "default", label: "Default" },
      { id: "acceptEdits", label: "Accept Edits" },
      { id: "auto", label: "Auto" },
      { id: "plan", label: "Plan" },
      { id: "bypassPermissions", label: "Bypass" },
    ],
    models: [
      {
        id: "claude-sonnet-4-6",
        label: "Claude Sonnet 4.6",
        isDefault: true,
        thinkingOptions: [{ id: "high", label: "High" }],
        defaultThinkingOptionId: "high",
      },
    ],
  },
];

async function createManagementFixture(t: test.TestContext, botNames: string[]) {
  const root = await mkdtemp(join(tmpdir(), "p026g-rw1-mgmt-"));
  const makeInstance = async (opts: {
    statusDelayMs?: () => Promise<void>;
    now?: () => number;
  } = {}) => {
    const catalog = new BotCatalogStore({ root });
    const legacy = new StateStore({ root });
    const operations = new BotOperationsStore({ root });
    await catalog.load();
    await legacy.load();
    await operations.load();
    if (Object.keys(catalog.get().apps).length === 0) {
      await catalog.update(d => {
        botNames.forEach((name, i) => {
          const appId = `cli_000000000000${String(2700 + i)}`;
          d.apps[appId] = {
            appId,
            name,
            description: "",
            origin: "import",
            enabled: true,
            managementRevision: `${String(i + 1).padStart(4, "0")}${"a".repeat(44)}`,
            managedBy: { appId: MANAGER_ID, openId: "owner" },
            target: { agentId: `agent-${i}`, cwd: root, ownerOpenId: "owner", boundAt: VERIFIED_AT },
          };
        });
      });
    }
    const ownership = new AgentOwnership({ catalog, legacy, operations });
    const runtime = {
      authorize: async () => true,
      status: async () => {
        if (opts.statusDelayMs) await opts.statusDelayMs();
        return "online" as const;
      },
      modelName: async () => "gpt-5.4",
      inFlightTasks: async () => [],
      stopInFlight: async () => {},
      validateEnable: async () => {},
      start: async () => {},
      stop: async () => {},
      retire: async () => {},
      forget: async () => {},
      withQuiesced: async <T>(_id: string, fn: () => Promise<T>) => fn(),
    };
    const service = new ManagementService({ root, catalog, ownership, runtime });
    await service.load();
    const sent: { messageId: string; card: object }[] = [];
    const patched: { messageId: string; card: object }[] = [];
    const handler = createManagementHandler({
      appId: MANAGER_ID,
      locale: "zh-CN",
      identity: () => ({ appId: MANAGER_ID, openId: "owner", verifiedAt: VERIFIED_AT }),
      service,
      send: async (_owner, card) => {
        const messageId = `list-${sent.length + 1}`;
        sent.push({ messageId, card });
        return { chatId: "mgr-dm", messageId };
      },
      update: async (messageId, card) => {
        patched.push({ messageId, card });
      },
      now: opts.now,
    });
    const close = async () => {
      await service.close();
      await catalog.close();
      await legacy.close();
      await operations.close();
    };
    return { root, catalog, service, handler, sent, patched, close };
  };
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return { root, makeInstance };
}

// ---------- G-R01: post-restart pagination forward AND backward ----------

test("P026-G-R01a 重启后从第一页往后翻（下一页）到达第二页，目标 offset 不被当前页覆盖", async t => {
  const names = Array.from({ length: 10 }, (_, i) => `Bot-${i}`);
  const f = await createManagementFixture(t, names);
  const inst1 = await f.makeInstance();
  await inst1.handler.menu({ eventKey: "list_bots", operatorOpenId: "owner" });
  const page1Card = inst1.patched.at(-1)!.card;
  const nextBtn = buttonByText(page1Card, "下一页");
  assert.ok(nextBtn, "page 1 must render 下一页 button");
  assert.equal(nextBtn.behaviors[0].value.offset, 5, "next button value must carry target offset 5, not current offset 0");
  await inst1.close();

  // Full plugin restart: in-memory page tokens are gone; stateless offset + listRevision must flip to page 2.
  const inst2 = await f.makeInstance();
  try {
    const res = await inst2.handler.action({
      operatorOpenId: "owner",
      chatId: "mgr-dm",
      messageId: "list-1",
      value: nextBtn.behaviors[0].value,
    });
    assert.equal(res.card?.type, "raw");
    const page2Text = allTexts(res.card?.data).join("\n");
    assert.ok(page2Text.includes("Bot-5") && page2Text.includes("Bot-9"), `expected page 2 bots in:\n${page2Text}`);
    assert.equal(page2Text.includes("Bot-0"), false, `page 2 must not stay on page 1:\n${page2Text}`);
  } finally {
    await inst2.close();
  }
});

test("P026-G-R01b 重启后从第二页往前翻（上一页）回到第一页，目标 offset 不被当前页覆盖", async t => {
  const names = Array.from({ length: 10 }, (_, i) => `Bot-${i}`);
  const f = await createManagementFixture(t, names);
  const inst1 = await f.makeInstance();
  await inst1.handler.menu({ eventKey: "list_bots", operatorOpenId: "owner" });
  const page1Card = inst1.patched.at(-1)!.card;
  const nextBtn = buttonByText(page1Card, "下一页")!;
  const page2Res = await inst1.handler.action({
    operatorOpenId: "owner",
    chatId: "mgr-dm",
    messageId: "list-1",
    value: nextBtn.behaviors[0].value,
  });
  const prevBtn = buttonByText(page2Res.card?.data, "上一页");
  assert.ok(prevBtn, "page 2 must render 上一页 button");
  assert.equal(prevBtn.behaviors[0].value.offset, 0, "previous button value must carry target offset 0, not current offset 5");
  await inst1.close();

  // Full plugin restart: clicking 上一页 must navigate back to page 1.
  const inst2 = await f.makeInstance();
  try {
    const res = await inst2.handler.action({
      operatorOpenId: "owner",
      chatId: "mgr-dm",
      messageId: "list-1",
      value: prevBtn.behaviors[0].value,
    });
    assert.equal(res.card?.type, "raw");
    const page1Text = allTexts(res.card?.data).join("\n");
    assert.ok(page1Text.includes("Bot-0") && page1Text.includes("Bot-4"), `expected page 1 bots in:\n${page1Text}`);
    assert.equal(page1Text.includes("Bot-5"), false, `page 1 must not stay on page 2:\n${page1Text}`);
  } finally {
    await inst2.close();
  }
});

// ---------- G-R04: per-card operation sequence prevents slow refresh from overwriting inline confirm ----------

test("P026-G-R04 慢刷新（>2.5s）在途时点出原地停用确认：按钮携带递增顺序号，晚到刷新不发 PATCH", async t => {
  const f = await createManagementFixture(t, ["Alpha", "Beta"]);
  const clock = new FakeClock();
  let slowRefreshGate: ReturnType<typeof Promise.withResolvers<void>> | null = null;
  let refreshDelayArmed = false;
  const inst = await f.makeInstance({
    now: () => Date.parse(clock.now()),
    statusDelayMs: async () => {
      if (refreshDelayArmed && slowRefreshGate) {
        refreshDelayArmed = false;
        await slowRefreshGate.promise;
      }
    },
  });
  try {
    await inst.handler.menu({ eventKey: "list_bots", operatorOpenId: "owner" });
    const initialCard = inst.patched.pop()!.card;
    const refreshBtn = buttonByText(initialCard, "刷新")!;
    const initialSeq = refreshBtn.behaviors[0].value.seq;
    assert.equal(typeof initialSeq, "number", "initial list card buttons must carry numeric seq");

    // Start a slow refresh (> 2.5s) while managementRevision stays completely unchanged.
    slowRefreshGate = Promise.withResolvers<void>();
    refreshDelayArmed = true;
    const slowRefresh = inst.handler.action({
      operatorOpenId: "owner",
      chatId: "mgr-dm",
      messageId: "list-1",
      value: refreshBtn.behaviors[0].value,
    });

    // While slow refresh is in flight, click disable on Alpha -> enters inline confirmation.
    const overflowA = nodes(initialCard).find(n => n.tag === "overflow" && n.value?.appId === "cli_0000000000002700")!;
    const confirmStep = await inst.handler.action({
      operatorOpenId: "owner",
      chatId: "mgr-dm",
      messageId: "list-1",
      value: overflowA.value,
      option: "disable",
    });
    assert.equal(confirmStep.card?.type, "raw");
    assert.ok(allTexts(confirmStep.card?.data).join("\n").includes("确定停用 Alpha？"));
    const confirmBtn = buttonByText(confirmStep.card?.data, "确定")!;
    assert.equal(typeof confirmBtn.behaviors[0].value.seq, "number");
    assert.ok(confirmBtn.behaviors[0].value.seq > initialSeq, "subsequent action must increment card seq");

    // Advance past 2.5s budget and let the slow refresh finish.
    clock.advance(2600);
    slowRefreshGate.resolve();
    await slowRefresh;
    for (let i = 0; i < 10; i++) await Promise.resolve();

    assert.equal(inst.patched.length, 0, "stale slow refresh with older seq MUST NOT PATCH over inline confirmation");
  } finally {
    slowRefreshGate?.resolve();
    await inst.close();
  }
});

// ---------- G-R05: legacy 9913bce6 confirmation cards read persisted action & target name ----------

test("P026-G-R05a 9913bce6 旧移除确认卡（无 op/appId）重启后点击：读落盘确认记录，执行移除并回显「已移除「<名字>」」", async t => {
  const f = await createManagementFixture(t, ["旧移除机器", "保留机器"]);
  const inst1 = await f.makeInstance();
  const ctx1 = {
    managerAppId: MANAGER_ID,
    ownerOpenId: "owner",
    chatId: "mgr-dm",
    messageId: "legacy-list",
    privateChat: true,
    verifiedAt: VERIFIED_AT,
  };
  const roleA = inst1.catalog.get().apps["cli_0000000000002700"]!;
  const prepared = await inst1.service.prepare(ctx1, "delete", roleA.appId, roleGeneration(roleA));
  await inst1.service.bindConfirmation(ctx1, prepared.token, "legacy-confirm-del");
  const oldConfirmCard = managementConfirmCard({
    action: "delete",
    token: prepared.token,
    name: roleA.name,
    locale: "zh-CN",
  });
  const confirmValue = buttonByText(oldConfirmCard, "移除")!.behaviors[0].value;
  assert.deepEqual(Object.keys(confirmValue).sort(), ["action", "token"], "9913bce6 delete confirmation card has only action and token");
  await inst1.close();

  // Restart plugin and click the old 9913bce6 confirmation card.
  const inst2 = await f.makeInstance();
  try {
    const res = await inst2.handler.action({
      operatorOpenId: "owner",
      chatId: "mgr-dm",
      messageId: "legacy-confirm-del",
      value: confirmValue,
    });
    assert.equal(res.card?.type, "raw");
    const title = (res.card?.data as any)?.header?.title?.content;
    assert.equal(title, "已移除「旧移除机器」");
    assert.equal(res.toast?.content, "已移除「旧移除机器」");
    assert.equal(inst2.catalog.get().apps[roleA.appId], undefined, "deleted bot must be removed from catalog");
  } finally {
    await inst2.close();
  }
});

test("P026-G-R05b 9913bce6 旧停用确认卡（无 op/appId）重启后点击：读落盘确认记录，执行停用并回显「已停用「<名字>」」", async t => {
  const f = await createManagementFixture(t, ["旧停用机器"]);
  const inst1 = await f.makeInstance();
  const ctx1 = {
    managerAppId: MANAGER_ID,
    ownerOpenId: "owner",
    chatId: "mgr-dm",
    messageId: "legacy-list",
    privateChat: true,
    verifiedAt: VERIFIED_AT,
  };
  const roleA = inst1.catalog.get().apps["cli_0000000000002700"]!;
  const prepared = await inst1.service.prepare(ctx1, "disable", roleA.appId, roleGeneration(roleA));
  await inst1.service.bindConfirmation(ctx1, prepared.token, "legacy-confirm-dis");
  const oldConfirmCard = managementConfirmCard({
    action: "disable",
    token: prepared.token,
    name: roleA.name,
    locale: "zh-CN",
  });
  const confirmValue = buttonByText(oldConfirmCard, "停用")!.behaviors[0].value;
  await inst1.close();

  const inst2 = await f.makeInstance();
  try {
    const res = await inst2.handler.action({
      operatorOpenId: "owner",
      chatId: "mgr-dm",
      messageId: "legacy-confirm-dis",
      value: confirmValue,
    });
    assert.equal(res.card?.type, "raw");
    const title = (res.card?.data as any)?.header?.title?.content;
    assert.equal(title, "已停用「旧停用机器」");
    assert.equal(res.toast?.content, "已停用「旧停用机器」");
    assert.equal(inst2.catalog.get().apps[roleA.appId]?.enabled, false, "disabled bot must be marked disabled");
  } finally {
    await inst2.close();
  }
});

test("P026-G-R05c 读不到落盘确认记录的旧确认卡：回「这张卡已过期，请重新打开「我的机器人」」且不执行任何操作", async t => {
  // Case 1: real ManagementService with missing token
  const f = await createManagementFixture(t, ["完好机器"]);
  const inst = await f.makeInstance();
  try {
    const missingToken = "f".repeat(48);
    const res = await inst.handler.action({
      operatorOpenId: "owner",
      chatId: "mgr-dm",
      messageId: "legacy-confirm-missing",
      value: { action: "confirm", token: missingToken },
    });
    assert.equal(res.card, undefined);
    assert.equal(res.toast?.type, "error");
    assert.equal(res.toast?.content, "这张卡已过期，请重新打开「我的机器人」");
    assert.equal(inst.catalog.get().apps["cli_0000000000002700"]?.enabled, true);
  } finally {
    await inst.close();
  }

  // Case 2: service without inspectConfirmation and unknown token must still refuse with zero confirm() calls
  let confirmCalls = 0;
  const mockHandler = createManagementHandler({
    appId: MANAGER_ID,
    locale: "zh-CN",
    identity: () => ({ appId: MANAGER_ID, openId: "owner", verifiedAt: VERIFIED_AT }),
    service: {
      list: async () => ({ rows: [] }),
      prepare: async () => ({ token: "a".repeat(48), inFlight: false, inFlightCount: 0 }),
      bindConfirmation: async () => {},
      confirm: async () => { confirmCalls++; },
      cancel: async () => {},
      enable: async () => {},
    },
    send: async () => ({ chatId: "mgr-dm", messageId: "list" }),
    update: async () => {},
  });
  const resMock = await mockHandler.action({
    operatorOpenId: "owner",
    chatId: "mgr-dm",
    messageId: "legacy-confirm-unreadable",
    value: { action: "confirm", token: "unreadable-token" },
  });
  assert.equal(confirmCalls, 0, "must NOT execute confirm when persisted record cannot be read");
  assert.equal(resMock.card, undefined);
  assert.equal(resMock.toast?.content, "这张卡已过期，请重新打开「我的机器人」");
});

// ---------- G-R03: slow "Creating..." PATCH must never overwrite confirmation link ----------

test("P026-G-R03a 慢「正在创建…」（>2.5s）排在确认阶段已落盘之后：阶段只进不退，不再发「正在创建…」，最终卡保留「去确认」", async t => {
  const root = await mkdtemp(join(tmpdir(), "p026g-rw1-r03a-"));
  const autoCreateRoot = join(root, "bots");
  await mkdir(autoCreateRoot);
  const store = new BotOperationsStore({ root });
  await store.load();
  const clock = new FakeClock();
  const sent: { messageId: string; card: object }[] = [];
  const patched: { messageId: string; card: object }[] = [];
  const providerPatchStarted = Promise.withResolvers<void>();
  const providerPatchRelease = Promise.withResolvers<void>();
  const regHold = Promise.withResolvers<any>();
  regHold.promise.catch(() => {});

  // Slow both the provider-switch form save and the create form save past the 2.5s callback budget.
  const origUpdate = store.update.bind(store);
  let formWrites = 0;
  store.update = async (mutator, beforePublish) => {
    const res = await origUpdate(mutator, beforePublish);
    const f = Object.values(res.wizardForms ?? {})[0];
    if (f && f.revision > 0 && formWrites < 2) {
      formWrites++;
      clock.advance(2600);
    }
    return res;
  };

  let inFlightUpdates = 0;
  let maxConcurrentUpdates = 0;
  const svc = await createSetupService({
    appId: MANAGER_ID,
    locale: "zh-CN",
    store,
    now: () => Date.parse(clock.now()),
    identity: () => ({ appId: MANAGER_ID, openId: "owner", verifiedAt: VERIFIED_AT }),
    catalog: async () => CATALOG,
    config: async () => ({ directories: { version: 1, directories: [], autoCreateRoot } }),
    send: async (_owner, card) => {
      const messageId = `form-${sent.length + 1}`;
      sent.push({ messageId, card });
      return { messageId, chatId: "mgr-dm" };
    },
    update: async (messageId, card) => {
      inFlightUpdates++;
      maxConcurrentUpdates = Math.max(maxConcurrentUpdates, inFlightUpdates);
      try {
        const texts = allTexts(card);
        if (texts.includes("新建机器人") && !texts.includes("去确认")) {
          providerPatchStarted.resolve();
          await providerPatchRelease.promise;
        }
        patched.push({ messageId, card });
      } finally {
        inFlightUpdates--;
      }
    },
    registerApp: async opts => {
      await opts.onQRCodeReady({ url: "https://example.test/confirm-r03a", expireIn: 120 });
      return regHold.promise;
    },
    secrets: () => ({ read: async () => null, write: async () => {} }),
    sweepIntervalMs: 60_000,
  });
  t.after(async () => {
    providerPatchRelease.resolve();
    regHold.reject(new Error("cleanup"));
    await svc.stop();
    await store.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  await svc.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const providerSelect = nodes(sent[0]!.card).find(n => n.tag === "select_static" && n.name === "providerModel")!;
  const providerAction = svc.action({
    operatorOpenId: "owner",
    chatId: "mgr-dm",
    messageId: "form-1",
    value: providerSelect.behaviors[0].value,
    option: encodeProviderModel("antigravity", "gemini-4-hydrogen"),
  });
  await providerPatchStarted.promise;

  // Now submit Create (revision 1) while the earlier provider PATCH is still occupying form-1's update lane.
  const formId = providerSelect.behaviors[0].value.formId;
  const createAction = svc.action({
    operatorOpenId: "owner",
    chatId: "mgr-dm",
    messageId: "form-1",
    value: { action: "new_bot_submit", formId, revision: 1, direction: "create" },
    formValue: { role: "慢卡测试", providerModel: encodeProviderModel("antigravity", "gemini-4-hydrogen"), modeId: "full-access" },
  });

  // Wait until operation has already reached awaiting_confirmation before releasing the earlier PATCH.
  await waitUntil(() => Object.values(store.get().operations).some(o => o.phase === "awaiting_confirmation"), "op must reach awaiting_confirmation");
  providerPatchRelease.resolve();
  await Promise.all([providerAction, createAction]);
  await waitUntil(() => patched.some(p => allTexts(p.card).includes("去确认")), "confirmation PATCH must land");
  for (let i = 0; i < 10; i++) await Promise.resolve();

  const creatingPatches = patched.filter(p => allTexts(p.card).includes("正在创建…"));
  assert.equal(creatingPatches.length, 0, "once op reached awaiting_confirmation, stale 正在创建… PATCH must be skipped");
  assert.equal(maxConcurrentUpdates, 1, "same-card PATCHes must be serialized");
  const finalTexts = allTexts(patched.at(-1)?.card);
  assert.ok(finalTexts.includes("去确认"), `final visible card must keep 去确认, got: ${JSON.stringify(finalTexts)}`);
});

test("P026-G-R03b 慢「正在创建…」PATCH 在途时确认链接到达：按同一张卡顺序串行发出，最终卡保留「去确认」", async t => {
  const root = await mkdtemp(join(tmpdir(), "p026g-rw1-r03b-"));
  const autoCreateRoot = join(root, "bots");
  await mkdir(autoCreateRoot);
  const store = new BotOperationsStore({ root });
  await store.load();
  const clock = new FakeClock();
  const sent: { messageId: string; card: object }[] = [];
  const completedPatches: { messageId: string; card: object }[] = [];
  const creatingStarted = Promise.withResolvers<void>();
  const creatingRelease = Promise.withResolvers<void>();
  const regHold = Promise.withResolvers<any>();
  regHold.promise.catch(() => {});

  const origUpdate = store.update.bind(store);
  let formSaveSlowed = false;
  store.update = async (mutator, beforePublish) => {
    const res = await origUpdate(mutator, beforePublish);
    if (!formSaveSlowed && Object.values(res.wizardForms ?? {}).some(f => f.pending && f.step === 4)) {
      formSaveSlowed = true;
      clock.advance(2600);
    }
    return res;
  };

  let inFlightUpdates = 0;
  let maxConcurrentUpdates = 0;
  const svc = await createSetupService({
    appId: MANAGER_ID,
    locale: "zh-CN",
    store,
    now: () => Date.parse(clock.now()),
    identity: () => ({ appId: MANAGER_ID, openId: "owner", verifiedAt: VERIFIED_AT }),
    catalog: async () => CATALOG,
    config: async () => ({ directories: { version: 1, directories: [], autoCreateRoot } }),
    send: async (_owner, card) => {
      const messageId = `form-${sent.length + 1}`;
      sent.push({ messageId, card });
      return { messageId, chatId: "mgr-dm" };
    },
    update: async (messageId, card) => {
      inFlightUpdates++;
      maxConcurrentUpdates = Math.max(maxConcurrentUpdates, inFlightUpdates);
      try {
        if (allTexts(card).includes("正在创建…")) {
          creatingStarted.resolve();
          await creatingRelease.promise;
        }
        completedPatches.push({ messageId, card });
      } finally {
        inFlightUpdates--;
      }
    },
    registerApp: async opts => {
      await opts.onQRCodeReady({ url: "https://example.test/confirm-r03b", expireIn: 120 });
      return regHold.promise;
    },
    secrets: () => ({ read: async () => null, write: async () => {} }),
    sweepIntervalMs: 60_000,
  });
  t.after(async () => {
    creatingRelease.resolve();
    regHold.reject(new Error("cleanup"));
    await svc.stop();
    await store.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  await svc.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const createBtn = buttonByDirection(sent[0]!.card, "create")!;
  const actionPromise = svc.action({
    operatorOpenId: "owner",
    chatId: "mgr-dm",
    messageId: "form-1",
    value: createBtn.behaviors[0].value,
    formValue: { role: "交错测试", providerModel: encodeProviderModel("codex", "gpt-5.4"), modeId: "full-access" },
  });

  await creatingStarted.promise;
  // Hold the in-flight 正在创建… PATCH until onQRCodeReady has transitioned the op to awaiting_confirmation.
  await waitUntil(() => Object.values(store.get().operations).some(o => o.phase === "awaiting_confirmation"), "op must reach awaiting_confirmation while creating PATCH is in flight");
  await new Promise(resolve => setTimeout(resolve, 30));
  creatingRelease.resolve();
  await actionPromise;
  await waitUntil(() => completedPatches.some(p => allTexts(p.card).includes("去确认")), "confirmation PATCH must land");
  for (let i = 0; i < 10; i++) await Promise.resolve();

  assert.equal(maxConcurrentUpdates, 1, "same create card PATCH updates must be strictly serialized");
  const finalCard = completedPatches.at(-1)?.card;
  assert.ok(finalCard);
  const finalTexts = allTexts(finalCard);
  assert.ok(finalTexts.includes("去确认"), `final card must keep 去确认, got: ${JSON.stringify(finalTexts)}`);
});

// ---------- G-R02: post-restart recovery at checkpoints 1, 2, 3 ----------

test("P026-G-R02a 断点 1：「正在创建…」已发但操作记录未写时重启，再点「创建」照常创建且只建一次", async t => {
  const root = await mkdtemp(join(tmpdir(), "p026g-rw1-r02a-"));
  const autoCreateRoot = join(root, "bots");
  await mkdir(autoCreateRoot);
  const store1 = new BotOperationsStore({ root });
  await store1.load();
  const gate = Promise.withResolvers<void>();
  let catalogCalls = 0;
  const sent1: { messageId: string; card: object }[] = [];

  const svc1 = await createSetupService({
    appId: MANAGER_ID,
    locale: "zh-CN",
    store: store1,
    identity: () => ({ appId: MANAGER_ID, openId: "owner", verifiedAt: VERIFIED_AT }),
    catalog: async () => {
      if (++catalogCalls === 2) await gate.promise;
      return CATALOG;
    },
    config: async () => ({ directories: { version: 1, directories: [], autoCreateRoot } }),
    send: async (_owner, card) => {
      const messageId = `form-${sent1.length + 1}`;
      sent1.push({ messageId, card });
      return { messageId, chatId: "mgr-dm" };
    },
    update: async () => {},
    registerApp: async () => { throw new Error("must not register before restart"); },
    secrets: () => ({ read: async () => null, write: async () => {} }),
    sweepIntervalMs: 60_000,
  });

  await svc1.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const createBtn = buttonByDirection(sent1[0]!.card, "create")!;
  const click = {
    operatorOpenId: "owner",
    chatId: "mgr-dm",
    messageId: "form-1",
    value: createBtn.behaviors[0].value,
    formValue: { role: "断点一机器", providerModel: encodeProviderModel("codex", "gpt-5.4"), modeId: "full-access" },
  };
  const firstClick = await svc1.action(click);
  assert.ok(allTexts(firstClick.card?.data).includes("正在创建…"));
  assert.equal(Object.keys(store1.get().operations).length, 0, "checkpoint 1: 0 operations written yet");

  // Simulate crash/restart before operation write completes.
  const stopping = svc1.stop();
  gate.resolve();
  await stopping;
  await store1.close();

  // Restart with fresh BotOperationsStore + createSetupService and click Create again (twice concurrently!).
  const store2 = new BotOperationsStore({ root });
  await store2.load();
  assert.equal(Object.keys(store2.get().operations).length, 0);
  let registerCalls = 0;
  const hold = Promise.withResolvers<any>();
  hold.promise.catch(() => {});
  const patches2: { messageId: string; card: object }[] = [];
  const svc2 = await createSetupService({
    appId: MANAGER_ID,
    locale: "zh-CN",
    store: store2,
    identity: () => ({ appId: MANAGER_ID, openId: "owner", verifiedAt: VERIFIED_AT }),
    catalog: async () => CATALOG,
    config: async () => ({ directories: { version: 1, directories: [], autoCreateRoot } }),
    send: async () => ({ messageId: "unexpected", chatId: "mgr-dm" }),
    update: async (messageId, card) => { patches2.push({ messageId, card }); },
    registerApp: async opts => {
      registerCalls++;
      await opts.onQRCodeReady({ url: "https://example.test/cp1", expireIn: 120 });
      return hold.promise;
    },
    secrets: () => ({ read: async () => null, write: async () => {} }),
    sweepIntervalMs: 60_000,
  });
  t.after(async () => {
    hold.reject(new Error("cleanup"));
    await svc2.stop();
    await store2.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const [r1, r2] = await Promise.all([svc2.action(click), svc2.action(click)]);
  assert.equal(allTexts(r1.card?.data).includes("选项有变化"), false, "must NOT falsely say 选项有变化");
  assert.ok(allTexts(r1.card?.data).includes("正在创建…") || allTexts(r2.card?.data).includes("正在创建…"));
  await waitUntil(() => Object.values(store2.get().operations).some(o => o.phase === "awaiting_confirmation"), "must proceed to awaiting_confirmation");
  assert.equal(registerCalls, 1, "must create strictly once");
  assert.equal(Object.keys(store2.get().operations).length, 1);
  assert.ok(patches2.some(p => allTexts(p.card).includes("去确认")), "must deliver confirmation link");
});

test("P026-G-R02b 断点 2：应用已建但未拿到 appId 时重启（REGISTRATION_UNKNOWN），显示未确认提示与「放弃这次」，不自动重试，点「放弃这次」作废", async t => {
  const root = await mkdtemp(join(tmpdir(), "p026g-rw1-r02b-"));
  const autoCreateRoot = join(root, "bots");
  await mkdir(autoCreateRoot);
  const store1 = new BotOperationsStore({ root });
  await store1.load();
  const sent1: { messageId: string; card: object }[] = [];
  const hold = Promise.withResolvers<any>();
  hold.promise.catch(() => {});
  const qrReady = Promise.withResolvers<void>();

  const svc1 = await createSetupService({
    appId: MANAGER_ID,
    locale: "zh-CN",
    store: store1,
    identity: () => ({ appId: MANAGER_ID, openId: "owner", verifiedAt: VERIFIED_AT }),
    catalog: async () => CATALOG,
    config: async () => ({ directories: { version: 1, directories: [], autoCreateRoot } }),
    send: async (_owner, card) => {
      const messageId = `form-${sent1.length + 1}`;
      sent1.push({ messageId, card });
      return { messageId, chatId: "mgr-dm" };
    },
    update: async () => {},
    registerApp: async opts => {
      await opts.onQRCodeReady({ url: "https://example.test/cp2", expireIn: 120 });
      qrReady.resolve();
      return hold.promise;
    },
    secrets: () => ({ read: async () => null, write: async () => {} }),
    sweepIntervalMs: 60_000,
  });

  await svc1.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const createBtn = buttonByDirection(sent1[0]!.card, "create")!;
  const click = {
    operatorOpenId: "owner",
    chatId: "mgr-dm",
    messageId: "form-1",
    value: createBtn.behaviors[0].value,
    formValue: { role: "断点二机器", providerModel: encodeProviderModel("codex", "gpt-5.4"), modeId: "full-access" },
  };
  await svc1.action(click);
  await qrReady.promise;
  await waitUntil(() => Object.values(store1.get().operations).some(o => o.phase === "awaiting_confirmation" && o.confirmationMessageId), "awaiting_confirmation");
  const snapshotBeforeCrash = store1.get();
  hold.reject(new Error("crash"));
  await svc1.stop();
  await store1.close();

  // Restart on persisted snapshot where external app was created before SDK returned appId.
  const root2 = await mkdtemp(join(tmpdir(), "p026g-rw1-r02b-re-"));
  const store2 = new BotOperationsStore({ root: root2 });
  await store2.load();
  await store2.update(d => Object.assign(d, snapshotBeforeCrash));
  let registerCallsAfterRestart = 0;
  const patches2: { messageId: string; card: object }[] = [];
  const svc2 = await createSetupService({
    appId: MANAGER_ID,
    locale: "zh-CN",
    store: store2,
    identity: () => ({ appId: MANAGER_ID, openId: "owner", verifiedAt: VERIFIED_AT }),
    catalog: async () => CATALOG,
    config: async () => ({ directories: { version: 1, directories: [], autoCreateRoot } }),
    send: async () => ({ messageId: "unexpected", chatId: "mgr-dm" }),
    update: async (messageId, card) => { patches2.push({ messageId, card }); },
    registerApp: async () => {
      registerCallsAfterRestart++;
      throw new Error("must not auto-retry registerApp");
    },
    secrets: () => ({ read: async () => null, write: async () => {} }),
    sweepIntervalMs: 60_000,
  });
  t.after(async () => {
    await svc2.stop();
    await store2.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    await rm(root2, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const opAfterRestart = Object.values(store2.get().operations)[0]!;
  assert.equal(opAfterRestart.phase, "needs_reconciliation");
  assert.equal(opAfterRestart.errorCode, "REGISTRATION_UNKNOWN");
  assert.equal(registerCallsAfterRestart, 0, "must never auto-retry registration");
  const expectedCopy = "上次创建没有确认结果。请先在「我的机器人」里看看有没有「断点二机器」，再决定是否重新新建。";
  assert.ok(
    patches2.some(p => p.messageId === "form-1" && allTexts(p.card).join("\n").includes(expectedCopy) && !!buttonByText(p.card, "放弃这次")),
    "startup recovery must PATCH create card with uncertain guidance + 放弃这次 button",
  );

  // Clicking the old card must show the exact uncertain copy + 放弃这次 button, NOT 正在创建…
  const res = await svc2.action(click);
  assert.equal(res.card?.type, "raw");
  assert.ok(allTexts(res.card?.data).join("\n").includes(expectedCopy), `expected uncertain copy, got: ${JSON.stringify(allTexts(res.card?.data))}`);
  const discardBtn = buttonByText(res.card?.data, "放弃这次");
  assert.ok(discardBtn, "must render 放弃这次 button");
  assert.equal(registerCallsAfterRestart, 0, "must not auto-retry registration on click");

  // Non-owner clicking 放弃这次 must be rejected with zero mutation.
  const intruderDiscard = await svc2.action({
    operatorOpenId: "intruder",
    chatId: "mgr-dm",
    messageId: "form-1",
    value: discardBtn.behaviors[0].value,
  });
  assert.equal(intruderDiscard.toast?.type, "error");
  assert.equal(store2.get().operations[opAfterRestart.id]?.phase, "needs_reconciliation");

  // Clicking 放弃这次 discards/cancels the stuck operation cleanly.
  const discarded = await svc2.action({
    operatorOpenId: "owner",
    chatId: "mgr-dm",
    messageId: "form-1",
    value: discardBtn.behaviors[0].value,
  });
  assert.equal(discarded.card?.type, "raw");
  assert.equal(store2.get().operations[opAfterRestart.id]?.phase, "cancelled");
  assert.equal(registerCallsAfterRestart, 0, "discard must never auto-retry registration");

  // Clicking 放弃这次 a second time returns expired with zero side effects.
  const secondDiscard = await svc2.action({
    operatorOpenId: "owner",
    chatId: "mgr-dm",
    messageId: "form-1",
    value: discardBtn.behaviors[0].value,
  });
  assert.equal(secondDiscard.toast?.type, "error");
  assert.match(secondDiscard.toast?.content ?? "", /这张卡已过期/);
  assert.equal(registerCallsAfterRestart, 0);
});

test("P026-G-R02c 断点 3：会话 ID 已预留但未建出时重启（AGENT_UNKNOWN），显示未确认提示与「放弃这次」，不自动重试，点「放弃这次」作废", async t => {
  const root = await mkdtemp(join(tmpdir(), "p026g-rw1-r02c-"));
  const autoCreateRoot = join(root, "bots");
  await mkdir(autoCreateRoot);
  const store1 = new BotOperationsStore({ root });
  await store1.load();
  const sent1: { messageId: string; card: object }[] = [];
  const APP_NEW = "cli_0000000000002698";
  const credentials = new Map<string, any>();

  const svc1 = await createSetupService({
    appId: MANAGER_ID,
    locale: "zh-CN",
    store: store1,
    identity: () => ({ appId: MANAGER_ID, openId: "owner", verifiedAt: VERIFIED_AT }),
    catalog: async () => CATALOG,
    config: async () => ({ directories: { version: 1, directories: [], autoCreateRoot } }),
    send: async (_owner, card) => {
      const messageId = `form-${sent1.length + 1}`;
      sent1.push({ messageId, card });
      return { messageId, chatId: "mgr-dm" };
    },
    update: async () => {},
    registerApp: async opts => {
      await opts.onQRCodeReady({ url: "https://example.test/cp3", expireIn: 120 });
      return { client_id: APP_NEW, client_secret: "secret", user_info: { open_id: "owner" } };
    },
    secrets: appId => ({
      read: async () => credentials.get(appId) ?? null,
      write: async v => { credentials.set(appId, v); },
    }),
    sweepIntervalMs: 60_000,
  });

  await svc1.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const createBtn = buttonByDirection(sent1[0]!.card, "create")!;
  const click = {
    operatorOpenId: "owner",
    chatId: "mgr-dm",
    messageId: "form-1",
    value: createBtn.behaviors[0].value,
    formValue: { role: "断点三机器", providerModel: encodeProviderModel("codex", "gpt-5.4"), modeId: "full-access" },
  };
  await svc1.action(click);
  await waitUntil(() => Object.values(store1.get().operations).some(o => o.phase === "verifying_owner"), "reached verifying_owner");
  const op1 = Object.values(store1.get().operations)[0]!;

  // Capture checkpoint right after plannedAgentId is reserved before agent is created.
  let beforeAgentState: any;
  const directories = { version: 1, directories: [], autoCreateRoot };
  await provisionAgent({
    operations: store1,
    ownership: { updateOperations: m => store1.update(m) },
    directories,
    verified: { operationId: op1.id, appId: APP_NEW, ownerOpenId: "owner" },
    newId: () => "reserved-agent-cp3",
    host: {
      read: async () => {
        if (!beforeAgentState) beforeAgentState = store1.get();
        return { kind: "absent" };
      },
      create: async () => { throw new Error("simulated crash before create"); },
    },
  });
  await svc1.stop();
  await store1.close();

  // Restart with persisted state where plannedAgentId was reserved and agent is absent -> provisionAgent yields AGENT_UNKNOWN.
  const root2 = await mkdtemp(join(tmpdir(), "p026g-rw1-r02c-re-"));
  const store2 = new BotOperationsStore({ root: root2 });
  await store2.load();
  await store2.update(d => Object.assign(d, beforeAgentState));
  let createCallsAfterRestart = 0;
  const rec = await provisionAgent({
    operations: store2,
    ownership: { updateOperations: m => store2.update(m) },
    directories,
    verified: { operationId: op1.id, appId: APP_NEW, ownerOpenId: "owner" },
    host: {
      read: async () => ({ kind: "absent" }),
      create: async () => { createCallsAfterRestart++; throw new Error("must not repeat agent.create"); },
    },
  });
  assert.equal(rec.kind, "needs_reconciliation");
  assert.equal(store2.get().operations[op1.id]?.errorCode, "AGENT_UNKNOWN");
  assert.equal(createCallsAfterRestart, 0);

  let registerCallsAfterRestart = 0;
  const svc2 = await createSetupService({
    appId: MANAGER_ID,
    locale: "zh-CN",
    store: store2,
    identity: () => ({ appId: MANAGER_ID, openId: "owner", verifiedAt: VERIFIED_AT }),
    catalog: async () => CATALOG,
    config: async () => ({ directories }),
    send: async () => ({ messageId: "unexpected", chatId: "mgr-dm" }),
    update: async () => {},
    registerApp: async () => {
      registerCallsAfterRestart++;
      throw new Error("must not auto-retry registerApp");
    },
    secrets: () => ({ read: async () => null, write: async () => {} }),
    sweepIntervalMs: 60_000,
  });
  t.after(async () => {
    await svc2.stop();
    await store2.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    await rm(root2, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const res = await svc2.action(click);
  assert.equal(res.card?.type, "raw");
  const expectedCopy = "上次创建没有确认结果。请先在「我的机器人」里看看有没有「断点三机器」，再决定是否重新新建。";
  assert.ok(allTexts(res.card?.data).join("\n").includes(expectedCopy), `expected uncertain copy, got: ${JSON.stringify(allTexts(res.card?.data))}`);
  const discardBtn = buttonByText(res.card?.data, "放弃这次");
  assert.ok(discardBtn, "must render 放弃这次 button");
  assert.equal(registerCallsAfterRestart, 0);
  assert.equal(createCallsAfterRestart, 0);

  // Clicking 放弃这次 discards/cancels the stuck operation without auto-creating anything.
  const discarded = await svc2.action({
    operatorOpenId: "owner",
    chatId: "mgr-dm",
    messageId: "form-1",
    value: discardBtn.behaviors[0].value,
  });
  assert.equal(discarded.card?.type, "raw");
  assert.equal(store2.get().operations[op1.id]?.phase, "cancelled");
  assert.equal(registerCallsAfterRestart, 0);
  assert.equal(createCallsAfterRestart, 0);

  // Clicking 放弃这次 again returns expired with zero side effects.
  const secondDiscard = await svc2.action({
    operatorOpenId: "owner",
    chatId: "mgr-dm",
    messageId: "form-1",
    value: discardBtn.behaviors[0].value,
  });
  assert.equal(secondDiscard.toast?.type, "error");
  assert.match(secondDiscard.toast?.content ?? "", /这张卡已过期/);
  assert.equal(registerCallsAfterRestart, 0);
  assert.equal(createCallsAfterRestart, 0);
});

// ---------- G-R06: (推荐) only appears in create form, NOT in manager settings card ----------

test("P026-G-R06 modeLabel / providerModeOptions 区分新建表单（含推荐）与管家设置卡（不含推荐）", () => {
  const snap = createWizardSnapshot(CATALOG, { version: 1, directories: [], autoCreateRoot: "D:\\bots" });

  // Create form MUST show （推荐）
  const createCard = setupWizardCard({ locale: "zh-CN", formId: "f1", revision: 0, snapshot: snap, draft: { provider: "antigravity", model: "gemini-4-hydrogen" } });
  const createModes = nodes(createCard).find(n => n.tag === "select_static" && n.name === "modeId")!.options;
  assert.equal(createModes.find((o: Node) => o.value === "full-access").text.content, "直接执行 · 不用问我（推荐）");

  // Settings card MUST NOT show （推荐）
  const agProvider = snap.providers.find(p => p.id === "antigravity")!;
  const settingsCard = botSettingsCard({
    locale: "zh-CN",
    appId: "cli_0000000000002700",
    generation: "g1",
    name: "设置机器",
    provider: agProvider,
    current: { model: "gemini-4-hydrogen", thinkingOptionId: "high", modeId: "full-access" },
  });
  const settingsModes = nodes(settingsCard).find(n => n.tag === "select_static" && n.name === "modeId")!.options;
  assert.equal(settingsModes.find((o: Node) => o.value === "full-access").text.content, "直接执行 · 不用问我");
  assert.equal(JSON.stringify(settingsCard).includes("（推荐）"), false, "settings card must not contain （推荐）");

  // Direct API check on modeLabel / providerModeOptions options parameter
  assert.equal(modeLabel("codex", "full-access", "zh-CN"), "直接执行 · 不用问我（推荐）");
  assert.equal(modeLabel("codex", "full-access", "zh-CN", { recommended: false }), "直接执行 · 不用问我");
  assert.equal(modeLabel("terminal-claude", "bypassPermissions", "zh-CN", { recommended: false }), "直接执行 · 不用问我");
  assert.equal(modeLabel("antigravity", "full-access", "en", { recommended: false }), "Just do it · no approvals");
  const plainOpts = providerModeOptions(agProvider, "zh-CN", { recommended: false });
  assert.equal(plainOpts.find(o => o.id === "full-access")?.label, "直接执行 · 不用问我");
});

// ---------- Bonus from review: standalone managementRevision mismatch with identical generation ----------

test("P026-G-R04b managementRevision 单独变化（generation 相同）时点击被拒且慢刷新不 PATCH", async () => {
  let liveRev = "1".repeat(48);
  let prepareCalls = 0;
  const handler = createManagementHandler({
    appId: MANAGER_ID,
    locale: "zh-CN",
    identity: () => ({ appId: MANAGER_ID, openId: "owner", verifiedAt: VERIFIED_AT }),
    service: {
      list: async () => ({
        rows: [{
          appId: "cli_0000000000002700",
          name: "Alpha",
          status: "online",
          model: "m",
          cwd: "/a",
          generation: "same-gen",
          managementRevision: liveRev,
        }],
      }),
      revisions: () => ({ cli_0000000000002700: liveRev }),
      prepare: async () => { prepareCalls++; return { token: "t".repeat(48), inFlight: false, inFlightCount: 0 }; },
      bindConfirmation: async () => {},
      confirm: async () => {},
      cancel: async () => {},
      enable: async () => {},
    },
    send: async () => ({ chatId: "mgr-dm", messageId: "list-rev" }),
    update: async () => {},
  });

  liveRev = "2".repeat(48);
  const res = await handler.action({
    operatorOpenId: "owner",
    chatId: "mgr-dm",
    messageId: "list-rev",
    value: {
      action: "more",
      appId: "cli_0000000000002700",
      generation: "same-gen",
      managementRevision: "1".repeat(48),
    },
    option: "disable",
  });
  assert.equal(res.toast?.type, "error");
  assert.match(res.toast?.content ?? "", /这张卡已过期/);
  assert.equal(prepareCalls, 0);
});
