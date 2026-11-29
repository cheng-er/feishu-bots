// P026-X (X3, X4, X5): stop button zero extra messages, text stop threaded receipt, stop 3-state copy,
// status card "处理记录" rename, and active card "最近更新 HH:MM" without extra updates.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { afterEach, beforeEach, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createStatusLane, resetPanelFallbackForTest } from "../../server/cards/status-lane.ts";
import type { StopSnapshot } from "../../server/commands/stop.ts";
import { renderStatusCard, statusCardUuid } from "../../server/core/status-card.ts";
import type { AgentProgress, ProgressStep, RespondResult, SendResult, TurnRead } from "../../server/core/types.ts";
import type { AgentPort } from "../../server/paseo/agents.ts";
import { createRoleRuntime, createRuntime } from "../../server/runtime.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { writeAppSecret } from "../../server/store/secret-store.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { en } from "../../shared/i18n/en.ts";
import { zhCN } from "../../shared/i18n/zh-CN.ts";
import { preferences } from "../../shared/settings.ts";
import type { Binding, Job, PluginState } from "../../shared/state.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLark, wireCardAction, wireEvent } from "../fakes/fake-lark.ts";
import { FakeLarkHttp } from "../fakes/fake-lark-http.ts";
import { FakeSettings } from "../fakes/fake-settings.ts";
import { readJsonIfPresent } from "../helpers/wait.ts";

const APP_ID = "cli_0000000000000262";
const ROLE_APP_ID = "cli_0000000000000263";
const OWNER = "ou_owner_p026x";
const GROUP_CHAT = "oc_group_p026x";
const DM_CHAT = "oc_dm_p026x";
const AGENT = "agent_p026x";
const TZ = "Asia/Shanghai";
const START_ISO = "2026-11-29T04:10:00.000Z"; // 12:10 Asia/Shanghai

beforeEach(() => resetPanelFallbackForTest());
afterEach(() => resetPanelFallbackForTest());

type CardNode = Record<string, any>;

function collectNodes(value: unknown, out: CardNode[] = []): CardNode[] {
  if (Array.isArray(value)) for (const item of value) collectNodes(item, out);
  else if (value && typeof value === "object") {
    const rec = value as CardNode;
    if (typeof rec.tag === "string") out.push(rec);
    for (const child of Object.values(rec)) collectNodes(child, out);
  }
  return out;
}

function buttonsOf(card: unknown): CardNode[] {
  return collectNodes(card).filter(n => n.tag === "button");
}

function panelsOf(card: unknown): CardNode[] {
  return collectNodes(card).filter(n => n.tag === "collapsible_panel");
}

function cardText(card: unknown): string {
  return JSON.stringify(card);
}

function clockAt(iso: string) {
  const c = new FakeClock();
  c.advance(Date.parse(iso) - Date.parse(c.now()));
  return c;
}

class StopStatusPort implements AgentPort {
  online = true;
  connected = () => this.online;
  busy = false;
  activeTurnId: string | null = "turn-x";
  turnIdByKey = new Map<string, string | null>();
  cancelCalls: string[] = [];
  sends: Array<{ agentId: string; text: string; key: string }> = [];
  cancelError?: Error;
  cancelClearsBusy = true;
  snapshotError?: Error;
  progressValue: AgentProgress = { turnFound: true, phase: "thinking", waiting: false };
  finalReplyResult:
    | { kind: "pending" }
    | { kind: "reply"; text: string }
    | { kind: "attention"; reason: "interrupted" | "error" } = { kind: "pending" };

