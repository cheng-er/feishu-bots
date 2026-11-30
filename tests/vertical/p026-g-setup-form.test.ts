import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createBotCoordinator } from "../../server/bots/coordinator.ts";
import { managementListCard } from "../../server/bots/management-cards.ts";
import { createManagerMenu, createSetupService } from "../../server/bots/manager-menu.ts";
import * as setupCards from "../../server/bots/setup-cards.ts";
import { CARD_ACTION_BUDGET_MS, cardActionHandler } from "../../server/channel/feishu/card-action.ts";
import { provisionAgent, type ProvisionAgentHost } from "../../server/paseo/provision-agent.ts";
import { createRuntime } from "../../server/runtime.ts";
import type { PreferenceSource } from "../../server/settings/preferences.ts";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";
import { createAutoDirectory } from "../../server/store/provision-directory.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { createWizardSnapshot, encodeProviderModel } from "../../shared/provision.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLark, wireCardAction, wireEvent } from "../fakes/fake-lark.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { readJsonIfPresent, waitUntil } from "../helpers/wait.ts";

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
  return nodes(card)
    .filter(n => (n.tag === "plain_text" || n.tag === "markdown") && typeof n.content === "string")
    .map(n => n.content as string);
}

function findButtons(card: unknown): Node[] {
  return nodes(card).filter(n => n.tag === "button");
}

function findSelect(card: unknown, name: string): Node | undefined {
  return nodes(card).find(n => n.tag === "select_static" && n.name === name);
}

function findInput(card: unknown, name: string): Node | undefined {
  return nodes(card).find(n => n.tag === "input" && n.name === name);
}

const VERIFIED_AT = "2026-11-29T08:00:00.000Z";
const MANAGER_ID = "cli_0000000000002600";
const CREATED_APP_ID = "cli_0000000000002699";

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
      { id: "read-only", label: "Read Only" }, // unlisted -> must be hidden by G5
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
      { id: "yolo", label: "YOLO" }, // unlisted -> must be hidden by G5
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
      { id: "dontAsk", label: "Don't ask" }, // unlisted -> must be hidden by G5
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

function zhPrefs(): PreferenceSource {
  return {
    read: async () => ({ status: "ready", values: { locale: "zh-CN" } }),
    subscribe: () => () => {},
  } as unknown as PreferenceSource;
}

async function createMenuFixture(
  t: TestContext,
  opts: {
    catalogFn?: () => Promise<unknown>;
    startFn?: (operationId: string, isCurrent: () => boolean) => Promise<unknown>;
    now?: () => number;
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "p026g-form-"));
  const autoRoot = join(root, "bots");
  await mkdir(autoRoot, { recursive: true });
  const store = new BotOperationsStore({ root });
  await store.load();
  let seq = 0;
  const sent: { owner: string; card: Node; messageId: string }[] = [];
  const patched: { messageId: string; card: Node }[] = [];
  const startedOps: string[] = [];

  const ports = {
    appId: MANAGER_ID,
    locale: "zh-CN" as const,
    store,
    now: opts.now,
    identity: () => ({ appId: MANAGER_ID, openId: "owner", verifiedAt: VERIFIED_AT }),
    config: async () => ({ directories: { version: 1, directories: [], autoCreateRoot: autoRoot } }),
    catalog: opts.catalogFn ?? (async () => THREE_PROVIDERS_CATALOG),
    send: async (owner: string, card: object) => {
      const messageId = `msg-${sent.length + 1}`;
      sent.push({ owner, card: card as Node, messageId });
      return { messageId, chatId: "private-dm" };
    },
    update: async (messageId: string, card: object) => {
      patched.push({ messageId, card: card as Node });
    },
    start: opts.startFn ?? (async (opId: string) => { startedOps.push(opId); }),
    cancel: async () => {},
    randomId: () => `id-${++seq}`,
  };
  const wizard = createManagerMenu(ports);
  t.after(async () => {
    await wizard.stop();
    await store.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, autoRoot, store, wizard, ports, sent, patched, startedOps };
}

