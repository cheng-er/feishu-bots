// P026-Q: Answer all agent questions on mobile (multi-question, multi-select, >5 options, open-text, restart & stale guards).
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { approvalChoices, newApproval, renderApprovalCard } from "../../server/core/approval.ts";
import { createJob } from "../../server/core/jobs.ts";
import { renderQuestionCard } from "../../server/cards/question-card.ts";
import { createRoleRuntime, createRuntime } from "../../server/runtime.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { writeAppSecret } from "../../server/store/secret-store.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { zhCN } from "../../shared/i18n/zh-CN.ts";
import { preferences } from "../../shared/settings.ts";
import type { PluginState } from "../../shared/state.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLarkHttp } from "../fakes/fake-lark-http.ts";
import { wireCardAction, wireEvent } from "../fakes/fake-lark.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { FakeSettings } from "../fakes/fake-settings.ts";
import { readJsonIfPresent } from "../helpers/wait.ts";

type CardNode = Record<string, any>;

function nodes(card: unknown, out: CardNode[] = []): CardNode[] {
  if (Array.isArray(card)) {
    for (const item of card) nodes(item, out);
  } else if (card && typeof card === "object") {
    const rec = card as CardNode;
    if (typeof rec.tag === "string") out.push(rec);
    for (const value of Object.values(rec)) nodes(value, out);
  }
  return out;
}

const buttonsOf = (card: unknown) => nodes(card).filter(n => n.tag === "button");
const buttonByText = (card: unknown, label: string) => buttonsOf(card).find(b => b.text?.content === label);
const selectsOf = (card: unknown) => nodes(card).filter(n => n.tag === "select_static");
const multiSelectsOf = (card: unknown) => nodes(card).filter(n => n.tag === "multi_select_static");
const plainTexts = (card: unknown) => nodes(card).filter(n => n.tag === "plain_text").map(n => String(n.content));
const markdowns = (card: unknown) => nodes(card).filter(n => n.tag === "markdown").map(n => String(n.content));
const headerTitle = (card: CardNode) => String(card?.header?.title?.content ?? "");
const callbackValue = (node: CardNode | undefined) =>
  node?.behaviors?.find((b: CardNode) => b.type === "callback")?.value;

function makeQuestionPerm(
  id: string,
  questions: Array<{ header?: string | null; question: string; options?: string[]; multiSelect?: boolean }>,
) {
  return {
    id,
    kind: "question",
    name: "AskUserQuestion",
    input: {
      questions: questions.map(q => ({
        header: q.header ?? undefined,
        question: q.question,
        options: (q.options ?? []).map(label => ({ label })),
        multiSelect: q.multiSelect === true,
      })),
    },
  };
}

function makeWireMessage(opts: {
  id: string;
  chatId: string;
  chatType: "p2p" | "group";
  text: string;
  openId?: string;
  mentionBotId?: string | null;
  threadId?: string;
  rootId?: string;
  appId?: string;
  createTime?: string;
}) {
  const mentions = opts.mentionBotId
    ? [{ key: "@_bot", name: "Bot", id: { open_id: opts.mentionBotId }, mentioned_type: "bot" }]
    : [];
  const rawText = opts.mentionBotId ? `@_bot ${opts.text}` : opts.text;
  const raw = wireEvent({
    sender: { sender_id: { open_id: opts.openId ?? "owner" }, sender_type: "user" },
    message: {
      message_id: opts.id,
      chat_id: opts.chatId,
      chat_type: opts.chatType,
      message_type: "text",
      create_time: opts.createTime ?? "1767225600000",
      content: JSON.stringify({ text: rawText }),
      mentions,
      ...(opts.threadId ? { thread_id: opts.threadId } : {}),
      ...(opts.rootId ? { root_id: opts.rootId } : {}),
    },
  });
  return opts.appId ? { ...raw, header: { ...raw.header, event_id: "ev-" + opts.id, app_id: opts.appId } } : {
    ...raw,
    header: { ...raw.header, event_id: "ev-" + opts.id },
  };
}

function makeWireCard(
  value: unknown,
  opts: {
    openId?: string;
    chatId?: string;
    messageId?: string;
    eventId?: string;
    formValue?: Record<string, unknown>;
    option?: string;
    appId?: string;
  },
) {
  const raw = wireCardAction(value, opts) as any;
  if (opts.formValue !== undefined) raw.event.action.form_value = opts.formValue;
  if (opts.option !== undefined) {
    raw.event.action.tag = "select_static";
    raw.event.action.option = opts.option;
  }
  if (opts.appId) raw.header.app_id = opts.appId;
  return raw;
}

let appCounter = 700;
function nextAppId() {
  return `cli_${String(++appCounter).padStart(16, "0")}`;
}

async function setupLegacy(
  t: TestContext,
  opts: { chatId?: string; chatType?: "p2p" | "group"; locale?: "zh-CN" | "en"; withStop?: boolean } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "p026q-legacy-"));
  const chatId = opts.chatId ?? "oc_q_chat";
  const appId = nextAppId();
  const clock = new FakeClock("2026-11-29T08:00:00.000Z");
  const paseo = new FakePaseo(clock);
  paseo.finish = "permission";
  paseo.responseItems = [];
  let activeBusy = true;
  let canceledCount = 0;
  if (opts.withStop) {
    (paseo as any).stopSnapshot = async () => ({ archived: false, busy: activeBusy, activeTurnId: activeBusy ? "turn-1" : null });
    (paseo as any).turnOf = async () => "turn-1";
    (paseo as any).turnOrigin = async () => ({ kind: "ours", turnId: "turn-1" });
    (paseo as any).cancelAgent = async () => {
      canceledCount++;
      activeBusy = false;
      paseo.pendingPermissionsByAgent.delete("agent");
      paseo.finish = "idle";
    };
  }

  const lark = new FakeLarkHttp();
  const feishu = await lark.install(t);
  const settings = new FakeSettings(opts.locale ?? "zh-CN");
  const store = new StateStore({ root });
  await store.load();
  await store.update(draft => {
    draft.bindings.push({ chatId, agentId: "agent", ownerOpenId: "owner", boundAt: clock.now() });
  });
  await store.close();
  await writeAppSecret(root, { appId, appSecret: "fixture" });

  let seq = 0;
  const random = () => (++seq).toString(16).padStart(24, "0") + "a0b0c0d0";
  const make = () =>
    createRuntime({
      home: root,
      root,
      clock,
      connect: async () => paseo,
      feishu,
      preferences: settings.registerSettings(preferences),
      timeZone: "Asia/Shanghai",
      statusCards: false,
      approvals: true,
      random,
      claimApplication: async () => async () => {},
    });

  let runtime = make();
  t.after(async () => {
    await runtime.stop();
    await rm(root, { recursive: true, force: true });
  });
  await runtime.start();

  const statePath = join(root, "state.json");
  const savedState = async () => JSON.parse(await readFile(statePath, "utf8")) as PluginState;
  const savedStateIfPresent = () => readJsonIfPresent<PluginState>(statePath);
  const approvalSent = () => lark.sent.filter(s => s.uuid.startsWith("ap:"));

  async function until(cond: () => boolean | Promise<boolean>, label: string) {
    const end = performance.now() + 8000;
    while (performance.now() < end) {
      if (await cond()) return;
      clock.advance(0);
      await delay(15);
    }
    assert.ok(await cond(), label);
  }

  async function advanceUntil(cond: () => boolean | Promise<boolean>, label: string, maxSteps = 50) {
    for (let i = 0; i < maxSteps; i++) {
      if (await cond()) return;
      clock.advance(1000);
      await delay(15);
    }
    assert.ok(await cond(), label);
  }

  async function emitMsg(msgOpts: Omit<Parameters<typeof makeWireMessage>[0], "chatId" | "appId"> & { chatId?: string }) {
    await lark.invoke(
      makeWireMessage({
        chatId: msgOpts.chatId ?? chatId,
        createTime: String(Date.parse(clock.now())),
        ...msgOpts,
      }),
    );
  }

  async function triggerQuestion(
    msgId: string,
    perm: ReturnType<typeof makeQuestionPerm>,
    msgExtra: { chatType?: "p2p" | "group"; mentionBotId?: string | null; threadId?: string; rootId?: string } = {},
  ) {
    paseo.pendingPermissionsByAgent.set("agent", [perm]);
    await emitMsg({
      id: msgId,
      chatType: msgExtra.chatType ?? opts.chatType ?? "p2p",
      text: "帮我处理一下",
      mentionBotId: msgExtra.mentionBotId,
      threadId: msgExtra.threadId,
      rootId: msgExtra.rootId,
    });
    await until(() => paseo.received.has(msgId), "job dispatched: " + msgId);
    await advanceUntil(async () => {
      const st = await savedStateIfPresent();
      return st?.approvals.some(a => a.requestId === perm.id && a.state === "open" && a.messageId !== null) ?? false;
    }, "approval card sent and open: " + perm.id);
    const st = await savedState();
    const approval = st.approvals.find(a => a.requestId === perm.id)!;
    const sent = approvalSent().find(s => s.uuid === "ap:" + approval.id)!;
    return { approval, card: sent.card as CardNode };
  }

  let evSeq = 0;
  function cardAction(
    value: unknown,
    actOpts: {
      openId?: string;
      chatId?: string;
      messageId: string;
      formValue?: Record<string, unknown>;
      option?: string;
      eventId?: string;
    },
  ) {
    return lark.invoke(
      makeWireCard(value, {
        openId: actOpts.openId ?? "owner",
        chatId: actOpts.chatId ?? chatId,
        messageId: actOpts.messageId,
        eventId: actOpts.eventId ?? `q-act-${++evSeq}`,
        formValue: actOpts.formValue,
        option: actOpts.option,
      }),
    ) as Promise<{ toast?: { type: string; content: string }; card?: { type: string; data: CardNode } }>;
  }

  return {
    root,
    chatId,
    clock,
    paseo,
    lark,
    savedState,
    savedStateIfPresent,
    approvalSent,
    until,
    advanceUntil,
    emitMsg,
    triggerQuestion,
    cardAction,
    get canceledCount() { return canceledCount; },
    async restart() {
      await runtime.stop();
      runtime = make();
      await runtime.start();
    },
  };
}