  async receiptsSupported() { return true; }
  async snapshot() { return { archived: false, busy: this.busy }; }
  async agentInfo() { return { archived: false, cwd: "/work" }; }
  async tail() { return { epoch: "e", seq: 1 }; }
  async submitted() { return "found" as const; }
  async send(agentId: string, text: string, key: string) {
    this.busy = true;
    this.activeTurnId = "turn-" + key;
    this.turnIdByKey.set(key, this.activeTurnId);
    this.sends.push({ agentId, text, key });
    return "accepted" as const;
  }
  async progress(): Promise<AgentProgress> { return this.progressValue; }
  async readTurn(_agentId: string, cursor: { epoch: string; seq: number; turnId: string | null }): Promise<TurnRead> {
    return { kind: "items", cursor, items: [], more: false };
  }
  async permissions() { return []; }
  async respondPermission(): Promise<RespondResult> { return { kind: "uncertain" }; }
  async finalReply() { return this.finalReplyResult; }
  async stopSnapshot(): Promise<StopSnapshot | null> {
    if (this.snapshotError) throw this.snapshotError;
    return { archived: false, busy: this.busy, activeTurnId: this.busy ? this.activeTurnId : null };
  }
  async turnOf(_agentId: string, _after: { epoch: string; seq: number }, requestId: string) {
    return this.turnIdByKey.get(requestId) ?? this.activeTurnId;
  }
  async cancelAgent(agentId: string) {
    this.cancelCalls.push(agentId);
    if (this.cancelError) throw this.cancelError;
    if (this.cancelClearsBusy) {
      this.busy = false;
      this.activeTurnId = null;
    }
  }
  async close() {}
}

async function setupSingle(
  t: TestContext,
  opts: { chatId?: string; chatType?: "group" | "p2p"; locale?: "zh-CN" | "en" } = {},
) {
  const chatId = opts.chatId ?? (opts.chatType === "p2p" ? DM_CHAT : GROUP_CHAT);
  const chatType = opts.chatType ?? "group";
  const home = await mkdtemp(join(tmpdir(), "p026x-stop-"));
  const root = join(home, "plugin-data", "feishu-bots");
  const clock = clockAt(START_ISO);
  const port = new StopStatusPort();
  const lark = new FakeLarkHttp();
  const feishu = await lark.install(t);
  lark.chat = () => ({ body: { code: 0, data: { chat_mode: chatType === "p2p" ? "p2p" : "group", name: "Chat" } } });
  const settings = new FakeSettings(opts.locale ?? "zh-CN");

  await writeAppSecret(root, { appId: APP_ID, appSecret: "fixture" });
  const seed = new StateStore({ root });
  await seed.load();
  await seed.update(draft => {
    const binding: Binding = { chatId, agentId: AGENT, ownerOpenId: OWNER, boundAt: "2026-11-29T04:00:00.000Z" };
    draft.bindings.push(binding);
  });
  await seed.close();

  const make = () =>
    createRuntime({
      root,
      home: dirname(dirname(root)),
      preferences: settings.registerSettings(preferences),
      connect: async () => port,
      feishu,
      clock,
      timeZone: TZ,
      statusCards: true,
      streaming: false,
      approvals: false,
    });
  let runtime = make();
  t.after(async () => {
    await runtime.stop();
    await rm(home, { recursive: true, force: true });
  });
  await runtime.start();

  const statePath = join(root, "state.json");
  const state = async () => JSON.parse(await readFile(statePath, "utf8")) as PluginState;
  const savedJobIfPresent = async (id: string) => (await readJsonIfPresent<PluginState>(statePath))?.jobs.find(j => j.id === id);

  async function until(cond: () => boolean | Promise<boolean>, label: string, stepMs = 0) {
    const end = performance.now() + 15_000;
    while (performance.now() < end) {
      if (await cond()) return;
      if (stepMs > 0) clock.advance(stepMs);
      await delay(15);
    }
    assert.ok(await cond(), label);
  }

  async function sendMessage(
    id: string,
    text: string,
    extra: { threadId?: string; rootId?: string; mentions?: unknown[] } = {},
  ) {
    await lark.invoke(
      wireEvent({
        sender: { sender_id: { open_id: OWNER }, sender_type: "user" },
        message: {
          message_id: id,
          chat_id: chatId,
          chat_type: chatType,
          message_type: "text",
          create_time: String(Date.parse(clock.now())),
          content: JSON.stringify({ text }),
          mentions:
            extra.mentions ??
            (chatType === "group" ? [{ key: "@_bot", id: { open_id: "bot" }, mentioned_type: "bot" }] : []),
          ...(extra.threadId ? { thread_id: extra.threadId } : {}),
          ...(extra.rootId ? { root_id: extra.rootId } : {}),
        },
      }),
    );
  }

  async function startJob(id: string, text = chatType === "group" ? "@_bot write an essay" : "write an essay", extra: { threadId?: string; rootId?: string } = {}) {
    await sendMessage(id, text, extra);
    let found: Job | undefined;
    await until(async () => {
      const j = await savedJobIfPresent(id);
      if (j?.dispatch === "sent" && Boolean(j.card?.messageId)) {
        found = j;
        return true;
      }
      return false;
    }, "job dispatched and status card created", 100);
    return { job: found!, messageId: found!.card!.messageId! };
  }

  async function clickStop(jobId: string, messageId: string) {
    return lark.invoke(
      wireCardAction(
        { action: "stop_job", jobId },
        { openId: OWNER, chatId, messageId, eventId: "evt-" + Math.random().toString(16).slice(2, 10) },
      ),
    ) as Promise<{ toast?: { type: string; content: string } } | undefined>;
  }

  return {
    chatId,
    clock,
    port,
    lark,
    state,
    savedJobIfPresent,
    until,
    sendMessage,
    startJob,
    clickStop,
    async restart() {
      await runtime.stop();
      runtime = make();
      await runtime.start();
    },
  };
}