test("P026-G-09 新建表单填好点「创建」：同一张卡依次变成「正在创建…」、确认链接、「已创建」，全程不另发卡；连点只执行一次，重启对账不重复创建", async t => {
  const root = await mkdtemp(join(tmpdir(), "p026g-09-"));
  const autoRoot = join(root, "bots");
  await mkdir(autoRoot, { recursive: true });
  const store = new BotOperationsStore({ root });
  await store.load();

  let registerCalls = 0;
  const qrGate = Promise.withResolvers<void>();
  const confirmGate = Promise.withResolvers<void>();
  const sent: { owner: string; card: Node; messageId: string }[] = [];
  const patched: { messageId: string; card: Node }[] = [];
  const secrets = new Map<string, { appId: string; appSecret: string }>();
  let seq = 0;

  const setup = await createSetupService({
    appId: MANAGER_ID,
    locale: "zh-CN",
    store,
    identity: () => ({ appId: MANAGER_ID, openId: "owner", verifiedAt: VERIFIED_AT }),
    config: async () => ({ directories: { version: 1, directories: [], autoCreateRoot: autoRoot } }),
    catalog: async () => THREE_PROVIDERS_CATALOG,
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
    registerApp: async opts => {
      registerCalls++;
      await qrGate.promise;
      await opts.onQRCodeReady({ url: "https://open.feishu.cn/page/launcher?user_code=G09", expireIn: 300 });
      await confirmGate.promise;
      return {
        client_id: CREATED_APP_ID,
        client_secret: "fixture-secret",
        user_info: { open_id: "owner" },
      };
    },
    randomId: () => `g09-${++seq}`,
    sweepIntervalMs: 60_000,
  });

  t.after(async () => {
    qrGate.resolve();
    confirmGate.resolve();
    await setup.stop();
    await store.close();
    await rm(root, { recursive: true, force: true });
  });

  // 1. Open single-page create form
  await setup.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  assert.equal(sent.length, 1, "opening create form must send exactly 1 card");
  const formCard = sent[0]!.card;
  const formMsgId = sent[0]!.messageId;
  assert.equal(formCard.header?.subtitle, undefined, "single form must NOT have 第 1/2 步 subtitle");
  assert.ok(findInput(formCard, "role"), "single form must have role input");
  assert.ok(findSelect(formCard, "providerModel"), "single form must have providerModel select");
  assert.ok(findSelect(formCard, "modeId"), "single form must have modeId select");
  const formText = allTexts(formCard).join("\n");
  assert.match(formText, /自动新建/, "single form must show auto-created directory grey note");
  assert.equal(JSON.stringify(formCard).includes(autoRoot), false, "must never leak filesystem path");

  const createBtn = findButtons(formCard).find(b => b.form_action_type === "submit");
  assert.ok(createBtn, "single form must have submit button");
  assert.equal(createBtn.text?.content, "创建", "submit button label must be 「创建」");

  // 2. Click 「创建」 twice rapidly (L-ONE-OPERATION): must transition IN PLACE to 「正在创建…」 and register strictly once
  const clickPayload = {
    operatorOpenId: "owner",
    chatId: "private-dm",
    messageId: formMsgId,
    value: createBtn.behaviors[0].value,
    formValue: {
      role: "研发助手",
      providerModel: encodeProviderModel("codex", "gpt-5.4"),
      modeId: "full-access",
    },
  };
  const [res1, res2] = await Promise.all([setup.action(clickPayload), setup.action(clickPayload)]);
  const creatingCard = res1.card?.data ?? res2.card?.data;
  assert.ok(creatingCard, "clicking 创建 must immediately return in-place creating card");
  const creatingText = allTexts(creatingCard).join("\n");
  assert.match(creatingText, /正在创建…/, `step 1 must show 「正在创建…」, got:\n${creatingText}`);
  assert.equal(findButtons(creatingCard).length, 0, "creating card must have no interactive buttons");
  assert.equal(sent.length, 1, "still only 1 card ever sent");

  // 3. Confirmation link arrives -> SAME card PATCHed in place (ZERO extra send)
  qrGate.resolve();
  await waitUntil(() => patched.some(p => p.messageId === formMsgId && allTexts(p.card).join("\n").includes("按提示点三次确认")) && Object.values(store.get().operations)[0]?.confirmationMessageId === formMsgId, "confirmation card patched onto original message");
  assert.equal(sent.length, 1, "confirmation link must PATCH original card, NEVER send a second card");
  const confirmPatch = patched.find(p => p.messageId === formMsgId && allTexts(p.card).join("\n").includes("按提示点三次确认"))!;
  assert.match(allTexts(confirmPatch.card).join("\n"), /按提示点三次确认，看到「创建成功」后关掉页面/);
  const op = Object.values(store.get().operations)[0]!;
  assert.equal(op.confirmationMessageId, formMsgId, "confirmationMessageId must reuse formMessageId");
  assert.equal(registerCalls, 1, "L-ONE-OPERATION: rapid double-click on 创建 must call registerApp strictly once");

  // 4. Owner confirms on Feishu -> starting card PATCHes SAME message; final setupResultCard shows 「已创建」
  confirmGate.resolve();
  await waitUntil(() => store.get().operations[op.id]?.phase === "verifying_owner", "registration completed");
  await waitUntil(() => patched.some(p => p.messageId === formMsgId && allTexts(p.card).join("\n").includes("正在启动机器人")), "starting card patched onto original message");
  assert.equal(sent.length, 1, "entire flow must never send a second card");

  const finalCard = setupCards.setupResultCard({ locale: "zh-CN", state: "created", name: "研发助手", appId: CREATED_APP_ID });
  assert.match(allTexts(finalCard).join("\n"), /已创建/, `final result card must show 「已创建」, got:\n${allTexts(finalCard).join("\n")}`);

  // 5. L-READBACK-FIRST: restarting during creating_agent reconciles by original ID without creating a duplicate agent
  let agentCreateCalls = 0;
  let agentReadCalls = 0;
  const host: ProvisionAgentHost = {
    read: async id => {
      agentReadCalls++;
      return {
        kind: "found",
        agent: {
          id,
          cwd: op.cwd,
          background: true,
          archived: false,
          operationId: op.id,
          appId: CREATED_APP_ID,
          ownerOpenId: "owner",
          config: { provider: "codex/gpt-5.4", modeId: "full-access", thinkingOptionId: "high" },
        },
      };
    },
    create: async () => { agentCreateCalls++; },
  };
  await store.update(draft => {
    const row = draft.operations[op.id]!;
    row.phase = "creating_agent";
    row.plannedAgentId = "agent-existing-g09";
    row.agentIdempotencyKey = "idem-g09";
    row.creatorOpenId = "owner";
    row.agentOwnerOpenId = "owner";
  });
  await createAutoDirectory(autoRoot, op.cwd, op.id);
  const reconciled = await provisionAgent({
    operations: store,
    ownership: {
      updateOperations: mutator => store.update(mutator),
    },
    host,
    verified: { operationId: op.id, appId: CREATED_APP_ID, ownerOpenId: "owner" },
    directories: { version: 1, directories: [], autoCreateRoot: autoRoot },
  });
  assert.equal(agentReadCalls, 1, "must read back existing agent by original plannedAgentId first");
  assert.equal(agentCreateCalls, 0, "L-READBACK-FIRST: must NOT create duplicate agent when readback finds existing one");
  assert.equal(reconciled.kind, "ready");
  assert.equal(reconciled.target.agentId, "agent-existing-g09");
});