async function setupRole(
  t: TestContext,
  opts: { chatId?: string; chatType?: "p2p" | "group"; withStop?: boolean } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "p026q-role-"));
  const appId = nextAppId();
  const chatId = opts.chatId ?? "oc_role_grp";
  const now = "2026-11-29T08:00:00.000Z";
  const clock = new FakeClock(now);
  const paseo = new FakePaseo(clock);
  paseo.finish = "permission";
  paseo.responseItems = [];
  let activeBusy = true;
  let canceledCount = 0;
  if (opts.withStop) {
    (paseo as any).stopSnapshot = async () => ({ archived: false, busy: activeBusy, activeTurnId: activeBusy ? "turn-r1" : null });
    (paseo as any).turnOf = async () => "turn-r1";
    (paseo as any).turnOrigin = async () => ({ kind: "ours", turnId: "turn-r1" });
    (paseo as any).cancelAgent = async () => {
      canceledCount++;
      activeBusy = false;
      paseo.pendingPermissionsByAgent.delete("agent-role");
      paseo.finish = "idle";
    };
  }

  const lark = new FakeLarkHttp();
  lark.info = () => ({ body: { code: 0, bot: { open_id: "bot-role", app_name: "Role Bot" } } });
  const feishu = await lark.install(t);

  const initStorage = assembleStorage(root, appId);
  await initStorage.secrets.write({ appId, appSecret: "fixture" });
  await initStorage.state.update(draft => {
    draft.f6AppId = appId;
    draft.verifiedFeishuIdentity = { appId, openId: "owner", verifiedAt: now };
    if ((opts.chatType ?? "group") === "group") {
      draft.bindings.push({ chatId, agentId: "agent-role", ownerOpenId: "owner", boundAt: now });
    }
  });
  await initStorage.close();

  const role = {
    appId,
    name: "Role Bot",
    description: "",
    enabled: true,
    origin: "import" as const,
    managedBy: { appId: "cli_0000000000000999", openId: "owner" },
    target: { agentId: "agent-role", ownerOpenId: "owner", boundAt: now, cwd: root },
  };
  let activeStorage = assembleStorage(root, appId);
  const make = () =>
    createRoleRuntime(role, activeStorage, {
      home: root,
      clock,
      statusCards: false,
      mediaLocale: () => "zh-CN",
      claimApplication: async () => async () => {},
      feishuForApp: async () => feishu,
      connectRole: async () => ({ connected: () => true, close: async () => {}, agent: paseo }),
    });

  let runtime = make();
  t.after(async () => {
    await runtime.stop();
    await activeStorage.close();
    await rm(root, { recursive: true, force: true });
  });
  await runtime.start();

  const statePath = join(root, "apps", appId, "state.json");
  const savedState = async () => JSON.parse(await readFile(statePath, "utf8")) as PluginState;
  const savedStateIfPresent = () => readJsonIfPresent<PluginState>(statePath);
  const approvalSent = () => lark.sent.filter(s => s.uuid.startsWith("ap:"));

  async function until(cond: () => boolean | Promise<boolean>, label: string) {
    const end = performance.now() + 8000;
    while (performance.now() < end) {
      if (await cond()) return;
      clock.advance(0);
      await delay(15);
    }
    assert.ok(await cond(), label);
  }

  async function advanceUntil(cond: () => boolean | Promise<boolean>, label: string, maxSteps = 50) {
    for (let i = 0; i < maxSteps; i++) {
      if (await cond()) return;
      clock.advance(1000);
      await delay(15);
    }
    assert.ok(await cond(), label);
  }

  async function emitMsg(msgOpts: Omit<Parameters<typeof makeWireMessage>[0], "chatId" | "appId"> & { chatId?: string }) {
    await lark.invoke(
      makeWireMessage({
        chatId: msgOpts.chatId ?? chatId,
        appId,
        createTime: String(Date.parse(clock.now())),
        ...msgOpts,
      }),
    );
  }

  async function triggerQuestion(
    msgId: string,
    perm: ReturnType<typeof makeQuestionPerm>,
    msgExtra: { chatType?: "p2p" | "group"; mentionBotId?: string | null; threadId?: string; rootId?: string } = {},
  ) {
    const chatType = msgExtra.chatType ?? opts.chatType ?? "group";
    paseo.pendingPermissionsByAgent.set("agent-role", [perm]);
    await emitMsg({
      id: msgId,
      chatType,
      text: "请帮我做选择",
      mentionBotId: msgExtra.mentionBotId !== undefined ? msgExtra.mentionBotId : chatType === "group" ? "bot-role" : null,
      threadId: msgExtra.threadId,
      rootId: msgExtra.rootId,
    });
    await until(() => paseo.received.size > 0, "role job dispatched");
    await advanceUntil(async () => {
      const st = await savedStateIfPresent();
      return st?.approvals.some(a => a.requestId === perm.id && a.state === "open" && a.messageId !== null) ?? false;
    }, "role approval card sent and open: " + perm.id);
    const st = await savedState();
    const approval = st.approvals.find(a => a.requestId === perm.id)!;
    const sent = approvalSent().find(s => s.uuid === "ap:" + approval.id)!;
    return { approval, card: sent.card as CardNode };
  }

  let evSeq = 0;
  function cardAction(
    value: unknown,
    actOpts: { openId?: string; chatId?: string; messageId: string; formValue?: Record<string, unknown>; option?: string },
  ) {
    return lark.invoke(
      makeWireCard(value, {
        openId: actOpts.openId ?? "owner",
        chatId: actOpts.chatId ?? chatId,
        messageId: actOpts.messageId,
        eventId: `qr-act-${++evSeq}`,
        formValue: actOpts.formValue,
        option: actOpts.option,
        appId,
      }),
    ) as Promise<{ toast?: { type: string; content: string }; card?: { type: string; data: CardNode } }>;
  }

  return {
    root,
    appId,
    chatId,
    clock,
    paseo,
    lark,
    savedState,
    savedStateIfPresent,
    approvalSent,
    until,
    advanceUntil,
    emitMsg,
    triggerQuestion,
    cardAction,
    get canceledCount() { return canceledCount; },
    async restart() {
      await runtime.stop();
      await activeStorage.close();
      activeStorage = assembleStorage(root, appId);
      runtime = make();
      await runtime.start();
    },
  };
}

test("P026-Q-01 3道单选题：显示（第 1 题，共 3 题），选完第 1 题原地变成第 2 题且上方有「第 1 题：<所选>」", async t => {
  const f = await setupLegacy(t);
  const perm = makeQuestionPerm("q01", [
    { header: "数据库", question: "选哪个数据库？", options: ["PostgreSQL", "MySQL"] },
    { header: "语言", question: "选哪种语言？", options: ["TypeScript", "Go"] },
    { header: "部署", question: "怎么部署？", options: ["Docker", "本机"] },
  ]);
  const { approval, card: card1 } = await f.triggerQuestion("m-q01", perm);

  assert.ok(headerTitle(card1).includes("（第 1 题，共 3 题）"), "card1 header must show progress 1/3: " + headerTitle(card1));
  assert.ok(markdowns(card1).some(m => m.includes("选哪个数据库？")), "card1 shows question 1");
  assert.equal(markdowns(card1).some(m => m.includes("选哪种语言？")), false, "card1 must not show question 2 yet");
  const btnPg = buttonByText(card1, "PostgreSQL");
  assert.ok(btnPg, "card1 must render PostgreSQL button");

  const resp1 = await f.cardAction(callbackValue(btnPg), { messageId: approval.messageId! });
  assert.equal(f.paseo.responds.length, 0, "selecting Q1 must not submit to Paseo yet");
  assert.equal(resp1.card?.type, "raw");
  const card2 = resp1.card!.data;
  assert.ok(headerTitle(card2).includes("（第 2 题，共 3 题）"), "card2 header must show progress 2/3: " + headerTitle(card2));
  assert.ok(plainTexts(card2).includes("第 1 题：PostgreSQL"), "card2 must show answered Q1 summary line");
  assert.ok(markdowns(card2).some(m => m.includes("选哪种语言？")), "card2 shows question 2");
  assert.equal(markdowns(card2).some(m => m.includes("怎么部署？")), false, "card2 must not show question 3 yet");
});

test("P026-Q-02 3道题都选完：显示全部答案、提交和重新选；点提交后 Paseo 收到 1 次回复含 3 个顺序正确的答案，连点提交只交一次", async t => {
  const f = await setupLegacy(t);
  const perm = makeQuestionPerm("q02", [
    { header: "数据库", question: "选哪个数据库？", options: ["PostgreSQL", "MySQL"] },
    { header: "语言", question: "选哪种语言？", options: ["TypeScript", "Go"] },
    { header: "部署", question: "怎么部署？", options: ["Docker", "本机"] },
  ]);
  const { approval, card: card1 } = await f.triggerQuestion("m-q02", perm);

  const b1 = buttonByText(card1, "MySQL");
  assert.ok(b1, "card1 must render MySQL button");
  const r1 = await f.cardAction(callbackValue(b1), { messageId: approval.messageId! });
  assert.equal(r1.card?.type, "raw");
  const card2 = r1.card!.data;
  const b2 = buttonByText(card2, "TypeScript");
  assert.ok(b2, "card2 must render TypeScript button");
  const r2 = await f.cardAction(callbackValue(b2), { messageId: approval.messageId! });
  assert.equal(r2.card?.type, "raw");
  const card3 = r2.card!.data;
  const b3 = buttonByText(card3, "Docker");
  assert.ok(b3, "card3 must render Docker button");
  const r3 = await f.cardAction(callbackValue(b3), { messageId: approval.messageId! });
  assert.equal(r3.card?.type, "raw");
  const confirmCard = r3.card!.data;

  assert.equal(f.paseo.responds.length, 0, "before clicking submit, Paseo receives nothing");
  assert.ok(plainTexts(confirmCard).includes("第 1 题：MySQL"));
  assert.ok(plainTexts(confirmCard).includes("第 2 题：TypeScript"));
  assert.ok(plainTexts(confirmCard).includes("第 3 题：Docker"));
  const submitBtn = buttonByText(confirmCard, "提交");
  const restartBtn = buttonByText(confirmCard, "重新选");
  assert.ok(submitBtn, "confirm card must have 提交 button");
  assert.ok(restartBtn, "confirm card must have 重新选 button");

  // Double-click 提交 concurrently (L-ONE-OPERATION): Paseo must receive exactly 1 response!
  const submitVal = callbackValue(submitBtn);
  const [sub1, sub2] = await Promise.all([
    f.cardAction(submitVal, { messageId: approval.messageId!, eventId: "sub-click-1" }),
    f.cardAction(submitVal, { messageId: approval.messageId!, eventId: "sub-click-2" }),
  ]);
  assert.equal(sub1.card?.type, "raw");
  assert.equal(sub2.card?.type, "raw");

  await f.advanceUntil(async () => {
    const st = await f.savedStateIfPresent();
    return f.paseo.responds.length === 1 &&
      st?.approvals.find(a => a.id === approval.id)?.state === "answered" &&
      f.lark.patched.some(p => p.messageId === approval.messageId && headerTitle(p.card as CardNode) === "已回答");
  }, "submitted and card patched to 已回答");

  assert.equal(f.paseo.responds.length, 1, "Paseo must receive exactly 1 response");
  const payload = f.paseo.responds[0].response as { behavior: string; updatedInput: { answers: Record<string, string> } };
  assert.equal(payload.behavior, "allow");
  assert.deepEqual(Object.entries(payload.updatedInput.answers), [
    ["数据库", "MySQL"],
    ["语言", "TypeScript"],
    ["部署", "Docker"],
  ]);

  const finalPatch = f.lark.patched.filter(p => p.messageId === approval.messageId).at(-1)!.card as CardNode;
  assert.equal(headerTitle(finalPatch), "已回答");
  assert.equal(buttonsOf(finalPatch).length, 0, "answered card must have no interactive buttons");
  assert.ok(plainTexts(finalPatch).some(t => t.includes("MySQL")));
  assert.ok(plainTexts(finalPatch).some(t => t.includes("TypeScript")));
  assert.ok(plainTexts(finalPatch).some(t => t.includes("Docker")));

  // Late repeat click on 提交 after answered must never call Paseo a second time
  const lateClick = await f.cardAction(submitVal, { messageId: approval.messageId!, eventId: "sub-click-3" });
  assert.equal(lateClick.card?.type, "raw");
  assert.equal(f.paseo.responds.length, 1, "repeat click after answered must not trigger another Paseo reply");
});