test("P026-X-10 group thread Stop button gives toast + in-place card update with ZERO extra messages/cards", async t => {
  const f = await setupSingle(t, { chatType: "group" });
  const { messageId } = await f.startJob("m_x10", "@_bot work in thread", { threadId: "omt_10", rootId: "om_root_10" });

  const sentCountBefore = f.lark.sent.length;
  const postRequestsBefore = f.lark.requests.filter(
    r => r.method === "POST" && (r.path === "/open-apis/im/v1/messages" || r.path.endsWith("/reply")),
  ).length;

  const toastRes = await f.clickStop("m_x10", messageId);
  assert.deepEqual(toastRes, { toast: { type: "info", content: zhCN.cardStopping } });

  await f.until(async () => (await f.savedJobIfPresent("m_x10"))?.card?.closed === true, "status card closed", 500);
  // Let any lingering async notice tasks settle so a leaked notify would definitely be caught.
  f.clock.advance(5000);
  await delay(60);

  const sentAfter = f.lark.sent.slice(sentCountBefore);
  assert.deepEqual(sentAfter, [], "Stop button must send ZERO new messages or notice cards");
  const postRequestsAfter = f.lark.requests.filter(
    r => r.method === "POST" && (r.path === "/open-apis/im/v1/messages" || r.path.endsWith("/reply")),
  ).length;
  assert.equal(postRequestsAfter, postRequestsBefore, "Stop button must make ZERO POST message/reply calls");

  const finalPatch = f.lark.patched.findLast(p => p.messageId === messageId)!;
  assert.ok(finalPatch, "status card must be patched in place");
  assert.match(cardText(finalPatch.card), /\*\*已停止\*\*/);
  assert.ok(cardText(finalPatch.card).includes("之前已经做完的操作不会撤销"), "stopped card must include X4 grey hint");
  assert.deepEqual(buttonsOf(finalPatch.card), [], "Stop button must be removed on stopped card");
});