function findSelectWithFormFlag(
  root: unknown,
  name: string,
  insideForm = false,
): { node: Node; insideForm: boolean } | undefined {
  if (Array.isArray(root)) {
    for (const item of root) {
      const hit = findSelectWithFormFlag(item, name, insideForm);
      if (hit) return hit;
    }
    return undefined;
  }
  if (!root || typeof root !== "object") return undefined;
  const rec = root as Node;
  if (rec.tag === "select_static" && rec.name === name) return { node: rec, insideForm };
  const nextInsideForm = insideForm || rec.tag === "form";
  for (const value of Object.values(rec)) {
    const hit = findSelectWithFormFlag(value, name, nextInsideForm);
    if (hit) return hit;
  }
  return undefined;
}

test("P026-G-10 表单外把厂商从 GPT 换成 Gemini：权限下拉换成 antigravity 的 5 项，名字没丢", async t => {
  const f = await createMenuFixture(t);
  await f.wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const initialCard = f.sent[0]!.card;
  const msgId = f.sent[0]!.messageId;

  const pmHit0 = findSelectWithFormFlag(initialCard, "providerModel");
  assert.ok(pmHit0, "providerModel select must exist");
  assert.equal(pmHit0.insideForm, false, "P026-G6: providerModel select must be outside any form container so Feishu fires its callback");
  const pmSelect0 = pmHit0.node;
  const pmCallback0 = pmSelect0.behaviors?.find((b: Node) => b.type === "callback");
  assert.ok(pmCallback0, "providerModel select must carry a callback behavior to switch modes in place");

  // First switch to Codex (GPT) while typing name "小助手"
  const toCodex = await f.wizard.action({
    operatorOpenId: "owner",
    chatId: "private-dm",
    messageId: msgId,
    value: pmCallback0.value,
    option: encodeProviderModel("codex", "gpt-5.4"),
    formValue: { role: "小助手" },
  });
  assert.equal(toCodex.card?.type, "raw");
  assert.equal(f.sent.length, 1, "switching provider must update in place, never send a new card");
  const codexCard = toCodex.card.data as Node;
  assert.equal(findInput(codexCard, "role")?.default_value, "小助手");
  assert.deepEqual(
    findSelect(codexCard, "modeId")?.options.map((o: Node) => [o.value, o.text.content]),
    EXPECTED_G5_TABLE.codex,
  );
  assert.equal(findSelect(codexCard, "modeId")?.initial_option, "full-access");

  // Now switch from GPT (codex) to Gemini (antigravity)
  const pmSelect1 = findSelect(codexCard, "providerModel")!;
  const toGemini = await f.wizard.action({
    operatorOpenId: "owner",
    chatId: "private-dm",
    messageId: msgId,
    value: pmSelect1.behaviors[0].value,
    option: encodeProviderModel("antigravity", "gemini-4-hydrogen"),
    formValue: { role: "小助手" },
  });
  assert.equal(toGemini.card?.type, "raw");
  assert.equal(f.sent.length, 1, "switching provider must update in place");
  const geminiCard = toGemini.card.data as Node;
  assert.equal(findInput(geminiCard, "role")?.default_value, "小助手", "typed name must NOT be lost when switching provider");
  assert.deepEqual(
    findSelect(geminiCard, "modeId")?.options.map((o: Node) => [o.value, o.text.content]),
    EXPECTED_G5_TABLE.antigravity,
    "mode dropdown must switch to antigravity's 5 Chinese options",
  );
  assert.equal(findSelect(geminiCard, "modeId")?.initial_option, "full-access");

  // Button value must carry the draft values along with the card
  const createBtn = findButtons(geminiCard).find(b => b.form_action_type === "submit")!;
  assert.equal(createBtn.behaviors[0].value.draft?.role, "小助手");
  assert.equal(createBtn.behaviors[0].value.draft?.provider, "antigravity");
  assert.equal(createBtn.behaviors[0].value.draft?.model, "gemini-4-hydrogen");
});