test("P026-Q-03 在最后一步点重新选：回到第 1 题、答案清空、Paseo 没收到回复", async t => {
  const f = await setupLegacy(t);
  const perm = makeQuestionPerm("q03", [
    { header: "A", question: "第一题？", options: ["甲", "乙"] },
    { header: "B", question: "第二题？", options: ["丙", "丁"] },
  ]);
  const { approval, card: card1 } = await f.triggerQuestion("m-q03", perm);
  const btn1 = buttonByText(card1, "甲");
  assert.ok(btn1, "card1 must render 甲 button");
  const r1 = await f.cardAction(callbackValue(btn1), { messageId: approval.messageId! });
  assert.equal(r1.card?.type, "raw");
  const card2 = r1.card!.data;
  const btn2 = buttonByText(card2, "丁");
  assert.ok(btn2, "card2 must render 丁 button");
  const r2 = await f.cardAction(callbackValue(btn2), { messageId: approval.messageId! });
  assert.equal(r2.card?.type, "raw");
  const confirmCard = r2.card!.data;

  const restartBtn = buttonByText(confirmCard, "重新选");
  assert.ok(restartBtn, "confirm card must have 重新选 button");
  const resetResp = await f.cardAction(callbackValue(restartBtn), { messageId: approval.messageId! });
  assert.equal(f.paseo.responds.length, 0, "restart must never send anything to Paseo");
  const resetCard = resetResp.card!.data;
  assert.ok(headerTitle(resetCard).includes("（第 1 题，共 2 题）"));
  assert.equal(plainTexts(resetCard).some(t => t.includes("第 1 题：")), false, "previous answers must be cleared");
  assert.ok(buttonByText(resetCard, "甲"));
});

test("P026-Q-04 多选题选了 2 项点确定：答案是这 2 项", async t => {
  const f = await setupLegacy(t);
  const perm = makeQuestionPerm("q04", [
    { header: "功能", question: "要启用哪些功能？", options: ["日志", "监控", "告警"], multiSelect: true },
  ]);
  const { approval, card } = await f.triggerQuestion("m-q04", perm);

  const multi = multiSelectsOf(card);
  assert.equal(multi.length, 1, "must render multi_select_static");
  assert.deepEqual(multi[0].options.map((o: CardNode) => o.text.content), ["日志", "监控", "告警"]);
  const confirmBtn = buttonByText(card, "确定");
  assert.ok(confirmBtn, "must have 确定 submit button");
  assert.equal(confirmBtn.form_action_type, "submit");

  const stepResp = await f.cardAction(callbackValue(confirmBtn), {
    messageId: approval.messageId!,
    formValue: { [multi[0].name]: [multi[0].options[0].value, multi[0].options[2].value] },
  });
  assert.equal(stepResp.card?.type, "raw");
  const confirmCard = stepResp.card!.data;
  assert.ok(plainTexts(confirmCard).some(t => t.includes("日志") && t.includes("告警")));

  const submitBtn = buttonByText(confirmCard, "提交");
  assert.ok(submitBtn);
  await f.cardAction(callbackValue(submitBtn), { messageId: approval.messageId! });
  await f.advanceUntil(() => f.paseo.responds.length === 1, "multi-select reply submitted");

  const payload = f.paseo.responds[0].response as { behavior: string; updatedInput: { answers: Record<string, string> } };
  assert.equal(payload.behavior, "allow");
  assert.equal(payload.updatedInput.answers["功能"], "日志, 告警");
});

test("P026-Q-05 多选题一项没选就点确定：toast「至少选一项」，卡片不变，Paseo 没收到回复", async t => {
  const f = await setupLegacy(t);
  const perm = makeQuestionPerm("q05", [
    { header: "功能", question: "要启用哪些功能？", options: ["日志", "监控"], multiSelect: true },
  ]);
  const { approval, card } = await f.triggerQuestion("m-q05", perm);
  const multi = multiSelectsOf(card)[0];
  const confirmBtn = buttonByText(card, "确定");
  assert.ok(multi && confirmBtn);

  const emptyResp = await f.cardAction(callbackValue(confirmBtn), {
    messageId: approval.messageId!,
    formValue: { [multi.name]: [] },
  });
  assert.deepEqual(emptyResp, { toast: { type: "error", content: "至少选一项" } });
  assert.equal("card" in emptyResp, false, "card must remain unchanged on empty multi-select");
  assert.equal(f.paseo.responds.length, 0);

  // Also test missing form_value key entirely
  const missingResp = await f.cardAction(callbackValue(confirmBtn), {
    messageId: approval.messageId!,
    formValue: {},
  });
  assert.deepEqual(missingResp, { toast: { type: "error", content: "至少选一项" } });
  assert.equal(f.paseo.responds.length, 0);
});

test("P026-Q-06 单选 8 个选项：用单选下拉 select_static，8 个选项全在", async t => {
  const f = await setupLegacy(t);
  const options = ["选项1", "选项2", "选项3", "选项4", "选项5", "选项6", "选项7", "选项8"];
  const perm = makeQuestionPerm("q06", [{ header: "区域", question: "选哪个区域？", options, multiSelect: false }]);
  const { approval, card } = await f.triggerQuestion("m-q06", perm);

  const selects = selectsOf(card);
  assert.equal(selects.length, 1, "must render select_static for >5 single-select options");
  assert.deepEqual(selects[0].options.map((o: CardNode) => o.text.content), options, "all 8 options must be present without truncation");

  const pickedResp = await f.cardAction(callbackValue(selects[0]), {
    messageId: approval.messageId!,
    option: selects[0].options[6].value,
  });
  assert.equal(pickedResp.card?.type, "raw");
  const confirmCard = pickedResp.card!.data;
  assert.ok(plainTexts(confirmCard).some(t => t.includes("选项7")));

  await f.cardAction(callbackValue(buttonByText(confirmCard, "提交")), { messageId: approval.messageId! });
  await f.advanceUntil(() => f.paseo.responds.length === 1, "select_static reply submitted");
  assert.deepEqual((f.paseo.responds[0].response as any).updatedInput.answers, { 区域: "选项7" });
});

test("P026-Q-07 私聊开放题：主人发「用 PostgreSQL」被当作答案，不建任务不排队，卡片显示「已回答：用 PostgreSQL」", async t => {
  await t.test("legacy p2p open question", async st => {
    const f = await setupLegacy(st, { chatType: "p2p" });
    const perm = makeQuestionPerm("q07", [{ header: "数据库", question: "你想用什么数据库？", options: [] }]);
    const { approval, card } = await f.triggerQuestion("m-q07-job", perm, { chatType: "p2p" });

    assert.ok(plainTexts(card).includes("直接回复一条消息作为答案"), "open question card must prompt direct reply");

    const jobsBefore = (await f.savedState()).jobs.length;
    await f.emitMsg({ id: "m-q07-ans", chatType: "p2p", text: "用 PostgreSQL" });

    await f.advanceUntil(
      () => f.lark.patched.some(p => p.messageId === approval.messageId && plainTexts(p.card).includes("已回答：用 PostgreSQL")),
      "card patched with open answer",
    );

    const saved = await f.savedState();
    assert.equal(saved.jobs.length, jobsBefore, "open answer must not create a new job or queue entry");
    assert.equal(saved.jobs.some(j => j.id === "m-q07-ans"), false);
    const patchedCard = f.lark.patched.filter(p => p.messageId === approval.messageId).at(-1)!.card as CardNode;
    assert.ok(plainTexts(patchedCard).includes("已回答：用 PostgreSQL"));
    const submitBtn = buttonByText(patchedCard, "提交");
    assert.ok(submitBtn, "open answer on last question must display 提交 button");

    await f.cardAction(callbackValue(submitBtn), { messageId: approval.messageId! });
    await f.advanceUntil(() => f.paseo.responds.length === 1, "open answer submitted to Paseo");
    assert.deepEqual((f.paseo.responds[0].response as any).updatedInput.answers, { 数据库: "用 PostgreSQL" });
  });

  await t.test("role bot p2p open question", async st => {
    const f = await setupRole(st, { chatId: "oc_role_dm", chatType: "p2p" });
    const perm = makeQuestionPerm("q07-role", [{ header: "数据库", question: "你想用什么数据库？", options: [] }]);
    const { approval, card } = await f.triggerQuestion("m-q07-role-job", perm, { chatType: "p2p", mentionBotId: null });
    assert.ok(plainTexts(card).includes("直接回复一条消息作为答案"));

    const jobsBefore = (await f.savedState()).jobs.length;
    await f.emitMsg({ id: "m-q07-role-ans", chatType: "p2p", text: "用 PostgreSQL" });
    await f.advanceUntil(
      () => f.lark.patched.some(p => p.messageId === approval.messageId && plainTexts(p.card).includes("已回答：用 PostgreSQL")),
      "role DM card patched with open answer",
    );
    assert.equal((await f.savedState()).jobs.length, jobsBefore);
  });
});

test("P026-Q-08 群里开放题：主人在卡片所在话题里 @ 机器人回答，被当作答案（覆盖角色机器人与管家群）", async t => {
  await t.test("role bot in group thread", async st => {
    const f = await setupRole(st, { chatType: "group" });
    const perm = makeQuestionPerm("q08", [{ header: "框架", question: "打算用什么框架？", options: [] }]);
    const { approval } = await f.triggerQuestion("m-q08-root", perm, {
      chatType: "group",
      mentionBotId: "bot-role",
      threadId: "omt_q08",
      rootId: "m-q08-root",
    });

    const jobsBefore = (await f.savedState()).jobs.length;
    await f.emitMsg({
      id: "m-q08-ans",
      chatType: "group",
      text: "用 Fastify",
      mentionBotId: "bot-role",
      threadId: "omt_q08",
      rootId: "m-q08-root",
    });

    await f.advanceUntil(
      () => f.lark.patched.some(p => p.messageId === approval.messageId && plainTexts(p.card).includes("已回答：用 Fastify")),
      "role group thread open answer patches card",
    );
    const saved = await f.savedState();
    assert.equal(saved.jobs.length, jobsBefore, "must not create a job when answered in the card thread");
    assert.equal(saved.jobs.some(j => j.id === "m-q08-ans"), false);
  });

  await t.test("legacy bound group with @bot in card thread", async st => {
    const fl = await setupLegacy(st, { chatType: "group" });
    const permL = makeQuestionPerm("q08-legacy", [{ header: "库", question: "用哪个库？", options: [] }]);
    const { approval: apL } = await fl.triggerQuestion("m-q08-leg-root", permL, {
      chatType: "group",
      mentionBotId: "bot",
    });
    const legJobsBefore = (await fl.savedState()).jobs.length;
    // Message in the same thread WITHOUT @bot must NOT be treated as answer
    await fl.emitMsg({
      id: "m-q08-leg-no-at",
      chatType: "group",
      text: "不艾特的消息",
      mentionBotId: null,
      threadId: "omt_leg_1",
      rootId: "m-q08-leg-root",
    });
    fl.clock.advance(1000);
    await delay(50);
    fl.clock.advance(1000);
    await delay(50);
    assert.equal(fl.lark.patched.some(p => p.messageId === apL.messageId && plainTexts(p.card).some(x => x.includes("不艾特"))), false);

    // Message in the same thread WITH @bot IS treated as answer
    await fl.emitMsg({
      id: "m-q08-leg-ans",
      chatType: "group",
      text: "用 Zod",
      mentionBotId: "bot",
      threadId: "omt_leg_1",
      rootId: "m-q08-leg-root",
    });
    await fl.advanceUntil(
      () => fl.lark.patched.some(p => p.messageId === apL.messageId && plainTexts(p.card).includes("已回答：用 Zod")),
      "legacy group thread @bot open answer patches card",
    );
    assert.equal((await fl.savedState()).jobs.some(j => j.id === "m-q08-leg-ans"), false);
    assert.equal((await fl.savedState()).jobs.filter(j => j.id === "m-q08-leg-root").length, legJobsBefore);
  });
});