test("P026-X-11 private DM Stop button gives toast + in-place card update with ZERO extra messages/cards", async t => {
  const f = await setupSingle(t, { chatType: "p2p" });
  const { messageId } = await f.startJob("m_x11", "dm work");
  const sentCountBefore = f.lark.sent.length;

  const toastRes = await f.clickStop("m_x11", messageId);
  assert.deepEqual(toastRes, { toast: { type: "info", content: zhCN.cardStopping } });
  await f.until(async () => (await f.savedJobIfPresent("m_x11"))?.card?.closed === true, "DM status card closed", 500);
  f.clock.advance(5000);
  await delay(60);

  assert.equal(f.lark.sent.length, sentCountBefore, "DM Stop button must send ZERO new messages or cards");
  const finalPatch = f.lark.patched.findLast(p => p.messageId === messageId)!;
  assert.match(cardText(finalPatch.card), /\*\*已停止\*\*/);
  assert.ok(cardText(finalPatch.card).includes("之前已经做完的操作不会撤销"));
  assert.deepEqual(buttonsOf(finalPatch.card), []);

  // Also check multi-bot role runtime in DM: clicking Stop button sends ZERO extra notice cards.
  const roleRoot = await mkdtemp(join(tmpdir(), "p026x-11-role-"));
  const roleClock = clockAt(START_ISO);
  const seed = assembleStorage(roleRoot, ROLE_APP_ID);
  await seed.secrets.write({ appId: ROLE_APP_ID, appSecret: "role-secret" });
  await seed.state.load();
  await seed.state.update(draft => {
    draft.f6AppId = ROLE_APP_ID;
    draft.verifiedFeishuIdentity = { appId: ROLE_APP_ID, openId: OWNER, verifiedAt: "2026-11-29T04:00:00.000Z" };
  });
  await seed.close();

  const roleLark = new FakeLark();
  const rolePort = new StopStatusPort();
  const roleStorage = assembleStorage(roleRoot, ROLE_APP_ID);
  const roleRuntime = createRoleRuntime(
    {
      appId: ROLE_APP_ID,
      name: "RoleStopBot",
      description: "",
      origin: "register",
      enabled: true,
      managedBy: { appId: APP_ID, openId: OWNER },
      target: { agentId: AGENT, cwd: roleRoot, ownerOpenId: OWNER, boundAt: "2026-11-29T04:00:00.000Z" },
    },
    roleStorage,
    {
      home: roleRoot,
      clock: roleClock,
      claimApplication: async () => async () => {},
      feishuForApp: async () => roleLark.deps,
      connectRole: async () => ({ connected: () => true, close: async () => {}, agent: rolePort }),
      mediaLocale: () => "zh-CN",
    },
  );
  t.after(async () => {
    await roleRuntime.stop();
    await rm(roleRoot, { recursive: true, force: true });
  });
  await roleRuntime.start();

  const dmMsg = wireEvent({
    sender: { sender_id: { open_id: OWNER }, sender_type: "user" },
    message: {
      message_id: "m_role_dm",
      chat_id: DM_CHAT,
      chat_type: "p2p",
      message_type: "text",
      create_time: String(Date.parse(roleClock.now())),
      content: JSON.stringify({ text: "role dm work" }),
    },
  });
  (dmMsg.header as Record<string, unknown>).app_id = ROLE_APP_ID;
  await roleLark.invoke(dmMsg);
  for (let i = 0; i < 60 && !roleStorage.state.get().jobs.find(j => j.id === "m_role_dm")?.card?.messageId; i++) {
    roleClock.advance(200);
    await delay(15);
  }
  const roleMsgId = roleStorage.state.get().jobs.find(j => j.id === "m_role_dm")!.card!.messageId!;
  const roleSentBefore = roleLark.sent.length;
  const roleAction = wireCardAction(
    { action: "stop_job", jobId: "m_role_dm" },
    { openId: OWNER, chatId: DM_CHAT, messageId: roleMsgId, eventId: "evt-role-dm-stop" },
  );
  (roleAction.header as Record<string, unknown>).app_id = ROLE_APP_ID;
  await roleLark.invoke(roleAction);
  for (let i = 0; i < 60 && !roleStorage.state.get().jobs.find(j => j.id === "m_role_dm")?.card?.closed; i++) {
    roleClock.advance(500);
    await delay(15);
  }
  await delay(50);
  assert.equal(roleLark.sent.length, roleSentBefore, "role DM Stop button must send ZERO extra cards");
  const roleFinalPatch = roleLark.patched.findLast(p => p.messageId === roleMsgId)!;
  assert.match(cardText(roleFinalPatch.card), /\*\*已停止\*\*/);
  assert.ok(cardText(roleFinalPatch.card).includes("之前已经做完的操作不会撤销"));
});