test("P026-G-11 表单填到一半插件重启，再点「创建」：用卡上的值照常创建", async t => {
  const f = await createMenuFixture(t);
  await f.wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const initialCard = f.sent[0]!.card;
  const msgId = f.sent[0]!.messageId;

  // User fills name and switches to terminal-claude
  const pmSelect = findSelect(initialCard, "providerModel")!;
  const pmCallback = pmSelect.behaviors?.find((b: Node) => b.type === "callback");
  assert.ok(pmCallback, "providerModel select must support callback");
  const switched = await f.wizard.action({
    operatorOpenId: "owner",
    chatId: "private-dm",
    messageId: msgId,
    value: pmCallback.value,
    option: encodeProviderModel("terminal-claude", "claude-sonnet-4"),
    formValue: { role: "半路重启Bot" },
  });
  assert.equal(switched.card?.type, "raw");
  const cardBeforeRestart = switched.card.data as Node;
  const createBtn = findButtons(cardBeforeRestart).find(b => b.form_action_type === "submit")!;
  assert.equal(createBtn.behaviors[0].value.draft?.role, "半路重启Bot");

  // Simulate full plugin restart (stop menu, close store, reload store, create fresh menu)
  await f.wizard.stop();
  await f.store.close();
  const reopenedStore = new BotOperationsStore({ root: f.root });
  await reopenedStore.load();
  const restartedStarted: string[] = [];
  const restartedMenu = createManagerMenu({
    ...f.ports,
    store: reopenedStore,
    start: async opId => { restartedStarted.push(opId); },
  });
  t.after(async () => {
    await restartedMenu.stop();
    await reopenedStore.close();
  });

  // Click 「创建」 after restart using card's values (even if formValue only provides modeId or full fields)
  const submitRes = await restartedMenu.action({
    operatorOpenId: "owner",
    chatId: "private-dm",
    messageId: msgId,
    value: createBtn.behaviors[0].value,
    formValue: {
      role: "半路重启Bot",
      providerModel: encodeProviderModel("terminal-claude", "claude-sonnet-4"),
      modeId: "acceptEdits",
    },
  });
  assert.equal(submitRes.card?.type, "raw");
  assert.match(allTexts(submitRes.card.data).join("\n"), /正在创建…/);

  await waitUntil(() => restartedStarted.length === 1, "post-restart submit must start provisioning");
  const disk = await readJsonIfPresent<any>(join(f.root, "bot-operations.v1.json"));
  const op = Object.values(disk.operations)[0] as any;
  assert.equal(op.name, "半路重启Bot");
  assert.equal(op.provider, "terminal-claude");
  assert.equal(op.model, "claude-sonnet-4");
  assert.equal(op.modeId, "acceptEdits");
  assert.equal(op.directoryKey, "__auto__");
});