test("P026-Q-09 群里开放题：主人在群主界面或别的话题里 @ 机器人，不当作答案、照常处理", async t => {
  const f = await setupRole(t, { chatType: "group" });
  const perm = makeQuestionPerm("q09", [{ header: "框架", question: "打算用什么框架？", options: [] }]);
  const { approval, card } = await f.triggerQuestion("m-q09-root", perm, {
    chatType: "group",
    mentionBotId: "bot-role",
    threadId: "omt_q09_card",
    rootId: "m-q09-root",
  });
  assert.ok(plainTexts(card).includes("直接回复一条消息作为答案"), "open question must be actively waiting");

  // 1) Main group chat (no threadId, no rootId) -> NOT an answer, creates normal job
  await f.emitMsg({
    id: "m-q09-main",
    chatType: "group",
    text: "群主界面发的新任务",
    mentionBotId: "bot-role",
  });
  await f.until(async () => (await f.savedStateIfPresent())?.jobs.some(j => j.id === "m-q09-main") ?? false, "main chat message creates job");
  assert.equal(f.lark.patched.some(p => p.messageId === approval.messageId && plainTexts(p.card).some(x => x.includes("群主界面"))), false);

  // 2) Different thread -> NOT an answer, creates normal job
  await f.emitMsg({
    id: "m-q09-other-thread",
    chatType: "group",
    text: "别的话题里的新任务",
    mentionBotId: "bot-role",
    threadId: "omt_q09_other",
    rootId: "m-other-root",
  });
  await f.until(async () => (await f.savedStateIfPresent())?.jobs.some(j => j.id === "m-q09-other-thread") ?? false, "other thread message creates job");
  assert.equal(f.lark.patched.some(p => p.messageId === approval.messageId && plainTexts(p.card).some(x => x.includes("别的话题"))), false);
  assert.equal(f.paseo.responds.length, 0);
});

test("P026-Q-10 群里开放题：别人 @ 机器人回答不当作答案，且非主人点卡片按钮被拒", async t => {
  await t.test("role group rejects stranger open answer and card click", async st => {
    const f = await setupRole(st, { chatType: "group" });
    const perm = makeQuestionPerm("q10", [{ header: "方案", question: "请描述方案", options: [] }]);
    const { approval, card } = await f.triggerQuestion("m-q10-root", perm, {
      chatType: "group",
      mentionBotId: "bot-role",
      threadId: "omt_q10",
      rootId: "m-q10-root",
    });

    await f.emitMsg({
      id: "m-q10-stranger",
      chatType: "group",
      openId: "stranger",
      text: "陌生人的回答",
      mentionBotId: "bot-role",
      threadId: "omt_q10",
      rootId: "m-q10-root",
    });
    f.clock.advance(1000);
    await delay(50);
    f.clock.advance(1000);
    await delay(50);
    assert.equal(f.lark.patched.some(p => p.messageId === approval.messageId && plainTexts(p.card).some(x => x.includes("陌生人"))), false);
    assert.equal((await f.savedState()).jobs.some(j => j.id === "m-q10-stranger"), false);

    // Stranger clicking card button is forbidden with zero side effects
    const restartBtn = buttonByText(card, "重新选");
    assert.ok(restartBtn);
    const forbidden = await f.cardAction(callbackValue(restartBtn), { openId: "stranger", messageId: approval.messageId! });
    assert.deepEqual(forbidden, { toast: { type: "error", content: zhCN.approvalForbidden } });

    // Owner can still answer after stranger's attempt
    await f.emitMsg({
      id: "m-q10-owner",
      chatType: "group",
      openId: "owner",
      text: "主人的回答",
      mentionBotId: "bot-role",
      threadId: "omt_q10",
      rootId: "m-q10-root",
    });
    await f.advanceUntil(
      () => f.lark.patched.some(p => p.messageId === approval.messageId && plainTexts(p.card).includes("已回答：主人的回答")),
      "owner answer still accepted after stranger attempt",
    );
  });

  await t.test("legacy bound group rejects stranger open answer in same thread", async st => {
    const f = await setupLegacy(st, { chatType: "group" });
    const perm = makeQuestionPerm("q10-leg", [{ header: "方案", question: "请描述方案", options: [] }]);
    const { approval } = await f.triggerQuestion("m-q10-leg-root", perm, {
      chatType: "group",
      mentionBotId: "bot",
      threadId: "omt_q10_leg",
      rootId: "m-q10-leg-root",
    });

    await f.emitMsg({
      id: "m-q10-leg-stranger",
      chatType: "group",
      openId: "stranger",
      text: "别人抢答",
      mentionBotId: "bot",
      threadId: "omt_q10_leg",
      rootId: "m-q10-leg-root",
    });
    f.clock.advance(1000);
    await delay(50);
    f.clock.advance(1000);
    await delay(50);
    assert.equal(
      f.lark.patched.some(p => p.messageId === approval.messageId && plainTexts(p.card).some(x => x.includes("别人抢答"))),
      false,
      "stranger message in legacy group thread must not answer open question",
    );
    assert.equal(f.paseo.responds.length, 0);
  });
});

test("P026-Q-11 开放题等着的时候主人发「停止」：照常停止、不当作答案；其他口令同样优先", async t => {
  await t.test("legacy p2p commands priority and stop", async st => {
    const f = await setupLegacy(st, { chatType: "p2p", withStop: true });
    const perm = makeQuestionPerm("q11", [{ header: "方案", question: "输入方案", options: [] }]);
    const { approval, card } = await f.triggerQuestion("m-q11-job", perm, { chatType: "p2p" });
    assert.ok(plainTexts(card).includes("直接回复一条消息作为答案"), "open question must be waiting");

    // Reserved command 新对话 must not be consumed as an open-question answer
    await f.emitMsg({ id: "m-q11-newchat", chatType: "p2p", text: "新对话" });
    f.clock.advance(1000);
    await delay(50);
    f.clock.advance(1000);
    await delay(50);
    assert.equal(
      f.lark.patched.some(p => p.messageId === approval.messageId && plainTexts(p.card).some(x => x.includes("新对话"))),
      false,
      "新对话 must not be consumed as an open-question answer",
    );

    // Owner sends 停止 -> stops the task normally, NOT treated as open-question answer
    await f.emitMsg({ id: "m-q11-stop", chatType: "p2p", text: "停止" });
    await f.advanceUntil(() => f.canceledCount === 1, "stop command canceled the agent turn");
    assert.equal(
      f.lark.patched.some(p => p.messageId === approval.messageId && plainTexts(p.card).some(x => x.includes("已回答：停止"))),
      false,
      "停止 must never become the open-question answer",
    );
    assert.equal(f.paseo.responds.length, 0);
  });

  await t.test("role group 状态 keeps open question waiting, then 停止 stops task", async st => {
    const f = await setupRole(st, { chatType: "group", withStop: true });
    const perm = makeQuestionPerm("q11-role", [{ header: "方案", question: "输入方案", options: [] }]);
    const { approval } = await f.triggerQuestion("m-q11-r-job", perm, {
      chatType: "group",
      mentionBotId: "bot-role",
      threadId: "omt_q11",
      rootId: "m-q11-r-job",
    });

    await f.emitMsg({
      id: "m-q11-r-status",
      chatType: "group",
      text: "状态",
      mentionBotId: "bot-role",
      threadId: "omt_q11",
      rootId: "m-q11-r-job",
    });
    await f.until(() => f.lark.sent.some(s => s.uuid.startsWith("m-q11-r-status") || JSON.stringify(s.card).includes("机器人状态")), "status command replied");
    assert.equal(
      f.lark.patched.some(p => p.messageId === approval.messageId && plainTexts(p.card).some(x => x.includes("已回答：状态"))),
      false,
      "状态 must not be consumed as open answer",
    );

    await f.emitMsg({
      id: "m-q11-r-stop",
      chatType: "group",
      text: "停止",
      mentionBotId: "bot-role",
      threadId: "omt_q11",
      rootId: "m-q11-r-job",
    });
    await f.advanceUntil(() => f.canceledCount === 1, "role stop canceled turn");
    assert.equal(
      f.lark.patched.some(p => p.messageId === approval.messageId && plainTexts(p.card).some(x => x.includes("已回答：停止"))),
      false,
    );
    assert.equal(f.paseo.responds.length, 0);
  });
});

test("P026-Q-12 第 1 题单选、第 2 题开放题：选完第 1 题提示发消息答第 2 题，发完消息显示提交", async t => {
  const f = await setupLegacy(t, { chatType: "p2p" });
  const perm = makeQuestionPerm("q12", [
    { header: "环境", question: "哪个环境？", options: ["测试", "生产"] },
    { header: "备注", question: "还有什么补充要求？", options: [] },
  ]);
  const { approval, card: card1 } = await f.triggerQuestion("m-q12-job", perm, { chatType: "p2p" });

  const bTest = buttonByText(card1, "测试");
  assert.ok(bTest, "card1 must render 测试 button");
  const r1 = await f.cardAction(callbackValue(bTest), { messageId: approval.messageId! });
  assert.equal(r1.card?.type, "raw");
  const card2 = r1.card!.data;
  assert.ok(headerTitle(card2).includes("（第 2 题，共 2 题）"));
  assert.ok(plainTexts(card2).includes("第 1 题：测试"));
  assert.ok(plainTexts(card2).includes("直接回复一条消息作为答案"));
  assert.ok(buttonByText(card2, "重新选"), "open-text step has 重新选 button");

  await f.emitMsg({ id: "m-q12-ans2", chatType: "p2p", text: "先备份再执行" });
  await f.advanceUntil(
    () => f.lark.patched.some(p => p.messageId === approval.messageId && buttonByText(p.card, "提交") !== undefined),
    "confirm card with 提交 patched after open answer",
  );

  const confirmCard = f.lark.patched.filter(p => p.messageId === approval.messageId).at(-1)!.card as CardNode;
  assert.ok(plainTexts(confirmCard).includes("第 1 题：测试"));
  assert.ok(plainTexts(confirmCard).some(x => x.includes("已回答：先备份再执行")));
  assert.ok(buttonByText(confirmCard, "提交"));
  assert.ok(buttonByText(confirmCard, "重新选"));

  await f.cardAction(callbackValue(buttonByText(confirmCard, "提交")), { messageId: approval.messageId! });
  await f.advanceUntil(() => f.paseo.responds.length === 1, "mixed flow submitted");
  assert.deepEqual(Object.entries((f.paseo.responds[0].response as any).updatedInput.answers), [
    ["环境", "测试"],
    ["备注", "先备份再执行"],
  ]);
});