test("P026-X-12 text stop inside a group thread sends X4 receipt inside that thread", async t => {
  const f = await setupSingle(t, { chatType: "group" });
  const { messageId } = await f.startJob("m_x12_work", "@_bot work", { threadId: "omt_12", rootId: "om_root_12" });

  await f.sendMessage("m_x12_stop", "@_bot 停止", { threadId: "omt_12", rootId: "om_root_12" });
  await f.until(() => f.lark.sent.some(s => s.uuid.startsWith("stop:")), "threaded stop receipt sent", 100);
  await f.until(async () => (await f.savedJobIfPresent("m_x12_work"))?.card?.closed === true, "card closed", 500);

  const replyReq = f.lark.requests.find(
    r => r.method === "POST" && r.path === "/open-apis/im/v1/messages/m_x12_stop/reply",
  );
  assert.ok(replyReq, "text stop inside group thread must use /messages/{stopMsgId}/reply");
  assert.equal((replyReq.body as Record<string, unknown>).reply_in_thread, true);
  assert.equal(
    f.lark.requests.some(
      r => r.method === "POST" && r.path === "/open-apis/im/v1/messages" && String(r.data.uuid).startsWith("stop:"),
    ),
    false,
    "stop receipt must NOT be posted directly to group main chat",
  );

  const stopNotice = f.lark.sent.find(s => s.uuid.startsWith("stop:"))!;
  assert.ok(cardText(stopNotice.card).includes("已停止。之前已经做完的操作不会撤销。"), "must use X4 stopped copy");

  const finalPatch = f.lark.patched.findLast(p => p.messageId === messageId)!;
  assert.match(cardText(finalPatch.card), /\*\*已停止\*\*/);
  assert.ok(cardText(finalPatch.card).includes("之前已经做完的操作不会撤销"));
});

test("P026-X-13 text stop in group main chat opens a thread rooted at that stop message, never posting to main chat", async t => {
  await t.test("group main chat opens thread rooted at stop message", async st => {
    const f = await setupSingle(st, { chatType: "group" });
    await f.startJob("m_x13_work", "@_bot work");

    // Send text stop directly in group main chat (no threadId/rootId).
    await f.sendMessage("m_x13_stop_root", "@_bot 停止");
    await f.until(() => f.lark.sent.some(s => s.uuid.startsWith("stop:")), "stop receipt sent", 100);

    const replyReq = f.lark.requests.find(
      r => r.method === "POST" && r.path === "/open-apis/im/v1/messages/m_x13_stop_root/reply",
    );
    assert.ok(replyReq, "group main chat text stop must reply to itself to open a thread");
    assert.equal((replyReq.body as Record<string, unknown>).reply_in_thread, true);
    assert.equal(
      f.lark.requests.some(
        r => r.method === "POST" && r.path === "/open-apis/im/v1/messages" && String(r.data.uuid).startsWith("stop:"),
      ),
      false,
      "must NOT post stop receipt to group main chat",
    );

    // Idle case in group main chat also replies in thread with unchanged stopIdle copy.
    await f.sendMessage("m_x13_idle", "@_bot 停止");
    await f.until(() => f.lark.sent.filter(s => s.uuid.startsWith("stop:")).length === 2, "idle stop receipt sent", 100);
    const idleReq = f.lark.requests.find(
      r => r.method === "POST" && r.path === "/open-apis/im/v1/messages/m_x13_idle/reply",
    );
    assert.ok(idleReq, "idle text stop in group must also reply in thread");
    assert.equal((idleReq.body as Record<string, unknown>).reply_in_thread, true);
    assert.ok(cardText(f.lark.sent.findLast(s => s.uuid.startsWith("stop:"))!.card).includes("现在没有正在进行的任务。"));
  });

  await t.test("private DM text stop sends directly via /messages (not /reply)", async st => {
    const fDm = await setupSingle(st, { chatType: "p2p" });
    await fDm.startJob("m_x13_dm_work", "dm work");
    await fDm.sendMessage("m_x13_dm_stop", "停止");
    await fDm.until(() => fDm.lark.sent.some(s => s.uuid.startsWith("stop:")), "DM stop receipt sent", 100);
    assert.ok(
      fDm.lark.requests.some(
        r => r.method === "POST" && r.path === "/open-apis/im/v1/messages" && String(r.data.uuid).startsWith("stop:"),
      ),
      "DM text stop should send directly to DM chat",
    );
    assert.equal(
      fDm.lark.requests.some(r => r.path === "/open-apis/im/v1/messages/m_x13_dm_stop/reply"),
      false,
      "DM text stop must not open a thread",
    );
  });
});