test("P026-G-12 重新点「新建机器人」后直接发新表单，再点旧表单回「这张卡已过期」", async t => {
  const f = await createMenuFixture(t);
  await f.wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  assert.equal(f.sent.length, 1);
  const oldCard = f.sent[0]!.card;
  const oldMsgId = f.sent[0]!.messageId;
  const oldCreateBtn = findButtons(oldCard).find(b => b.form_action_type === "submit")!;

  // Tap 「新建机器人」 again -> sends a NEW form card directly (NO incomplete prompt card!)
  await f.wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  assert.equal(f.sent.length, 2, "must send a new form card");
  const newCard = f.sent[1]!.card;
  const newMsgId = f.sent[1]!.messageId;
  assert.equal(JSON.stringify(newCard).includes("new_bot_prompt"), false, "must NOT send incomplete prompt card");
  assert.equal(allTexts(newCard).join("\n").includes("上次没有建完"), false, "must NOT show incomplete prompt wording");
  assert.ok(findInput(newCard, "role"), "second card must be a fresh single-page form");

  // Click old form -> returns 「这张卡已过期」 and creates ZERO operations
  const oldClick = await f.wizard.action({
    operatorOpenId: "owner",
    chatId: "private-dm",
    messageId: oldMsgId,
    value: oldCreateBtn.behaviors[0].value,
    formValue: {
      role: "旧表单Bot",
      providerModel: encodeProviderModel("codex", "gpt-5.4"),
      modeId: "full-access",
    },
  });
  assert.equal(oldClick.toast?.type, "error");
  assert.equal(oldClick.toast?.content, "这张卡已过期");
  assert.equal(Object.keys(f.store.get().operations).length, 0, "clicking expired form must not create operation");
  assert.equal(f.startedOps.length, 0);

  // Clicking the NEW form works normally
  const newCreateBtn = findButtons(newCard).find(b => b.form_action_type === "submit")!;
  const newClick = await f.wizard.action({
    operatorOpenId: "owner",
    chatId: "private-dm",
    messageId: newMsgId,
    value: newCreateBtn.behaviors[0].value,
    formValue: {
      role: "新表单Bot",
      providerModel: encodeProviderModel("antigravity", "gemini-4-hydrogen"),
      modeId: "full-access",
    },
  });
  assert.equal(newClick.card?.type, "raw");
  await waitUntil(() => f.startedOps.length === 1, "new form must submit and start normally");
});