test("P026-Q-13 答到一半插件重启，接着点下一题选项能接着答且答案不丢；开放题重启后不吃消息、点重新选可恢复", async t => {
  await t.test("3-question flow survives plugin restart between Q1 and Q2", async st => {
    const f = await setupLegacy(st, { chatType: "p2p" });
    const perm = makeQuestionPerm("q13", [
      { header: "一", question: "第1题？", options: ["A1", "A2"] },
      { header: "二", question: "第2题？", options: ["B1", "B2"] },
      { header: "三", question: "第3题？", options: ["C1", "C2"] },
    ]);
    const { approval, card: card1 } = await f.triggerQuestion("m-q13-job", perm, { chatType: "p2p" });
    const bA2 = buttonByText(card1, "A2");
    assert.ok(bA2, "card1 must render A2 button");
    const r1 = await f.cardAction(callbackValue(bA2), { messageId: approval.messageId! });
    assert.equal(r1.card?.type, "raw");
    const card2 = r1.card!.data;
    const btnB1 = buttonByText(card2, "B1");
    assert.ok(btnB1);

    // Restart plugin: all in-memory state cleared; open card must NOT be overwritten on resume
    const patchesBeforeRestart = f.lark.patched.length;
    await f.restart();
    await delay(60);
    assert.equal(f.lark.patched.length, patchesBeforeRestart, "restart resume must not overwrite open multi-step question card");

    // Click Q2 option from the pre-restart card (answer for Q1 carried in button value)
    const r2 = await f.cardAction(callbackValue(btnB1), { messageId: approval.messageId! });
    assert.equal(r2.card?.type, "raw");
    const card3 = r2.card!.data;
    assert.ok(headerTitle(card3).includes("（第 3 题，共 3 题）"));
    assert.ok(plainTexts(card3).includes("第 1 题：A2"), "Q1 answer must survive restart");
    assert.ok(plainTexts(card3).includes("第 2 题：B1"));

    const confirmCard = (await f.cardAction(callbackValue(buttonByText(card3, "C2")), { messageId: approval.messageId! })).card!.data;
    await f.cardAction(callbackValue(buttonByText(confirmCard, "提交")), { messageId: approval.messageId! });
    await f.advanceUntil(() => f.paseo.responds.length === 1, "post-restart submission succeeded");
    assert.deepEqual(Object.entries((f.paseo.responds[0].response as any).updatedInput.answers), [
      ["一", "A2"],
      ["二", "B1"],
      ["三", "C2"],
    ]);
  });

  await t.test("open-text question after restart degrades cleanly and recovers via 重新选", async st => {
    const f2 = await setupLegacy(st, { chatType: "p2p" });
    const openPerm = makeQuestionPerm("q13-open", [{ header: "说明", question: "请说明需求", options: [] }]);
    const { approval: openAp, card: openCard } = await f2.triggerQuestion("m-q13-open-job", openPerm, { chatType: "p2p" });
    const restartBtn = buttonByText(openCard, "重新选");
    assert.ok(restartBtn);

    await f2.restart();

    // After restart, in-memory open waiter is gone -> message is NOT consumed as answer (creates normal job)
    await f2.emitMsg({ id: "m-q13-after-restart", chatType: "p2p", text: "重启后的普通消息" });
    await f2.until(async () => (await f2.savedStateIfPresent())?.jobs.some(j => j.id === "m-q13-after-restart") ?? false, "message after restart handled normally");

    // Clicking 重新选 re-enters waiting state for the open question
    const reentered = await f2.cardAction(callbackValue(restartBtn), { messageId: openAp.messageId! });
    assert.equal(reentered.card?.type, "raw");
    assert.ok(plainTexts(reentered.card!.data).includes("直接回复一条消息作为答案"));

    const jobsBeforeRecover = (await f2.savedState()).jobs.length;
    await f2.emitMsg({ id: "m-q13-recovered", chatType: "p2p", text: "重新进入后的答案" });
    await f2.advanceUntil(
      () => f2.lark.patched.some(p => p.messageId === openAp.messageId && plainTexts(p.card).includes("已回答：重新进入后的答案")),
      "recovered open question accepts answer",
    );
    assert.equal((await f2.savedState()).jobs.length, jobsBeforeRecover);
  });
});

test("P026-Q-14 答到一半任务被停止或在电脑上答完：再点卡片回「这张卡已过期」，Paseo 没收到回复", async t => {
  await t.test("answered on computer", async st => {
    const f1 = await setupLegacy(st, { chatType: "p2p" });
    const perm1 = makeQuestionPerm("q14-pc", [
      { header: "Q1", question: "第一题？", options: ["A", "B"] },
      { header: "Q2", question: "第二题？", options: ["C", "D"] },
    ]);
    const { approval: ap1, card: c1 } = await f1.triggerQuestion("m-q14-a", perm1);
    const bA = buttonByText(c1, "A");
    assert.ok(bA, "c1 must render A button");
    const rc1 = await f1.cardAction(callbackValue(bA), { messageId: ap1.messageId! });
    assert.equal(rc1.card?.type, "raw");
    const c2 = rc1.card!.data;

    // Simulate answered in Paseo desktop (pending permission disappears)
    f1.paseo.pendingPermissionsByAgent.set("agent", []);
    const staleResp1 = await f1.cardAction(callbackValue(buttonByText(c2, "C")), { messageId: ap1.messageId! });
    assert.equal(staleResp1.toast?.type, "error");
    assert.equal(staleResp1.toast?.content, "这张卡已过期");
    assert.equal(f1.paseo.responds.length, 0, "must not submit to Paseo after answered on PC");
  });

  await t.test("task stopped mid-flow", async st => {
    const f2 = await setupLegacy(st, { chatType: "p2p", withStop: true });
    const perm2 = makeQuestionPerm("q14-stop", [
      { header: "Q1", question: "第一题？", options: ["A", "B"] },
      { header: "Q2", question: "第二题？", options: ["C", "D"] },
    ]);
    const { approval: ap2, card: sc1 } = await f2.triggerQuestion("m-q14-b", perm2);
    const bB = buttonByText(sc1, "B");
    assert.ok(bB, "sc1 must render B button");
    const rsc1 = await f2.cardAction(callbackValue(bB), { messageId: ap2.messageId! });
    assert.equal(rsc1.card?.type, "raw");
    const sc2 = rsc1.card!.data;

    await f2.emitMsg({ id: "m-q14-stop-cmd", chatType: "p2p", text: "停止" });
    await f2.advanceUntil(async () => {
      const saved = await f2.savedStateIfPresent();
      return Boolean(saved?.jobs.find(j => j.id === "m-q14-b")?.stoppedAt);
    }, "job marked stopped");

    const staleResp2 = await f2.cardAction(callbackValue(buttonByText(sc2, "D")), { messageId: ap2.messageId! });
    assert.equal(staleResp2.toast?.type, "error");
    assert.equal(staleResp2.toast?.content, "这张卡已过期");
    assert.equal(f2.paseo.responds.length, 0, "must not submit to Paseo after task stopped");
  });
});

test("P026-Q-15 原有的单题单选 1～5 个选项行为和改动前一致（一击即交，fb: 1 载荷不变）", async t => {
  const f = await setupLegacy(t, { chatType: "p2p" });
  const perm = makeQuestionPerm("q15", [
    { header: "颜色", question: "选个颜色？", options: ["红", "绿", "蓝"] },
  ]);
  const { approval, card } = await f.triggerQuestion("m-q15", perm);

  // Uses legacy fb: 1 buttons directly, no progress suffix
  assert.equal(headerTitle(card), zhCN.approvalTitleQuestion);
  const redBtn = buttonByText(card, "红");
  assert.ok(redBtn);
  assert.deepEqual(callbackValue(redBtn), { fb: 1, a: approval.id, n: approval.nonce, c: "opt:0" });

  // Single click submits directly to Paseo without extra 提交 step
  await f.cardAction(callbackValue(redBtn), { messageId: approval.messageId! });
  await f.advanceUntil(() => f.paseo.responds.length === 1, "legacy single-select submitted immediately");
  assert.deepEqual(f.paseo.responds[0].response, { behavior: "allow", updatedInput: { answers: { 颜色: "红" } } });

  // Also check pure approvalChoices & renderApprovalCard contract directly
  const req = {
    requestId: "r15",
    kind: "question" as const,
    name: "AskUserQuestion",
    title: null,
    description: null,
    detail: null,
    planText: null,
    actions: [],
    questions: [{ header: "颜色", question: "选个颜色？", options: ["红", "蓝"], multiSelect: false }],
  };
  assert.equal(approvalChoices(req, zhCN).length, 2);
  const job = createJob({
    messageId: "j15", chatId: "c", chatType: "p2p", senderOpenId: "o", senderType: "user",
    text: "hi", mentions: [], createdAt: "1767225600000",
  }, "ag", "2026-11-29T08:00:00.000Z");
  const ap = newApproval(job, req, zhCN, "2026-11-29T08:00:00.000Z", () => "a".repeat(32));
  const rendered = renderApprovalCard({ ...ap, state: "open", messageId: "om_1" }, zhCN) as CardNode;
  assert.equal(headerTitle(rendered), zhCN.approvalTitleQuestion);
});