test("P026-X-14 uncertain stop result shows 「没确认停下」 (never 「已停止」) on both button and text paths, and degrades cleanly after restart", async t => {
  // 1) Button path: cancelAgent rejects -> 0 extra messages, status card updates to 没确认停下 + Paseo hint, never 已停止.
  await t.test("button path uncertain", async st => {
    const f = await setupSingle(st, { chatType: "group" });
    const { messageId } = await f.startJob("m_x14_btn", "@_bot long task");
    f.port.cancelError = new Error("host unreachable");
    const sentBefore = f.lark.sent.length;

    const toast = await f.clickStop("m_x14_btn", messageId);
    assert.deepEqual(toast, { toast: { type: "info", content: zhCN.cardStopping } });

    await f.until(
      () => f.lark.patched.some(p => p.messageId === messageId && cardText(p.card).includes("没确认停下")),
      "status card patched to 没确认停下",
      500,
    );
    const uncertainPatch = f.lark.patched.findLast(p => p.messageId === messageId)!;
    const json = cardText(uncertainPatch.card);
    assert.ok(json.includes("没确认停下"), "card title must be 没确认停下");
    assert.ok(json.includes("请到电脑上的 Paseo 看一下"), "card must include X4 uncertain grey hint");
    assert.equal(json.includes("已停止"), false, "uncertain card must NEVER display 已停止");
    assert.equal(f.lark.sent.length, sentBefore, "button path must send ZERO extra notice cards");
    assert.equal((await f.savedJobIfPresent("m_x14_btn"))?.stoppedAt, undefined);

    // Restart clears in-memory uncertain state cleanly without error or stuck card; turn later finishes as done.
    await f.restart();
    f.port.finalReplyResult = { kind: "reply", text: "recovered reply" };
    await f.until(async () => (await f.savedJobIfPresent("m_x14_btn"))?.card?.closed === true, "card closes cleanly after restart", 500);
    const donePatch = f.lark.patched.findLast(p => p.messageId === messageId)!;
    assert.match(cardText(donePatch.card), /\*\*已回复\*\*/);
  });

  // 2) Text path: cancelAgent rejects -> threaded X4 uncertain receipt AND status card shows 没确认停下 (never 已停止).
  await t.test("text path uncertain", async st => {
    const f = await setupSingle(st, { chatType: "group" });
    const { messageId } = await f.startJob("m_x14_txt", "@_bot long task");
    f.port.cancelError = new Error("host unreachable");

    await f.sendMessage("m_x14_txt_stop", "@_bot 停止");
    await f.until(() => f.lark.sent.some(s => s.uuid.startsWith("stop:")), "text uncertain receipt sent", 100);
    await f.until(
      () => f.lark.patched.some(p => p.messageId === messageId && cardText(p.card).includes("没确认停下")),
      "text path also patches status card to 没确认停下",
      500,
    );

    const stopNotice = f.lark.sent.find(s => s.uuid.startsWith("stop:"))!;
    assert.ok(
      cardText(stopNotice.card).includes("暂时确认不了有没有停下，请到电脑上的 Paseo 看一下。"),
      "text receipt must match X4 uncertain wording",
    );
    const uncertainPatch = f.lark.patched.findLast(p => p.messageId === messageId)!;
    assert.ok(cardText(uncertainPatch.card).includes("没确认停下"));
    assert.ok(cardText(uncertainPatch.card).includes("请到电脑上的 Paseo 看一下"));
    assert.equal(cardText(uncertainPatch.card).includes("已停止"), false, "uncertain card must NEVER display 已停止");
  });

  // Check stopDoneUnpersisted wording follows X4 rule.
  assert.equal(zhCN.stopDoneUnpersisted, "已停止。之前已经做完的操作不会撤销，但停止记录没保存成功。");
  assert.equal(zhCN.stopDoneReplied, "这次任务已经回复完了，不需要停止。");
});