test("P026-G-13 三家的权限下拉严格照 G5 表，无重复、无英文、表外 mode 不显示；欢迎卡与「我的机器人」列表也用该表", () => {
  const api = setupCards as Record<string, any>;
  assert.equal(typeof api.modeLabel, "function", "setup-cards.ts must export modeLabel(provider, modeId)");

  // Verify every single entry in G5 table + unlisted/prototype-safe rejections
  for (const [provider, entries] of Object.entries(EXPECTED_G5_TABLE)) {
    for (const [modeId, expectedLabel] of entries) {
      assert.equal(api.modeLabel(provider, modeId), expectedLabel, `modeLabel(${provider}, ${modeId})`);
    }
  }
  assert.equal(api.modeLabel("codex", "read-only"), null, "unlisted codex mode must return null");
  assert.equal(api.modeLabel("antigravity", "yolo"), null, "unlisted antigravity mode must return null");
  assert.equal(api.modeLabel("terminal-claude", "dontAsk"), null, "unlisted terminal-claude mode must return null");
  assert.equal(api.modeLabel("__proto__", "auto"), null, "prototype key must return null");
  assert.equal(api.modeLabel("codex", "toString"), null, "prototype method name must return null");

  // Verify dropdown rendering for all 3 providers
  const snapshot = createWizardSnapshot(THREE_PROVIDERS_CATALOG, {
    version: 1,
    directories: [],
    autoCreateRoot: "D:\\Bots",
  });
  const expectedDefaultMode: Record<string, string> = {
    codex: "full-access",
    antigravity: "full-access",
    "terminal-claude": "bypassPermissions",
  };
  const sampleModel: Record<string, string> = {
    codex: "gpt-5.4",
    antigravity: "gemini-4-hydrogen",
    "terminal-claude": "claude-sonnet-4",
  };

  for (const provider of ["codex", "antigravity", "terminal-claude"] as const) {
    const card = setupCards.setupWizardCard({
      locale: "zh-CN",
      formId: `f-${provider}`,
      revision: 0,
      step: 1,
      snapshot,
      draft: { provider, model: sampleModel[provider] },
    });
    const modeSelect = findSelect(card, "modeId")!;
    assert.ok(modeSelect, `${provider} must render modeId select`);
    const pairs = modeSelect.options.map((o: Node) => [o.value, o.text.content]);
    assert.deepEqual(pairs, EXPECTED_G5_TABLE[provider], `${provider} options must match G5 table exactly`);
    assert.equal(modeSelect.initial_option, expectedDefaultMode[provider], `${provider} default must be 直接执行`);
    const labels = pairs.map(([, label]: [string, string]) => label);
    assert.equal(new Set(labels).size, labels.length, `${provider} must have zero duplicate labels`);
    for (const label of labels) {
      assert.doesNotMatch(label, /[A-Za-z]/, `${provider} zh-CN label must contain no English: ${label}`);
    }
  }

  // Verify welcome card uses G5 table
  assert.equal((setupCards.formatWelcomeMode as any)("auto", "Auto", "zh-CN", "codex"), "需要时问我");
  assert.equal((setupCards.formatWelcomeMode as any)("auto-review", "Auto Review", "zh-CN", "codex"), "自动审核");
  assert.equal((setupCards.formatWelcomeMode as any)("accept-edits", "Accept edits", "zh-CN", "antigravity"), "改文件不问");
  assert.equal((setupCards.formatWelcomeMode as any)("auto", "Auto", "zh-CN", "antigravity"), "自动判断");
  assert.equal((setupCards.formatWelcomeMode as any)("bypassPermissions", "Bypass", "zh-CN", "terminal-claude"), "直接执行");

  // Verify 「我的机器人」 list card displays G5 mode labels and hides unlisted modes
  const listCard = managementListCard([
    {
      appId: "cli_0000000000000001",
      name: "CodexBot",
      status: "online",
      model: "gpt-5.4",
      cwd: "/a",
      generation: "g1",
      provider: "codex",
      modeId: "auto-review",
    },
    {
      appId: "cli_0000000000000002",
      name: "ClaudeBot",
      status: "online",
      model: "claude-sonnet-4",
      cwd: "/b",
      generation: "g2",
      provider: "terminal-claude",
      modeId: "acceptEdits",
    },
    {
      appId: "cli_0000000000000003",
      name: "UnlistedBot",
      status: "online",
      model: "gpt-5.4",
      cwd: "/c",
      generation: "g3",
      provider: "codex",
      modeId: "read-only",
    },
  ], { locale: "zh-CN" });
  const listText = allTexts(listCard).join("\n");
  assert.ok(listText.includes("自动审核"), `list card must show codex/auto-review G5 label, got:\n${listText}`);
  assert.ok(listText.includes("改文件不问"), `list card must show terminal-claude/acceptEdits G5 label, got:\n${listText}`);
  assert.equal(listText.includes("read-only"), false, "list card must not show unlisted mode ID");
});