test("P026-Q-16 特殊字符（__proto__、引号、换行、emoji、超长串）原样交回 Paseo，卡片不坏", async t => {
  const f = await setupLegacy(t, { chatType: "p2p" });
  const specialOpt = '__proto__ "quoted" **md** <tag>\n第二行 🚀🎉 ' + "长".repeat(180);
  const longOpen = '__proto__ \'单引\' "双引" `code`\n换行内容 👨‍👩‍👧‍👦 ' + "超长答案".repeat(60);
  const perm = makeQuestionPerm("q16", [
    { header: "__proto__", question: "带 **特殊** <字符> 的题？", options: [specialOpt, "普通"] },
    { header: "自由输入", question: "输入 \"复杂\" 内容？", options: [] },
  ]);
  const { approval, card: card1 } = await f.triggerQuestion("m-q16", perm);

  // Card must serialize cleanly to valid JSON and escape markdown in question title
  assert.doesNotThrow(() => JSON.stringify(card1));
  const optBtn = buttonsOf(card1)[0];
  assert.ok(optBtn, "first special option button exists");

  const r1 = await f.cardAction(callbackValue(optBtn), { messageId: approval.messageId! });
  assert.equal(r1.card?.type, "raw");
  assert.doesNotThrow(() => JSON.stringify(r1.card!.data));

  await f.emitMsg({ id: "m-q16-open", chatType: "p2p", text: longOpen });
  await f.advanceUntil(
    () => f.lark.patched.some(p => p.messageId === approval.messageId && buttonByText(p.card, "提交") !== undefined),
    "special open answer patched confirm card",
  );
  const confirmCard = f.lark.patched.filter(p => p.messageId === approval.messageId).at(-1)!.card as CardNode;
  assert.doesNotThrow(() => JSON.stringify(confirmCard));

  // Open preview is clipped to 40 code points + ellipsis, while Paseo gets verbatim full string
  const openLine = plainTexts(confirmCard).find(x => x.includes("已回答："));
  assert.ok(openLine, "confirm card includes open answer preview");
  assert.ok(openLine.length < longOpen.length, "card preview is bounded");

  await f.cardAction(callbackValue(buttonByText(confirmCard, "提交")), { messageId: approval.messageId! });
  await f.advanceUntil(() => f.paseo.responds.length === 1, "special-character answers submitted");

  const answers = (f.paseo.responds[0].response as any).updatedInput.answers as Record<string, string>;
  assert.equal(Object.hasOwn(answers, "__proto__"), true, "__proto__ must be an own property");
  assert.equal(answers["__proto__"], specialOpt, "special option string must reach Paseo verbatim");
  assert.equal(answers["自由输入"], longOpen, "long special open answer must reach Paseo verbatim");
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test("P026-Q-Q5 空题目列表降级显示「请到电脑上的 Paseo 里处理」", async t => {
  const f = await setupLegacy(t, { chatType: "p2p" });
  const perm = makeQuestionPerm("q5-empty", []);
  const { card } = await f.triggerQuestion("m-q5-empty", perm);
  assert.ok(plainTexts(card).includes(zhCN.approvalAnswerInPaseo));
  assert.equal(buttonsOf(card).length, 0);
});

const COMMA_FALLBACK_TEXT = "这道题的选项里带逗号，手机上没法准确交回，请到电脑上的 Paseo 里答";
const TOO_LONG_TEXT = "回答太长（超过 2000 字），请缩短后再发，或者到电脑上的 Paseo 里答";
const CARD_MAX_BYTES = 28 * 1024;

function cardTextAll(card: unknown): string {
  return [...plainTexts(card), ...markdowns(card)].join("\n");
}

test("P026-Q-R01 群话题 rootId 不等于 jobId 时重启后点「重新选」仍可恢复开放题，且别的话题不认", async t => {
  await t.test("legacy group thread (rootId !== jobId)", async st => {
    const f = await setupLegacy(st, { chatType: "group" });
    const origThread = { chatType: "group" as const, mentionBotId: "bot", threadId: "omt_r01_orig", rootId: "m-preexisting-root" };
    const perm = makeQuestionPerm("qr01-legacy", [{ header: "Open", question: "群话题开放题？", options: [] }]);
    const { approval, card } = await f.triggerQuestion("m-r01-job", perm, origThread);
    assert.ok(plainTexts(card).includes(zhCN.questionOpenHint));

    const restartVal = callbackValue(buttonByText(card, "重新选"));
    assert.ok(restartVal, "restart button exists");
    assert.ok(restartVal.tid === "omt_r01_orig" || restartVal.rid === "m-preexisting-root", "button value carries thread anchor");

    await f.restart();

    const resetResp = await f.cardAction(restartVal, { messageId: approval.messageId! });
    assert.equal(resetResp.card?.type, "raw");
    assert.ok(plainTexts(resetResp.card!.data).includes(zhCN.questionOpenHint));

    // Message in a different thread must NOT be consumed as answer
    await f.emitMsg({ chatType: "group", mentionBotId: "bot", threadId: "omt_r01_other", rootId: "m-other-root", id: "m-r01-other", text: "别的话题不算" });
    await f.until(async () => (await f.savedStateIfPresent())?.jobs.some(j => j.id === "m-r01-other") === true, "other thread creates job");
    f.clock.advance(1000);
    await delay(30);
    assert.equal(f.lark.patched.some(p => plainTexts(p.card).includes("已回答：别的话题不算")), false, "other thread must not answer open question");

    // Message in the original thread MUST be consumed as answer
    await f.emitMsg({ ...origThread, id: "m-r01-ans", text: "群话题重启后作答" });
    await f.advanceUntil(
      () => f.lark.patched.some(p => p.messageId === approval.messageId && plainTexts(p.card).includes("已回答：群话题重启后作答")),
      "original thread answer consumed after restart",
    );
    assert.equal((await f.savedState()).jobs.some(j => j.id === "m-r01-ans"), false, "original thread answer must not create a job");

    const confirmCard = f.lark.patched.filter(p => p.messageId === approval.messageId).at(-1)!.card;
    await f.cardAction(callbackValue(buttonByText(confirmCard, "提交")), { messageId: approval.messageId! });
    await f.advanceUntil(() => f.paseo.responds.length === 1, "submitted recovered group answer");
    assert.deepEqual(f.paseo.responds[0].response, { behavior: "allow", updatedInput: { answers: { Open: "群话题重启后作答" } } });
  });

  await t.test("role group thread (rootId !== jobId)", async st => {
    const f = await setupRole(st, { chatType: "group" });
    const origThread = { chatType: "group" as const, mentionBotId: "bot-role", threadId: "omt_r01_role", rootId: "m-role-preexisting-root" };
    const perm = makeQuestionPerm("qr01-role", [{ header: "Open", question: "角色群开放题？", options: [] }]);
    const { approval, card } = await f.triggerQuestion("m-r01-role-job", perm, origThread);
    const restartVal = callbackValue(buttonByText(card, "重新选"));
    assert.ok(restartVal && (restartVal.tid === "omt_r01_role" || restartVal.rid === "m-role-preexisting-root"));

    await f.restart();
    const resetResp = await f.cardAction(restartVal, { messageId: approval.messageId! });
    assert.equal(resetResp.card?.type, "raw");

    // Different thread must not be consumed
    await f.emitMsg({ chatType: "group", mentionBotId: "bot-role", threadId: "omt_r01_role_other", rootId: "m-role-other-root", id: "m-r01-role-other", text: "角色别的话题" });
    await f.until(async () => (await f.savedStateIfPresent())?.jobs.some(j => j.id === "m-r01-role-other") === true, "role other thread creates job");
    assert.equal(f.lark.patched.some(p => plainTexts(p.card).includes("已回答：角色别的话题")), false);

    // Original thread must be consumed
    await f.emitMsg({ ...origThread, id: "m-r01-role-ans", text: "角色群恢复答案" });
    await f.advanceUntil(
      () => f.lark.patched.some(p => p.messageId === approval.messageId && plainTexts(p.card).includes("已回答：角色群恢复答案")),
      "role original thread answer consumed",
    );
    assert.equal((await f.savedState()).jobs.some(j => j.id === "m-r01-role-ans"), false);
  });
});

test("P026-Q-R02 多选题选项含半角或全角逗号时不出控件且提示回电脑，Paseo 收到 0 次回复；无逗号多选照常可答", async t => {
  await t.test("half-width comma multi-select falls back to Paseo", async st => {
    const f = await setupLegacy(st, { chatType: "p2p" });
    const perm = makeQuestionPerm("qr02-half", [
      { header: "Locations", question: "选择城市？", options: ["Portland, OR", "Seattle"], multiSelect: true },
    ]);
    const { approval, card } = await f.triggerQuestion("m-r02-half", perm);
    assert.equal(multiSelectsOf(card).length, 0, "must not render multi_select_static");
    assert.equal(buttonsOf(card).length, 0, "must not render interactive buttons");
    assert.equal(selectsOf(card).length, 0, "must not render select_static");
    assert.ok(plainTexts(card).includes(COMMA_FALLBACK_TEXT), `card must show comma fallback text: ${plainTexts(card).join(" | ")}`);

    // Even a forged fb:2 action against this approval must not submit to Paseo
    const forged = await f.cardAction(
      { fb: 2, a: approval.id, n: approval.nonce, op: "submit", ans: JSON.stringify([[0, 1]]) },
      { messageId: approval.messageId! },
    );
    assert.equal(forged.toast?.content, zhCN.questionExpired);
    f.clock.advance(1000);
    await delay(30);
    assert.equal(f.paseo.responds.length, 0, "Paseo must receive 0 responses");
  });

  await t.test("full-width comma multi-select inside multi-question falls back to Paseo", async st => {
    const f = await setupLegacy(st, { chatType: "p2p" });
    const perm = makeQuestionPerm("qr02-full", [
      { header: "Env", question: "选环境？", options: ["测试", "生产"] },
      { header: "Cities", question: "选区域？", options: ["北京，上海", "深圳"], multiSelect: true },
    ]);
    const { card } = await f.triggerQuestion("m-r02-full", perm);
    assert.equal(multiSelectsOf(card).length, 0, "must not render multi_select_static");
    assert.equal(buttonsOf(card).length, 0, "must not render buttons");
    assert.ok(plainTexts(card).includes(COMMA_FALLBACK_TEXT), "card must show comma fallback text for full-width comma");
    assert.equal(f.paseo.responds.length, 0);
  });

  await t.test("multi-select without commas still works normally", async st => {
    const f = await setupLegacy(st, { chatType: "p2p" });
    const perm = makeQuestionPerm("qr02-clean", [
      { header: "Stack", question: "选技术栈？", options: ["TypeScript", "Rust", "Go"], multiSelect: true },
    ]);
    const { approval, card } = await f.triggerQuestion("m-r02-clean", perm);
    assert.equal(multiSelectsOf(card).length, 1);
    const r1 = await f.cardAction(callbackValue(buttonByText(card, "确定")), {
      messageId: approval.messageId!,
      formValue: { selected: ["0", "2"] },
    });
    assert.equal(r1.card?.type, "raw");
    await f.cardAction(callbackValue(buttonByText(r1.card!.data, "提交")), { messageId: approval.messageId! });
    await f.advanceUntil(() => f.paseo.responds.length === 1, "clean multi-select submitted");
    assert.deepEqual(f.paseo.responds[0].response, { behavior: "allow", updatedInput: { answers: { Stack: "TypeScript, Go" } } });
  });
});

test("P026-Q-R03 开放题超 2000 字或卡片超 28 KB 时拒绝并提示、不改卡且照旧等着；边界内正常收答", async t => {
  await t.test("single answer: 8000 emoji and 2001 chars rejected; exact 2000 chars accepted under 28 KB", async st => {
    const f = await setupLegacy(st, { chatType: "p2p" });
    const perm = makeQuestionPerm("qr03-single", [{ header: "Long", question: "请详细描述？", options: [] }]);
    const { approval } = await f.triggerQuestion("m-r03-single", perm);
    const patchesBefore = f.lark.patched.length;
    const sentBefore = f.lark.sent.length;

    // Sol's exact Q-R03 input: 8000 four-byte emojis (32,000 bytes, 8,000 chars)
    await f.emitMsg({ id: "m-r03-8000", chatType: "p2p", text: "🦊".repeat(8000) });
    await f.advanceUntil(
      () => f.lark.sent.slice(sentBefore).some(s => cardTextAll(s.card).includes(TOO_LONG_TEXT)),
      "too-long reply sent for 8000 emojis",
    );
    f.clock.advance(1000);
    await delay(30);
    assert.equal(f.lark.patched.length, patchesBefore, "card must not be patched on oversized answer");
    assert.equal((await f.savedState()).jobs.some(j => j.id === "m-r03-8000"), false, "oversized answer must not create job");
    assert.equal(f.paseo.responds.length, 0);

    // Boundary + 1: 2001 ASCII chars must also be rejected while question stays waiting
    const sentBefore2 = f.lark.sent.length;
    await f.emitMsg({ id: "m-r03-2001", chatType: "p2p", text: "a".repeat(2001) });
    await f.advanceUntil(
      () => f.lark.sent.slice(sentBefore2).some(s => cardTextAll(s.card).includes(TOO_LONG_TEXT)),
      "too-long reply sent for 2001 chars",
    );
    assert.equal(f.lark.patched.length, patchesBefore, "card still unchanged after 2001-char rejection");

    // Exact boundary: 2000 four-byte emojis (2000 chars, 8000 bytes, card ~9 KB <= 28 KB) must be accepted
    const exact2000 = "🦊".repeat(2000);
    await f.emitMsg({ id: "m-r03-2000", chatType: "p2p", text: exact2000 });
    await f.advanceUntil(
      () => f.lark.patched.some(p => p.messageId === approval.messageId && buttonByText(p.card, "提交") !== undefined),
      "exact 2000-char answer accepted",
    );
    const confirmCard = f.lark.patched.filter(p => p.messageId === approval.messageId).at(-1)!.card;
    const cardBytes = Buffer.byteLength(JSON.stringify(confirmCard), "utf8");
    assert.ok(cardBytes <= CARD_MAX_BYTES, `confirm card must fit 28 KiB, got ${cardBytes}`);

    await f.cardAction(callbackValue(buttonByText(confirmCard, "提交")), { messageId: approval.messageId! });
    await f.advanceUntil(() => f.paseo.responds.length === 1, "2000-char answer submitted");
    assert.deepEqual(f.paseo.responds[0].response, { behavior: "allow", updatedInput: { answers: { Long: exact2000 } } });
  });

  await t.test("cumulative multi-question open answers hit exact 28 KB boundary (28673 rejected, 28672 accepted)", async st => {
    const f = await setupLegacy(st, { chatType: "p2p" });
    const qItems = [
      { header: "Q1", question: "第一题？", options: [] as string[], multiSelect: false },
      { header: "Q2", question: "第二题？", options: [] as string[], multiSelect: false },
      { header: "Q3", question: "第三题？", options: [] as string[], multiSelect: false },
      { header: "Q4", question: "第四题？", options: [] as string[], multiSelect: false },
      { header: "Q5", question: "第五题？", options: [] as string[], multiSelect: false },
    ];
    const perm = makeQuestionPerm("qr03-cumul", qItems);
    const { approval } = await f.triggerQuestion("m-r03-cumul", perm);

    const chunk2000 = "🦊".repeat(2000);
    const chunk500 = "🦊".repeat(500);
    const firstFour = [chunk2000, chunk2000, chunk2000, chunk500];
    for (let i = 0; i < firstFour.length; i++) {
      const before = f.lark.patched.length;
      await f.emitMsg({ id: `m-r03-q${i + 1}`, chatType: "p2p", text: firstFour[i] });
      await f.advanceUntil(() => f.lark.patched.length > before, `Q${i + 1} patched`);
      const patched = f.lark.patched.at(-1)!.card;
      assert.ok(Buffer.byteLength(JSON.stringify(patched), "utf8") <= CARD_MAX_BYTES, `Q${i + 1} card <= 28 KiB`);
    }

    // Measure exact remaining byte room to 28,672 bytes (with >= 41 ASCII chars so preview length is constant)
    const probe100 = "a".repeat(100);
    const probeCard = renderQuestionCard({ approval, questions: qItems, answers: [...firstFour, probe100], texts: zhCN });
    const probeBytes = Buffer.byteLength(JSON.stringify(probeCard), "utf8");
    const exactFitLen = 100 + (CARD_MAX_BYTES - probeBytes);
    assert.ok(exactFitLen >= 41 && exactFitLen < 2000, `exactFitLen (${exactFitLen}) must be inside (41, 2000)`);

    // Exact boundary + 1 byte (28,673 B > 28,672 B) must be rejected without patching card
    const patchesBeforeQ5 = f.lark.patched.length;
    const sentBeforeQ5 = f.lark.sent.length;
    await f.emitMsg({ id: "m-r03-q5-over", chatType: "p2p", text: "a".repeat(exactFitLen + 1) });
    await f.advanceUntil(
      () => f.lark.sent.slice(sentBeforeQ5).some(s => cardTextAll(s.card).includes(TOO_LONG_TEXT)),
      "28673-byte confirm card rejected with too-long reply",
    );
    f.clock.advance(1000);
    await delay(30);
    assert.equal(f.lark.patched.length, patchesBeforeQ5, "card must not update when cumulative size is 28,673 B");
    assert.equal(f.paseo.responds.length, 0);

    // Exact boundary (28,672 B === 28 KiB) must be accepted and submitted verbatim
    const exactFitAnswer = "a".repeat(exactFitLen);
    await f.emitMsg({ id: "m-r03-q5-exact", chatType: "p2p", text: exactFitAnswer });
    await f.advanceUntil(
      () => f.lark.patched.slice(patchesBeforeQ5).some(p => buttonByText(p.card, "提交") !== undefined),
      "exact 28,672-byte confirm card accepted",
    );
    const confirmCard = f.lark.patched.at(-1)!.card;
    const confirmBytes = Buffer.byteLength(JSON.stringify(confirmCard), "utf8");
    assert.equal(confirmBytes, CARD_MAX_BYTES, `confirm card must be exactly 28,672 B, got ${confirmBytes}`);

    await f.cardAction(callbackValue(buttonByText(confirmCard, "提交")), { messageId: approval.messageId! });
    await f.advanceUntil(() => f.paseo.responds.length === 1, "cumulative boundary answers submitted");
    assert.deepEqual(f.paseo.responds[0].response, {
      behavior: "allow",
      updatedInput: { answers: { Q1: chunk2000, Q2: chunk2000, Q3: chunk2000, Q4: chunk500, Q5: exactFitAnswer } },
    });
  });
});

test("P026-Q-R04 「重新选」后晚到的旧提交和旧单题选择均被拒，Paseo 收到 0 次回复", async t => {
  await t.test("sequential delayed submit, pick, and select after restart are rejected", async st => {
    const f = await setupLegacy(st, { chatType: "p2p" });
    const perm = makeQuestionPerm("qr04-seq", [
      { header: "Q1", question: "第一题？", options: ["A", "B", "C", "D", "E", "F"] },
      { header: "Q2", question: "第二题？", options: ["X", "Y"] },
    ]);
    const { approval, card: card1 } = await f.triggerQuestion("m-r04-seq", perm);
    const opts = { messageId: approval.messageId! };

    const oldSelectVal = callbackValue(selectsOf(card1)[0]);
    const r1 = await f.cardAction(oldSelectVal, { ...opts, option: "0" });
    assert.equal(r1.card?.type, "raw");

    const oldPickVal = callbackValue(buttonByText(r1.card!.data, "X"));
    const r2 = await f.cardAction(oldPickVal, opts);
    assert.equal(r2.card?.type, "raw");

    const oldSubmitVal = callbackValue(buttonByText(r2.card!.data, "提交"));
    assert.ok(oldSubmitVal, "confirm card has submit button");

    // Click 重新选 — must advance nonce/version and return to Q1
    const resetResp = await f.cardAction(callbackValue(buttonByText(r2.card!.data, "重新选")), opts);
    assert.equal(resetResp.card?.type, "raw");
    assert.equal(selectsOf(resetResp.card!.data).length, 1);
    const newSelectVal = callbackValue(selectsOf(resetResp.card!.data)[0]);
    assert.notEqual(newSelectVal.n, oldSubmitVal.n, "restart must advance card nonce");

    // Delayed old submit, delayed old pick, delayed old select must ALL be rejected with 0 Paseo calls
    const lateSubmit = await f.cardAction(oldSubmitVal, opts);
    assert.equal(lateSubmit.toast?.content, zhCN.questionExpired);
    const latePick = await f.cardAction(oldPickVal, opts);
    assert.equal(latePick.toast?.content, zhCN.questionExpired);
    const lateSelect = await f.cardAction(oldSelectVal, { ...opts, option: "0" });
    assert.equal(lateSelect.toast?.content, zhCN.questionExpired);

    f.clock.advance(1000);
    await delay(30);
    assert.equal(f.paseo.responds.length, 0, "delayed actions after restart must produce 0 Paseo replies");

    // Fresh answers using the new card version submit cleanly
    const nr1 = await f.cardAction(newSelectVal, { ...opts, option: "1" });
    const nr2 = await f.cardAction(callbackValue(buttonByText(nr1.card!.data, "Y")), opts);
    await f.cardAction(callbackValue(buttonByText(nr2.card!.data, "提交")), opts);
    await f.advanceUntil(() => f.paseo.responds.length === 1, "fresh post-restart answers submitted");
    assert.deepEqual(f.paseo.responds[0].response, { behavior: "allow", updatedInput: { answers: { Q1: "B", Q2: "Y" } } });
  });

  await t.test("in-flight submit racing with restart is rejected on version recheck at claim", async st => {
    const f = await setupLegacy(st, { chatType: "p2p" });
    const perm = makeQuestionPerm("qr04-race", [
      { header: "Pick", question: "选一项？", options: ["A", "B", "C", "D", "E", "F"] },
    ]);
    const { approval, card: card1 } = await f.triggerQuestion("m-r04-race", perm);
    const opts = { messageId: approval.messageId! };
    const r1 = await f.cardAction(callbackValue(selectsOf(card1)[0]), { ...opts, option: "0" });
    const oldSubmitVal = callbackValue(buttonByText(r1.card!.data, "提交"));
    const restartVal = callbackValue(buttonByText(r1.card!.data, "重新选"));

    // Pause the first checkPending (from oldSubmit) while restart runs and advances nonce
    let releaseSubmitCheck: (() => void) | undefined;
    f.paseo.refreshGate = new Promise<void>(resolve => { releaseSubmitCheck = resolve; });

    const submitPromise = f.cardAction(oldSubmitVal, opts);
    await delay(20);
    f.paseo.refreshGate = undefined;
    const resetResp = await f.cardAction(restartVal, opts);
    assert.equal(resetResp.card?.type, "raw");
    releaseSubmitCheck!();

    const lateSubmitResp = await submitPromise;
    assert.equal(lateSubmitResp.toast?.content, zhCN.questionExpired);
    f.clock.advance(1000);
    await delay(30);
    assert.equal(f.paseo.responds.length, 0, "racing submit after restart must not reply to Paseo");
  });
});

const RETRY_TOO_LONG_FALLBACK_TEXT = "答案太长，手机上没法重试，请到电脑上的 Paseo 里答";

test("P026-Q-R03-RETRY1 28,672 字节确认卡提交失败后，重试卡缩短预览仍 <= 28 KB 且可重试提交", async t => {
  const f = await setupLegacy(t, { chatType: "p2p" });
  const qItems = Array.from({ length: 5 }, (_, i) => ({
    header: "Q" + i, question: "题目" + i, options: [] as string[], multiSelect: false,
  }));
  const { approval } = await f.triggerQuestion("m-r03-retry1", makeQuestionPerm("qr03-retry1", qItems));
  let patches = f.lark.patched.length;
  const first = ["🦊".repeat(2000), "🦊".repeat(2000), "🦊".repeat(2000), "🦊".repeat(500)];
  for (const [i, answer] of first.entries()) {
    await f.emitMsg({ id: "m-r03-retry1-" + i, chatType: "p2p", text: answer });
    await f.advanceUntil(() => f.lark.patched.length > patches, "reached next question " + i);
    patches = f.lark.patched.length;
  }
  const trial = renderQuestionCard({ approval, questions: qItems, answers: [...first, "a".repeat(100)], texts: zhCN });
  const exact = 100 + (CARD_MAX_BYTES - Buffer.byteLength(JSON.stringify(trial), "utf8"));
  assert.ok(exact >= 41 && exact <= 2000, `exact=${exact}`);
  const finalAnswer = "a".repeat(exact);
  await f.emitMsg({ id: "m-r03-retry1-exact", chatType: "p2p", text: finalAnswer });
  await f.advanceUntil(() => f.lark.patched.slice(patches).some(p => buttonByText(p.card, "提交") !== undefined), "confirm rendered");
  const confirmCard = f.lark.patched.at(-1)!.card;
  assert.equal(Buffer.byteLength(JSON.stringify(confirmCard), "utf8"), CARD_MAX_BYTES);

  // First submission rejected with invalid -> must produce a <= 28 KB retry card with shrunk previews
  const origRespond = f.paseo.respondPermission.bind(f.paseo);
  let attempts = 0;
  (f.paseo as any).respondPermission = async (...args: Parameters<typeof origRespond>) => {
    attempts++;
    if (attempts === 1) return { kind: "invalid" as const };
    return origRespond(...args);
  };

  const patchesBeforeSubmit = f.lark.patched.length;
  await f.cardAction(callbackValue(buttonByText(confirmCard, "提交")), { messageId: approval.messageId! });
  await f.advanceUntil(
    () => f.lark.patched.slice(patchesBeforeSubmit).some(p => p.messageId === approval.messageId && JSON.stringify(p.card).includes(zhCN.approvalRetry)),
    "retry card patched after invalid respond",
  );
  const retryCard = f.lark.patched.slice(patchesBeforeSubmit).find(p => JSON.stringify(p.card).includes(zhCN.approvalRetry))!.card;
  const retryBytes = Buffer.byteLength(JSON.stringify(retryCard), "utf8");
  assert.ok(retryBytes <= CARD_MAX_BYTES, `retry card must fit 28 KiB, got ${retryBytes}`);
  assert.ok(buttonByText(retryCard, "提交"), "shrunk retry card keeps submit button");

  // Second submission from the shrunk retry card delivers all 5 verbatim answers
  await f.cardAction(callbackValue(buttonByText(retryCard, "提交")), { messageId: approval.messageId! });
  await f.advanceUntil(() => f.paseo.responds.length === 1, "retry submission succeeded");
  assert.deepEqual(f.paseo.responds[0].response, {
    behavior: "allow",
    updatedInput: {
      answers: { Q0: first[0], Q1: first[1], Q2: first[2], Q3: first[3], Q4: finalAnswer },
    },
  });
});

test("P026-Q-R03-RETRY2 缩短预览仍放不下重试卡时，回退桌面卡提示且不再等答案", async t => {
  const f = await setupLegacy(t, { chatType: "p2p" });
  const qItems = Array.from({ length: 4 }, (_, i) => ({
    header: "Q" + i, question: "题目" + i, options: [] as string[], multiSelect: false,
  }));
  const { approval } = await f.triggerQuestion("m-r03-retry2", makeQuestionPerm("qr03-retry2", qItems));
  let patches = f.lark.patched.length;
  // 40-char ASCII prefix on every answer means shrinking all 4 previews from 40->1 saves at most ~156 B (< 186 B retry notice).
  const first3 = [
    "a".repeat(40) + "🦊".repeat(1960),
    "a".repeat(40) + "🦊".repeat(1960),
    "a".repeat(40) + "🦊".repeat(1960),
  ];
  for (const [i, answer] of first3.entries()) {
    await f.emitMsg({ id: "m-r03-retry2-" + i, chatType: "p2p", text: answer });
    await f.advanceUntil(() => f.lark.patched.length > patches, "reached next question " + i);
    patches = f.lark.patched.length;
  }
  const baseQ4 = "a".repeat(40) + "🦊".repeat(850);
  const trial = renderQuestionCard({ approval, questions: qItems, answers: [...first3, baseQ4], texts: zhCN });
  const extraAscii = CARD_MAX_BYTES - Buffer.byteLength(JSON.stringify(trial), "utf8");
  assert.ok(extraAscii >= 0 && 890 + extraAscii <= 2000, `extraAscii=${extraAscii}`);
  const exactQ4 = baseQ4 + "b".repeat(extraAscii);
  await f.emitMsg({ id: "m-r03-retry2-exact", chatType: "p2p", text: exactQ4 });
  await f.advanceUntil(() => f.lark.patched.slice(patches).some(p => buttonByText(p.card, "提交") !== undefined), "confirm rendered");
  const confirmCard = f.lark.patched.at(-1)!.card;
  assert.equal(Buffer.byteLength(JSON.stringify(confirmCard), "utf8"), CARD_MAX_BYTES);

  (f.paseo as any).respondPermission = async () => ({ kind: "invalid" as const });
  const patchesBeforeSubmit = f.lark.patched.length;
  await f.cardAction(callbackValue(buttonByText(confirmCard, "提交")), { messageId: approval.messageId! });
  await f.advanceUntil(
    () => f.lark.patched.slice(patchesBeforeSubmit).some(p => p.messageId === approval.messageId && plainTexts(p.card).includes(RETRY_TOO_LONG_FALLBACK_TEXT)),
    "retry fallback card patched",
  );
  const fallbackCard = f.lark.patched.slice(patchesBeforeSubmit).find(p => plainTexts(p.card).includes(RETRY_TOO_LONG_FALLBACK_TEXT))!.card;
  assert.ok(Buffer.byteLength(JSON.stringify(fallbackCard), "utf8") <= CARD_MAX_BYTES, "retry fallback card <= 28 KiB");
  assert.equal(buttonsOf(fallbackCard).length, 0, "retry fallback card has no interactive buttons");

  // Subsequent normal owner message must create a normal job (no open waiter left armed)
  await f.emitMsg({ id: "m-r03-retry2-normal", chatType: "p2p", text: "回退后的普通消息" });
  await f.until(async () => (await f.savedStateIfPresent())?.jobs.some(j => j.id === "m-r03-retry2-normal") === true, "normal job created after retry fallback");
  assert.equal(f.paseo.responds.length, 0);
});

test("P026-Q-R03-FALLBACK 任意桌面回退后（超长题干、含逗号多选、卡片放不下），主人普通消息均照常建任务且 Paseo 收到 0 次回复", async t => {
  await t.test("huge open-text prompt falls back to desktop and does not intercept normal messages", async st => {
    const f = await setupLegacy(st, { chatType: "p2p" });
    const perm = makeQuestionPerm("qr03-huge-prompt", [{ header: "Huge", question: "长".repeat(10000), options: [] }]);
    const { approval, card } = await f.triggerQuestion("m-r03-huge", perm);
    assert.ok(plainTexts(card).includes(zhCN.approvalAnswerInPaseo), "huge prompt rendered desktop fallback");
    assert.equal(buttonsOf(card).length, 0);
    assert.ok(Buffer.byteLength(JSON.stringify(card), "utf8") <= CARD_MAX_BYTES);

    const sentBefore = f.lark.sent.length;
    await f.emitMsg({ id: "m-r03-huge-normal", chatType: "p2p", text: "下一条普通消息" });
    await f.advanceUntil(
      async () => (await f.savedStateIfPresent())?.jobs.some(j => j.id === "m-r03-huge-normal") === true,
      "normal message creates job after huge-prompt desktop fallback",
    );
    assert.equal(f.lark.sent.slice(sentBefore).some(s => cardTextAll(s.card).includes(TOO_LONG_TEXT)), false, "must not send too-long notice");
    assert.equal(f.lark.patched.some(p => p.messageId === approval.messageId && JSON.stringify(p.card).includes("下一条普通消息")), false);
    assert.equal(f.paseo.responds.length, 0);
  });

  await t.test("open question paired with comma multi-select falls back to desktop and does not intercept normal messages", async st => {
    const f = await setupLegacy(st, { chatType: "p2p" });
    const perm = makeQuestionPerm("qr03-comma-open", [
      { header: "Open", question: "输入备注？", options: [] },
      { header: "Loc", question: "选城市？", options: ["Portland, OR", "Seattle"], multiSelect: true },
    ]);
    const { card } = await f.triggerQuestion("m-r03-comma-open", perm);
    assert.ok(plainTexts(card).includes(COMMA_FALLBACK_TEXT));
    assert.equal(buttonsOf(card).length, 0);

    await f.emitMsg({ id: "m-r03-comma-normal", chatType: "p2p", text: "逗号回退后的普通消息" });
    await f.advanceUntil(
      async () => (await f.savedStateIfPresent())?.jobs.some(j => j.id === "m-r03-comma-normal") === true,
      "normal message creates job after comma desktop fallback",
    );
    assert.equal(f.paseo.responds.length, 0);
  });

  await t.test("role bot huge open-text prompt falls back to desktop and does not intercept normal messages", async st => {
    const f = await setupRole(st, { chatType: "p2p" });
    const perm = makeQuestionPerm("qr03-role-huge", [{ header: "Huge", question: "长".repeat(10000), options: [] }]);
    const { card } = await f.triggerQuestion("m-r03-role-huge", perm);
    assert.ok(plainTexts(card).includes(zhCN.approvalAnswerInPaseo));
    assert.equal(buttonsOf(card).length, 0);
    assert.ok(Buffer.byteLength(JSON.stringify(card), "utf8") <= CARD_MAX_BYTES);

    await f.emitMsg({ id: "m-r03-role-normal", chatType: "p2p", text: "角色路径普通消息" });
    await f.advanceUntil(
      async () => (await f.savedStateIfPresent())?.jobs.some(j => j.id === "m-r03-role-normal") === true,
      "role normal message creates job after desktop fallback",
    );
    assert.equal(f.paseo.responds.length, 0);
  });
});