test("P026-X-15 status card collapsible panel title is 「处理记录 · N 步」 (zh-CN) and 「Activity · N steps」 (en) with unchanged count", () => {
  const steps: ProgressStep[] = [
    { kind: "tool", action: "read", name: "read", target: "package.json" },
    { kind: "tool", action: "shell", name: "bash", target: "git status" },
    { kind: "text", text: "检查完毕" },
  ];

  const zhCard = renderStatusCard({ kind: "tool", endedAt: null }, { texts: zhCN, jobId: "j_15", steps });
  const zhPanels = panelsOf(zhCard);
  assert.equal(zhPanels.length, 1);
  assert.equal(zhPanels[0].header.title.content, "<font color='grey'>处理记录 · 3 步</font>");
  assert.equal(cardText(zhCard).includes("思考过程"), false);

  const zhOne = renderStatusCard({ kind: "done", endedAt: START_ISO }, { texts: zhCN, timeZone: TZ, steps: steps.slice(0, 1) });
  assert.equal(panelsOf(zhOne)[0].header.title.content, "<font color='grey'>处理记录 · 1 步</font>");

  const enCard = renderStatusCard({ kind: "tool", endedAt: null }, { texts: en, jobId: "j_15_en", steps });
  assert.equal(panelsOf(enCard)[0].header.title.content, "<font color='grey'>Activity · 3 steps</font>");
  assert.equal(cardText(enCard).includes("Thinking ·"), false);

  const enOne = renderStatusCard({ kind: "done", endedAt: START_ISO }, { texts: en, timeZone: TZ, steps: steps.slice(0, 1) });
  assert.equal(panelsOf(enOne)[0].header.title.content, "<font color='grey'>Activity · 1 step</font>");
});