test("P026-G-14 名字不合法（空、太长、控制字符）：toast 提示，卡片不变，草稿不丢，改合法后原卡可提交", async t => {
  const f = await createMenuFixture(t);
  await f.wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const initialCard = f.sent[0]!.card;
  const msgId = f.sent[0]!.messageId;

  // Switch provider to codex with an existing draft first so we can prove draft survives invalid submission
  const pmSelect = findSelect(initialCard, "providerModel")!;
  const pmCallback = pmSelect.behaviors?.find((b: Node) => b.type === "callback");
  assert.ok(pmCallback);
  const switched = await f.wizard.action({
    operatorOpenId: "owner",
    chatId: "private-dm",
    messageId: msgId,
    value: pmCallback.value,
    option: encodeProviderModel("codex", "gpt-5.4"),
    formValue: { role: "原草稿" },
  });
  const formCard = switched.card!.data as Node;
  const createBtn = findButtons(formCard).find(b => b.form_action_type === "submit")!;
  const formId = createBtn.behaviors[0].value.formId;
  const revBefore = f.store.get().wizardForms![formId]!.revision;

  const invalidNames = ["", "   ", "两行\n名字", "Bot\u0007", "字".repeat(201)];
  for (const badRole of invalidNames) {
    const res = await f.wizard.action({
      operatorOpenId: "owner",
      chatId: "private-dm",
      messageId: msgId,
      value: createBtn.behaviors[0].value,
      formValue: {
        role: badRole,
        providerModel: encodeProviderModel("codex", "gpt-5.4"),
        modeId: "auto-review",
      },
    });
    assert.equal(res.toast?.type, "error", `expected error toast for ${JSON.stringify(badRole)}`);
    assert.equal(res.card, undefined, `card must remain unchanged for ${JSON.stringify(badRole)}`);
    const persisted = f.store.get().wizardForms![formId]!;
    assert.equal(persisted.revision, revBefore, "revision must not change on invalid name");
    assert.equal(persisted.draft.provider, "codex", "provider draft must not be lost");
    assert.equal(persisted.draft.role, "原草稿", "previous draft role must not be lost");
  }
  assert.equal(Object.keys(f.store.get().operations).length, 0);
  assert.equal(f.startedOps.length, 0);

  // Fixing the name on the SAME card succeeds without reopening
  const okRes = await f.wizard.action({
    operatorOpenId: "owner",
    chatId: "private-dm",
    messageId: msgId,
    value: createBtn.behaviors[0].value,
    formValue: {
      role: "合法机器人",
      providerModel: encodeProviderModel("codex", "gpt-5.4"),
      modeId: "auto-review",
    },
  });
  assert.equal(okRes.card?.type, "raw");
  assert.match(allTexts(okRes.card.data).join("\n"), /正在创建…/);
  await waitUntil(() => f.startedOps.length === 1, "fixed submission must proceed");
});

test("P026-G-16 新建表单名字带特殊字符（__proto__、引号、emoji）：照常显示和保存，卡片不坏", async t => {
  const trickyName = `__proto__ "研发" '助手' 🚀 *bold* <tag>`;
  const f = await createMenuFixture(t);
  await f.wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const initialCard = f.sent[0]!.card;
  const msgId = f.sent[0]!.messageId;

  const pmSelect = findSelect(initialCard, "providerModel")!;
  const pmCallback = pmSelect.behaviors?.find((b: Node) => b.type === "callback");
  assert.ok(pmCallback);
  const switched = await f.wizard.action({
    operatorOpenId: "owner",
    chatId: "private-dm",
    messageId: msgId,
    value: pmCallback.value,
    option: encodeProviderModel("codex", "gpt-5.4"),
    formValue: { role: trickyName },
  });
  assert.equal(switched.card?.type, "raw");
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(switched.card.data)));
  assert.equal(findInput(switched.card.data, "role")?.default_value, trickyName);

  const createBtn = findButtons(switched.card.data).find(b => b.form_action_type === "submit")!;
  const submitted = await f.wizard.action({
    operatorOpenId: "owner",
    chatId: "private-dm",
    messageId: msgId,
    value: createBtn.behaviors[0].value,
    formValue: {
      role: trickyName,
      providerModel: encodeProviderModel("codex", "gpt-5.4"),
      modeId: "full-access",
    },
  });
  assert.equal(submitted.card?.type, "raw");
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(submitted.card.data)));
  await waitUntil(() => f.startedOps.length === 1, "special-char bot must be accepted");
  const op = Object.values(f.store.get().operations)[0]!;
  assert.equal(op.name, trickyName, "special-char name must be stored verbatim");

  // Created card also handles trickyName safely without corrupting JSON
  const createdCard = setupCards.setupResultCard({ locale: "zh-CN", state: "created", name: trickyName, appId: CREATED_APP_ID });
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(createdCard)));
  assert.ok(allTexts(createdCard).join("\n").includes(trickyName));
});

test("P026-G-15 新建表单慢处理超过 2.5 秒时走 PATCH；期间表单作废则不 PATCH", async t => {
  const clock = new FakeClock();
  let slowGate: ReturnType<typeof Promise.withResolvers<void>> | null = null;
  const f = await createMenuFixture(t, {
    now: () => Date.parse(clock.now()),
    catalogFn: async () => {
      if (slowGate) await slowGate.promise;
      return THREE_PROVIDERS_CATALOG;
    },
  });
  await f.wizard.menu({ eventKey: "new_bot", operatorOpenId: "owner" });
  const formCard = f.sent[0]!.card;
  const msgId = f.sent[0]!.messageId;
  const pmSelect = findSelect(formCard, "providerModel")!;
  const pmCallback = pmSelect.behaviors?.find((b: Node) => b.type === "callback");
  assert.ok(pmCallback);

  const wrapped = cardActionHandler(action => f.wizard.action(action), { clock, budgetMs: CARD_ACTION_BUDGET_MS });

  // Subcase A: provider switch takes > 2.5s -> times out callback, then PATCHes updated card in place
  slowGate = Promise.withResolvers<void>();
  const rawEvt = wireCardAction(pmCallback.value, { openId: "owner", chatId: "private-dm", messageId: msgId, eventId: "slow-form-1" });
  (rawEvt.event.action as any).option = encodeProviderModel("codex", "gpt-5.4");
  (rawEvt.event.action as any).form_value = { role: "慢切厂商Bot" };
  const ackPromise = wrapped(rawEvt);
  clock.advance(2500);
  const ack = await ackPromise as Record<string, any>;
  assert.deepEqual(ack, { toast: { type: "info", content: "正在处理，请稍候…" } });
  clock.advance(400);
  slowGate.resolve();
  slowGate = null;
  await waitUntil(() => f.patched.some(p => p.messageId === msgId && allTexts(p.card).join("\n").includes("自动审核")), "slow provider switch must PATCH updated form card");

  // Subcase B: slow provider switch invalidated by opening a new form during wait -> must NOT PATCH old form with fresh options
  const updatedCard = f.patched.at(-1)!.card;
  const pmSelect2 = findSelect(updatedCard, "providerModel")!;
  const beforePatches = f.patched.length;
  slowGate = Promise.withResolvers<void>();
  const rawEvt2 = wireCardAction(pmSelect2.behaviors[0].value, { openId: "owner", chatId: "private-dm", messageId: msgId, eventId: "slow-form-2" });
  (rawEvt2.event.action as any).option = encodeProviderModel("antigravity", "gemini-4-hydrogen");
  (rawEvt2.event.action as any).form_value = { role: "将被作废Bot" };
  const ack2Promise = wrapped(rawEvt2);
  clock.advance(2600);
  await ack2Promise;

  // Close old form directly in store (simulating newer form / expiration while slow action waited)
  await f.store.update(d => {
    for (const wf of Object.values(d.wizardForms ?? {})) wf.closed = true;
  });
  const patchesBeforeResolve = f.patched.length;
  slowGate.resolve();
  slowGate = null;
  for (let i = 0; i < 15; i++) await Promise.resolve();
  // Ensure no post-close provider-switch form card was patched onto old msgId
  const extraPatches = f.patched.slice(patchesBeforeResolve).filter(p => p.messageId === msgId && findSelect(p.card, "modeId"));
  assert.equal(extraPatches.length, 0, "must NOT PATCH invalidated old form after slow wait");
  assert.ok(patchesBeforeResolve >= beforePatches);
});