test("P026-X-16 active status card updates 「最近更新 HH:MM」 across 2 minutes without adding any extra card updates", async t => {
  const root = await mkdtemp(join(tmpdir(), "p026x-16-"));
  const clock = clockAt(START_ISO); // 12:10 Asia/Shanghai
  const store = new StateStore({ root });
  await store.load();
  const progressMap = new Map<string, AgentProgress>();
  const sent: Array<{ card: CardNode; uuid: string }> = [];
  const patched: Array<{ messageId: string; card: CardNode }> = [];

  const lane = createStatusLane({
    store,
    clock,
    texts: () => zhCN,
    progressOf: id => progressMap.get(id) ?? null,
    isActive: () => true,
    timeZone: TZ,
    streaming: false,
    channel: {
      sendCard: async (_chatId, card, uuid): Promise<SendResult> => {
        sent.push({ card: card as CardNode, uuid });
        return { kind: "sent", messageId: "om_x16_" + sent.length };
      },
      patchCard: async (messageId, card): Promise<SendResult> => {
        patched.push({ messageId, card: card as CardNode });
        return { kind: "sent", messageId };
      },
      uploadImage: async () => "img_spin",
    },
  });
  t.after(async () => {
    await lane.stop();
    await store.close();
    await rm(root, { recursive: true, force: true });
  });

  await store.update(draft => {
    draft.jobs.push({
      id: "j_x16",
      chatId: GROUP_CHAT,
      agentId: AGENT,
      ownerOpenId: OWNER,
      text: "hi",
      createdAt: clock.now(),
      dispatch: "sent",
      after: { epoch: "e", seq: 0 },
      reply: null,
      card: null,
    });
  });

  async function waitFor(cond: () => boolean, label: string) {
    const end = performance.now() + 5000;
    while (!cond() && performance.now() < end) {
      clock.advance(0);
      await delay(10);
    }
    assert.ok(cond(), label);
  }

  // Update 1 (initial create at 12:10): shows 最近更新 12:10.
  lane.kick("j_x16");
  await waitFor(() => sent.length === 1 && store.get().jobs[0].card?.shown?.kind === "thinking", "initial create at 12:10");
  assert.ok(cardText(sent[0].card).includes("最近更新 12:10"), "create card must show 最近更新 12:10: " + cardText(sent[0].card));
  assert.equal(patched.length, 0);

  // Advance fake clock 2 minutes WITHOUT any phase or step change -> MUST trigger ZERO extra updates!
  clock.advance(2 * 60_000); // now 12:12 Asia/Shanghai
  lane.kick("j_x16");
  await delay(50);
  assert.equal(patched.length, 0, "must NOT patch card solely to refresh timestamp when state has not changed");

  // Update 2 (phase transitions to tool at 12:12): 1 patch, shows 最近更新 12:12.
  progressMap.set("j_x16", { turnFound: true, phase: "tool", waiting: false });
  lane.kick("j_x16");
  await waitFor(() => patched.length === 1, "first real update at 12:12");
  assert.ok(cardText(patched[0].card).includes("最近更新 12:12"), "first patch must show 最近更新 12:12");
  assert.equal(cardText(patched[0].card).includes("最近更新 12:10"), false);

  // Advance fake clock another 2 minutes (12:14) and transition to writing -> 2nd patch shows 最近更新 12:14.
  clock.advance(2 * 60_000); // now 12:14 Asia/Shanghai
  progressMap.set("j_x16", { turnFound: true, phase: "writing", waiting: false });
  lane.kick("j_x16");
  await waitFor(() => patched.length === 2, "second real update at 12:14");
  assert.ok(cardText(patched[1].card).includes("最近更新 12:14"), "second patch must show 最近更新 12:14");
  assert.equal(cardText(patched[1].card).includes("最近更新 12:12"), false);
  // Total card updates = 1 create + 2 patches (exact same count as before X5).
  assert.equal(sent.length, 1);
  assert.equal(patched.length, 2);

  // Also check queued and waiting active kinds carry 最近更新 HH:MM when created/updated.
  await store.update(draft => {
    draft.jobs.push({
      id: "j_x16_q",
      chatId: GROUP_CHAT,
      agentId: AGENT,
      ownerOpenId: OWNER,
      text: "queued",
      createdAt: clock.now(),
      dispatch: "pending",
      after: null,
      reply: null,
      card: null,
    });
  });
  lane.kick("j_x16_q");
  await waitFor(() => sent.length === 2, "queued card created at 12:14");
  assert.ok(cardText(sent[1].card).includes("最近更新 12:14"), "queued card must also show 最近更新 12:14");
});

test("P026-X-17 finished status cards (done, stopped, cancelled, failed) never show 「最近更新」", () => {
  for (const kind of ["done", "stopped", "cancelled", "failed"] as const) {
    const zhCard = renderStatusCard(
      { kind, endedAt: START_ISO },
      { texts: zhCN, timeZone: TZ, jobId: "j_17" },
    );
    assert.equal(cardText(zhCard).includes("最近更新"), false, `zh ${kind} final card must not show 最近更新`);
    assert.ok(cardText(zhCard).includes("12:10"), `zh ${kind} final card keeps endedAt time`);

    const enCard = renderStatusCard(
      { kind, endedAt: START_ISO },
      { texts: en, timeZone: TZ, jobId: "j_17_en" },
    );
    assert.equal(cardText(enCard).includes("Updated "), false, `en ${kind} final card must not show Updated`);
  }
});
