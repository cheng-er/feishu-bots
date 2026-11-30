import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test, { afterEach, beforeEach, type TestContext } from "node:test";
import { scheduler, setTimeout as delay } from "node:timers/promises";
import { resetPanelFallbackForTest } from "../../server/cards/status-lane.ts";
import type { StopSnapshot } from "../../server/commands/stop.ts";
import type { AgentProgress, RespondResult, TurnRead } from "../../server/core/types.ts";
import type { AgentPort } from "../../server/paseo/agents.ts";
import { createRoleRuntime, createRuntime } from "../../server/runtime.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { writeAppSecret } from "../../server/store/secret-store.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { preferences } from "../../shared/settings.ts";
import { emptyState, type Binding, type Job, type PluginState } from "../../shared/state.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLark, wireCardAction, wireEvent } from "../fakes/fake-lark.ts";
import { FakeLarkHttp } from "../fakes/fake-lark-http.ts";
import { FakeSettings } from "../fakes/fake-settings.ts";
import { readJsonIfPresent, waitUntil } from "../helpers/wait.ts";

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

function cardText(card: unknown): string {
  return JSON.stringify(card ?? null);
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
  cancelGate?: Promise<void>;
  sendGate?: Promise<void>;
  replyGate?: { entered: () => void; result: Promise<string> };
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
    await this.sendGate;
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
  finished = new Map<string, string>();
  unknownOrigin = false;
  async finalReply(_agentId: string, _after: unknown, key: string) {
    if (this.replyGate) {
      const gate = this.replyGate;
      this.replyGate = undefined;
      gate.entered();
      return { kind: "reply" as const, text: await gate.result };
    }
    const text = this.finished.get(key);
    return text ? { kind: "reply" as const, text } : this.finalReplyResult;
  }
  async turnOrigin(_agentId: string, _after: unknown, key: string) {
    const turnId = this.turnIdByKey.get(key);
    return this.unknownOrigin || !turnId ? { kind: "unknown" as const } : { kind: "ours" as const, turnId };
  }
  finish(key: string) {
    this.finished.set(key, "Completed " + key);
    this.busy = false;
  }
  async stopSnapshot(): Promise<StopSnapshot | null> {
    if (this.snapshotError) throw this.snapshotError;
    return { archived: false, busy: this.busy, activeTurnId: this.busy ? this.activeTurnId : null };
  }
  async turnOf(_agentId: string, _after: { epoch: string; seq: number }, requestId: string) {
    return this.turnIdByKey.get(requestId) ?? this.activeTurnId;
  }
  async cancelAgent(agentId: string) {
    this.cancelCalls.push(agentId);
    await this.cancelGate;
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
  opts: { chatId?: string; chatType?: "group" | "p2p"; legacy?: boolean; role?: boolean; streaming?: boolean; statusCards?: boolean } = {},
) {
  const chatId = opts.chatId ?? (opts.chatType === "p2p" ? DM_CHAT : GROUP_CHAT);
  const chatType = opts.chatType ?? "group";
  const home = await mkdtemp(join(tmpdir(), "p026x-stop-"));
  const root = join(home, "plugin-data", "feishu-bots");
  const clock = clockAt(START_ISO);
  const port = new StopStatusPort();
  let removeWire = () => {};
  const wireContext = { after(hook: () => void) { removeWire = hook; } } as TestContext;
  t.after(() => removeWire());
  let lark = new FakeLarkHttp();
  let feishu = await lark.install(wireContext);
  lark.chat = () => ({ body: { code: 0, data: { chat_mode: chatType === "p2p" ? "p2p" : "group", name: "Chat" } } });
  const settings = new FakeSettings("zh-CN");

  let storage = opts.role ? assembleStorage(root, ROLE_APP_ID) : undefined;
  if (storage) await storage.secrets.write({ appId: ROLE_APP_ID, appSecret: "fixture" });
  else await writeAppSecret(root, { appId: APP_ID, appSecret: "fixture" });
  const seed = storage?.state ?? new StateStore({ root });
  await seed.load();
  await seed.update(draft => {
    const binding: Binding = { chatId, agentId: AGENT, ownerOpenId: OWNER, boundAt: "2026-11-29T04:00:00.000Z" };
    draft.bindings.push(binding);
    if (opts.role) {
      draft.f6AppId = ROLE_APP_ID;
      draft.verifiedFeishuIdentity = { appId: ROLE_APP_ID, openId: OWNER, verifiedAt: binding.boundAt };
      if (chatType === "group") draft.roleSessions = [{ chatId, generation: "test-group", active: true }];
    }
    if (opts.legacy) draft.jobs.push({
      id: "b", chatId, agentId: AGENT, ownerOpenId: OWNER, boundAt: binding.boundAt, appId: APP_ID,
      text: "legacy", createdAt: START_ISO, dispatch: "pending", after: null, reply: null, card: null,
      interruptOf: "missing",
    });
  });
  if (!storage) await seed.close();

  const make = (runtimes = { createRuntime, createRoleRuntime }) => storage
    ? runtimes.createRoleRuntime({
      appId: ROLE_APP_ID, enabled: true, name: "Role", description: "", origin: "import",
      managedBy: { appId: APP_ID, openId: OWNER },
      target: { agentId: AGENT, cwd: root, ownerOpenId: OWNER, boundAt: "2026-11-29T04:00:00.000Z" },
    }, storage, {
      home, clock, statusCards: opts.statusCards ?? true, mediaLocale: () => "zh-CN",
      claimApplication: async () => async () => {},
      feishuForApp: async () => feishu,
      connectRole: async () => ({ connected: () => true, close: async () => {}, agent: port }),
    })
    : runtimes.createRuntime({
      root,
      home: dirname(dirname(root)),
      preferences: settings.registerSettings(preferences),
      connect: async () => port,
      feishu,
      clock,
      timeZone: TZ,
      statusCards: opts.statusCards ?? true,
      streaming: opts.streaming ?? false,
      approvals: false,
    });
  let runtime = make();
  t.after(async () => {
    await runtime.stop();
    await storage?.close();
    await rm(home, { recursive: true, force: true });
  });
  await runtime.start();

  const statePath = join(storage?.root ?? root, "state.json");
  const state = async () => JSON.parse(await readFile(statePath, "utf8")) as PluginState;
  const statusJobs = new Map<string, string>();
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
    extra: { chatId?: string; chatType?: "p2p" | "group"; threadId?: string; rootId?: string; mentions?: unknown[] } = {},
  ) {
    await lark.invoke(
      wireEvent({
        sender: { sender_id: { open_id: OWNER }, sender_type: "user" },
        message: {
          message_id: id,
          chat_id: extra.chatId ?? chatId,
          chat_type: extra.chatType ?? chatType,
          message_type: "text",
          create_time: String(Date.parse(clock.now())),
          content: JSON.stringify({ text }),
          mentions:
            extra.mentions ??
            ((extra.chatType ?? chatType) === "group" ? [{ key: "@_bot", id: { open_id: "bot" }, mentioned_type: "bot" }] : []),
          ...(extra.threadId ? { thread_id: extra.threadId } : {}),
          ...(extra.rootId ? { root_id: extra.rootId } : {}),
        },
      }),
    );
  }

  async function startJob(id: string, text = chatType === "group" ? "@_bot write an essay" : "write an essay", extra: Parameters<typeof sendMessage>[2] = {}) {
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
    statusJobs.set(found!.card!.messageId!, id);
    return { job: found!, messageId: found!.card!.messageId! };
  }

  async function clickStop(jobId: string, messageId: string, action = "stop_job", openId = OWNER) {
    return lark.invoke(
      wireCardAction(
        { action, jobId },
        { openId, chatId, messageId, eventId: "evt-" + Math.random().toString(16).slice(2, 10) },
      ),
    ) as Promise<{ toast?: { type: string; content: string } } | undefined>;
  }

  return {
    chatId,
    root,
    statePath,
    clock,
    port,
    get lark() { return lark; },
    state,
    savedJobIfPresent,
    until,
    sendMessage,
    startJob,
    clickStop,
    statusJobs,
    status: (mid: string) => lark.patched.findLast(p => p.messageId === mid)?.card ?? lark.sent.find(s => s.uuid === "st:" + statusJobs.get(mid))?.card,
    stopRuntime: () => runtime.stop(),
    async waitForRoleStopCard(jobId: string, messageId: string) {
      await waitUntil(() => {
        const card = storage?.state.get().jobs.find(job => job.id === jobId)?.card;
        return card?.messageId === messageId && card.shown?.kind === "thinking" && !card.closed;
      }, "activated role card is published");
      // Let the status lane finish its post-write onCardCreated continuation.
      await scheduler.yield();
    },
    async restart(runtimes?: Parameters<typeof make>[0], OldLark?: typeof FakeLarkHttp) {
      await runtime.stop();
      if (storage) {
        await storage.close();
        storage = assembleStorage(root, ROLE_APP_ID);
      }
      if (OldLark) {
        removeWire();
        lark = new OldLark();
        feishu = await lark.install(wireContext);
        lark.chat = () => ({ body: { code: 0, data: { chat_mode: chatType, name: "Chat" } } });
      }
      runtime = make(runtimes);
      await runtime.start();
    },
  };
}


type Fixture = Awaited<ReturnType<typeof setupSingle>>;
const enqueue = async (f: Fixture, id: string, extra: Parameters<Fixture["sendMessage"]>[2] = {}) => {
  await f.sendMessage(id, f.chatId === GROUP_CHAT ? "@_bot task " + id : "task " + id, extra);
  await f.until(async () => Boolean((await f.savedJobIfPresent(id))?.card?.messageId), "queue card created", 100);
  const mid = (await f.state()).jobs.find(j => j.id === id)!.card!.messageId!;
  f.statusJobs.set(mid, id);
  return mid;
};
const keys = (f: Fixture) => f.port.sends.map(s => s.key);
const value = (f: Fixture, id: string) => buttonsOf(f.status(id))[0]?.behaviors[0].value;
async function queuedPair(t: TestContext, role = false) {
  const f = await setupSingle(t, { chatType: "p2p", role });
  const a = (await f.startJob("a")).messageId;
  const b = await enqueue(f, "b");
  const c = await enqueue(f, "c");
  return { f, a, b, c };
}

test("P026-B-01 private messages wait for the running job", async t => {
  const f = await setupSingle(t, { chatType: "p2p" });
  await f.startJob("a");
  const b = await enqueue(f, "b");
  assert.match(cardText(f.status(b)), /前面还有 1 条/);
  assert.deepEqual(value(f, b), { action: "prioritize_job", jobId: "b" });
  assert.deepEqual(keys(f), ["a"]);
  assert.equal((await f.state()).jobs[1].interruptOf, undefined);
  f.port.finish("a");
  await f.until(() => keys(f).length === 2, "B starts after A", 500);
  assert.deepEqual(keys(f), ["a", "b"]);
});

test("P026-B-02 another group thread gets its own queue card", async t => {
  const f = await setupSingle(t);
  await f.startJob("a", "@_bot A", { threadId: "thread-1", rootId: "root-1" });
  const b = await enqueue(f, "b", { threadId: "thread-2", rootId: "root-2" });
  assert.match(cardText(f.status(b)), /前面还有 1 条/);
  assert.deepEqual(keys(f), ["a"]);
  assert.ok(f.lark.requests.some(r => r.path.endsWith("/messages/b/reply") && r.data.reply_in_thread === true));
});

test("P026-B-03 completing A updates C in place", async t => {
  const { f, c } = await queuedPair(t);
  assert.match(cardText(f.status(c)), /前面还有 2 条/);
  f.port.finish("a");
  await f.until(() => f.lark.patched.some(p => p.messageId === c && cardText(p.card).includes("前面还有 1 条")), "C advances", 500);
  assert.deepEqual(keys(f), ["a", "b"]);
  assert.equal(value(f, c).action, "prioritize_job");
});

test("P026-B-04 rejects the sixth queued message without making a job", async t => {
  const f = await setupSingle(t, { chatType: "p2p" });
  await f.startJob("a");
  for (let i = 1; i <= 5; i++) await f.sendMessage("q" + i, "task " + i);
  await f.sendMessage("q6", "task 6");
  assert.deepEqual((await f.state()).jobs.map(j => j.id), ["a", "q1", "q2", "q3", "q4", "q5"]);
  await f.until(() => f.lark.sent.some(s => cardText(s.card).includes("排队已满（5 条），等前面的做完再发，或者先发『停止』")), "limit notice", 100);
  assert.deepEqual(keys(f), ["a"]);
});

test("P026-B-05 raises one queued job and fences a duplicate click", async t => {
  const { f, a, b, c } = await queuedPair(t);
  await Promise.all([f.clickStop("c", c, "prioritize_job"), f.clickStop("c", c, "prioritize_job")]);
  await f.until(() => keys(f).includes("c"), "C starts", 500);
  assert.deepEqual(f.port.cancelCalls, [AGENT]);
  assert.deepEqual(keys(f), ["a", "c"]);
  await f.until(() => cardText(f.status(a)).includes("已停止") &&
    cardText(f.status(b)).includes("前面还有 1 条") && value(f, c)?.action === "stop_job", "A, B and C update", 500);
  assert.equal((await f.state()).jobs.find(j => j.id === "b")?.dispatch, "pending");
});

test("P026-B-06 only the owner can move a queued job", async t => {
  const { f, c } = await queuedPair(t);
  const before = (await f.state()).jobs.map(j => [j.id, j.dispatch, j.stoppedAt]);
  assert.equal((await f.clickStop("c", c, "prioritize_job", "ou_other"))?.toast?.content, "只有主人能操作");
  assert.deepEqual((await f.state()).jobs.map(j => [j.id, j.dispatch, j.stoppedAt]), before);
  assert.deepEqual(f.port.cancelCalls, []);
  assert.deepEqual(keys(f), ["a"]);
});

test("P026-B-07 an old queue button cannot stop a started job", async t => {
  const { f, b } = await queuedPair(t);
  f.port.finish("a");
  await f.until(() => keys(f).includes("b"), "B already started", 500);
  assert.equal((await f.clickStop("b", b, "prioritize_job"))?.toast?.content, "这条已经不在排队了");
  assert.deepEqual(f.port.cancelCalls, []);
  assert.deepEqual(keys(f), ["a", "b"]);
});

test("P026-B-08 text and card stop cancel the whole chat queue", async t => {
  for (const mode of ["text", "card", "role text", "role card"]) await t.test(mode, async st => {
    const { f, a, b, c } = await queuedPair(st, mode.startsWith("role"));
    const originalKeys = keys(f);
    if (mode.endsWith("text")) await f.sendMessage("stop", "停止");
    else await f.clickStop("a", a);
    await f.until(async () => (await f.savedJobIfPresent("a"))?.card?.closed === true, "current card stopped", 500);
    const saved = await f.state();
    assert.ok(saved.jobs.find(j => j.id === "b")?.stoppedAt);
    assert.ok(saved.jobs.find(j => j.id === "c")?.stoppedAt);
    await f.until(() => [b, c].every(mid => cardText(f.status(mid)).includes("已取消")), "queued cards cancelled", 500);
    assert.deepEqual([value(f, b), value(f, c)], [undefined, undefined]);
    const receipt = "已停止，排队的 2 条也已取消。之前已经做完的操作不会撤销。";
    if (mode.endsWith("text")) await f.until(() => f.lark.sent.some(s => s.uuid.startsWith("stop:") && cardText(s.card).includes(receipt)), "text receipt", 500);
    else assert.ok(cardText(f.status(a)).includes("排队的 2 条也已取消"));
    assert.deepEqual(keys(f), originalKeys);
    assert.deepEqual(f.port.cancelCalls, [AGENT]);
    assert.equal((await f.clickStop("b", b, "prioritize_job"))?.toast?.content, "这条已经不在排队了");
  });
});

test("P026-B-09 restart preserves FIFO and patches the same queue cards", async t => {
  const { f, c } = await queuedPair(t);
  await f.restart();
  f.port.finish("a");
  await f.until(() => f.lark.patched.some(p => p.messageId === c && cardText(p.card).includes("前面还有 1 条")), "original C card updates after restart", 500);
  assert.deepEqual(keys(f), ["a", "b"]);
  f.port.finish("b");
  await f.until(() => keys(f).includes("c"), "C starts third", 500);
  assert.deepEqual(keys(f), ["a", "b", "c"]);
});

test("P026-B-10 uncertain card stays live and can be stopped again", async t => {
  const f = await setupSingle(t);
  const a = (await f.startJob("a")).messageId;
  f.port.cancelError = Error("lost response");
  await f.clickStop("a", a);
  await f.until(() => cardText(f.status(a)).includes("没确认停下"), "uncertain status", 500);
  assert.equal(value(f, a)?.action, "stop_job");
  assert.match(cardText(f.status(a)), /最近更新/);
  f.port.progressValue = { turnFound: true, phase: "writing", waiting: false };
  await f.until(() => cardText(f.status(a)).includes("正在写回复") && !cardText(f.status(a)).includes("没确认停下"), "progress replaces warning", 500);
  f.port.cancelError = undefined;
  await f.clickStop("a", a);
  await f.until(() => cardText(f.status(a)).includes("已停止"), "retry confirmed", 500);
  assert.deepEqual(f.port.cancelCalls, [AGENT, AGENT]);
});

test("P026-B-11 button shows the group attribution failure and never cancels", async t => {
  const f = await setupSingle(t);
  const a = (await f.startJob("a")).messageId;
  f.port.unknownOrigin = true;
  await f.clickStop("a", a);
  await f.until(() => cardText(f.status(a)).includes("没确认停下") || cardText(f.status(a)).includes("没有停止："), "button warning displayed", 500);
  assert.match(cardText(f.status(a)), /没有停止：确认不了这个任务来自本群/);
  assert.deepEqual(f.port.cancelCalls, []);
});

test("P026-B-15 persisted legacy interrupt records still finish", async t => {
  const f = await setupSingle(t, { legacy: true });
  await f.until(() => keys(f).includes("b"), "legacy work dispatched", 500);
  f.port.finish("b");
  await f.until(async () => (await f.savedJobIfPresent("b"))?.reply?.state === "sent", "legacy reply delivered", 500);
  const [b] = (await f.state()).jobs;
  assert.equal(b.interruptOf, undefined);
  assert.deepEqual(keys(f), ["b"]);
});


test("P026-B-02 role group queues in the incoming thread and restores its card", async t => {
  const f = await setupSingle(t, { role: true });
  await f.startJob("a", "@_bot A", { threadId: "thread-a" });
  const b = await enqueue(f, "b", { threadId: "thread-b" });
  assert.match(cardText(f.status(b)), /前面还有 1 条/);
  assert.ok(f.lark.requests.some(r => r.path.endsWith("/messages/b/reply") && r.data.reply_in_thread === true));
  const aKey = keys(f)[0];
  await f.restart();
  f.port.finish(aKey);
  await f.until(() => keys(f).length === 2 && value(f, b)?.action === "stop_job", "role queue advances in place", 500);
  assert.match(f.port.sends[1].text, /task b$/);
  await f.waitForRoleStopCard("b", b);
  assert.equal((await f.clickStop("b", b))?.toast?.content, "正在停止…");
  await f.until(() => f.port.cancelCalls.length === 1, "activated card can stop after restart", 500);
});

test("P026-B-05 role priority and Stop overlap with a late result", async t => {
  const f = await setupSingle(t, { role: true, chatType: "p2p" });
  const a = (await f.startJob("a")).messageId;
  const b = await enqueue(f, "b");
  const c = await enqueue(f, "c");
  const cancel = Promise.withResolvers<void>();
  const late = Promise.withResolvers<string>();
  const polling = Promise.withResolvers<void>();
  f.port.cancelGate = cancel.promise;
  f.port.replyGate = { entered: polling.resolve, result: late.promise };
  t.after(() => { cancel.resolve(); late.resolve("late"); });
  await f.until(() => !f.port.replyGate, "old reply poll entered", 500);
  await polling.promise;
  try {
    await f.clickStop("c", c, "prioritize_job");
    await f.clickStop("a", a);
    await f.clickStop("c", c, "prioritize_job");
    await f.until(() => f.port.cancelCalls.length === 1, "one cancel in flight", 500);
  } finally { cancel.resolve(); }
  await f.until(() => cardText(f.status(a)).includes("已停止"), "A becomes stopped", 500);
  late.resolve("late old answer");
  await f.until(() => keys(f).length === 2, "only C starts next", 500);
  assert.match(f.port.sends[1].text, /task c$/);
  assert.deepEqual(f.port.cancelCalls, [AGENT]);
  assert.equal((await f.state()).jobs.find(j => j.id === "a")?.reply, null);
  assert.equal((await f.state()).jobs.find(j => j.id === "b")?.stoppedAt, undefined);
  assert.equal(value(f, b)?.action, "prioritize_job");
  assert.ok(f.lark.sent.every(s => !cardText(s.card).includes("late old answer")));
});

test("P026-B-05 an idle snapshot during an in-flight submission cannot promote another job", async t => {
  const f = await setupSingle(t, { chatType: "p2p" });
  const submit = Promise.withResolvers<void>();
  f.port.sendGate = submit.promise;
  t.after(() => submit.resolve());
  const a = await enqueue(f, "a");
  await f.until(async () => Boolean((await f.savedJobIfPresent("a"))?.sendStartedAt), "A is submitting", 100);
  await enqueue(f, "b");
  const c = await enqueue(f, "c");
  try {
    await f.clickStop("c", c, "prioritize_job");
    await f.until(async () => cardText(f.status(a)).includes("没确认停下") ||
      (await f.savedJobIfPresent("c"))?.card?.shown?.kind === "thinking", "takeover has been evaluated", 500);
    assert.deepEqual((await f.state()).jobs.map(job => job.id), ["a", "b", "c"]);
    assert.match(cardText(f.status(a)), /没确认停下/);
    assert.deepEqual(f.port.cancelCalls, []);
  } finally { submit.resolve(); }
  await f.until(() => keys(f).includes("a"), "A submission settles", 500);
  f.port.finish("a");
  await f.until(() => keys(f).length === 2, "B is still first in queue", 500);
  assert.deepEqual(keys(f), ["a", "b"]);
});

test("P026-B-R1-01 a role group only offers priority when its own chat is at the head", async t => {
  const f = await setupSingle(t, { role: true });
  await f.startJob("dm", "private task", { chatId: DM_CHAT, chatType: "p2p" });
  const privateKey = keys(f)[0];
  await enqueue(f, "g1");
  const g2 = await enqueue(f, "g2");
  for (const mid of [g2, (await f.savedJobIfPresent("g1"))!.card!.messageId!]) {
    assert.deepEqual(buttonsOf(f.status(mid)), []);
    assert.match(cardText(f.status(mid)), /前面还有 [12] 条（含别的聊天的任务）/);
  }
  assert.match(cardText(f.status(g2)), /前面还有 2 条（含别的聊天的任务）/);
  await f.clickStop("g2", g2, "prioritize_job");
  assert.deepEqual(f.port.cancelCalls, []);
  assert.deepEqual(keys(f), [privateKey]);

  f.port.finish(privateKey);
  await f.until(() => f.lark.patched.some(row => row.messageId === g2 &&
    buttonsOf(row.card).some(button => button.behaviors?.[0]?.value?.action === "prioritize_job")),
    "G2 gains priority on its original card once G1 runs", 500);
  assert.deepEqual(value(f, g2), { action: "prioritize_job", jobId: "g2" });
  assert.match(cardText(f.status(g2)), /前面还有 1 条/);
  assert.doesNotMatch(cardText(f.status(g2)), /含别的聊天的任务/);
  assert.match(f.port.sends[1].text, /task g1$/);
  assert.equal(f.port.sends.length, 2);
  assert.deepEqual(f.port.cancelCalls, []);
});

async function gateStopSnapshot(f: Fixture) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const snapshot = f.port.stopSnapshot.bind(f.port);
  f.port.stopSnapshot = async () => {
    entered.resolve();
    await release.promise;
    return snapshot();
  };
  await f.sendMessage("stop", "停止");
  await entered.promise;
  return release.resolve;
}

test("P026-B-R1-02 admission cannot schedule an idle worker during a stop", async t => {
  const f = await setupSingle(t, { chatType: "p2p", statusCards: false });
  const release = await gateStopSnapshot(f);
  try {
    await f.sendMessage("b", "task B");
    assert.equal((await f.state()).jobs[0]?.dispatch, "pending");
    assert.equal(f.clock.hasTimerAt(Date.parse(f.clock.now())), false, "no agent worker timer during stop");
    assert.deepEqual(keys(f), []);
  } finally { release(); }
  await f.until(() => keys(f).length === 1, "B starts after stop releases admission", 100);
  assert.deepEqual(keys(f), ["b"]);
});

test("P026-B-R1-03 a live worker cannot advance to another job during a stop", async t => {
  const f = await setupSingle(t, { chatType: "p2p", statusCards: false });
  await f.sendMessage("a", "task A");
  await f.until(async () => (await f.savedJobIfPresent("a"))?.dispatch === "sent", "A is running", 100);
  const entered = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<string>();
  f.port.replyGate = { entered: entered.resolve, result: reply.promise };
  await f.until(() => !f.port.replyGate, "A's reply read is already in flight", 500);
  await entered.promise;

  const release = await gateStopSnapshot(f);
  try {
    await f.sendMessage("b", "task B");
    await f.sendMessage("c", "task C");
    f.port.busy = false;
    const snapshot = t.mock.method(f.port, "snapshot");
    reply.resolve("A completed");
    await f.until(async () => (await f.savedJobIfPresent("a"))?.reply?.state === "sent", "worker publishes A's reply", 100);
    await delay(150);
    assert.equal(snapshot.mock.callCount(), 0, "worker cannot even check B for dispatch during stop");
    assert.deepEqual(keys(f), ["a"]);
    assert.deepEqual((await f.state()).jobs.slice(1).map(job => job.dispatch), ["pending", "pending"]);
  } finally { release(); reply.resolve("A completed"); }
  await f.until(() => keys(f).includes("b"), "B starts after stop", 100);
  assert.deepEqual(keys(f), ["a", "b"]);
});

const rollbackScript = fileURLToPath(new URL("../../scripts/rollback-p026b-cancel-queued.mjs", import.meta.url));
function runRollback(root: string, ...options: string[]) {
  assert.ok(existsSync(rollbackScript), "rollback command is available");
  const result = spawnSync(process.execPath, [rollbackScript, ...options, root], { encoding: "utf8", timeout: 15_000 });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

async function publishedKit(t: TestContext) {
  const temp = await mkdtemp(join(tmpdir(), "p026b-9913-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const repo = fileURLToPath(new URL("../../../", import.meta.url));
  const git = (args: string[], input?: string): Buffer => {
    const result = spawnSync("git", ["-C", repo, ...args], { input, maxBuffer: 20 * 1024 * 1024, timeout: 30_000 });
    assert.equal(result.status, 0, result.stderr?.toString("utf8") || String(result.error));
    return result.stdout;
  };
  const files = git(["ls-tree", "-rz", "9913bce6", "--",
    "feishu-bots/server", "feishu-bots/shared", "feishu-bots/assets",
    "feishu-bots/package.json", "feishu-bots/tests/fakes",
  ]).toString("utf8").split("\0").filter(Boolean).map(entry => {
    const tab = entry.indexOf("\t");
    const [, type, hash] = entry.slice(0, tab).split(" ");
    assert.equal(type, "blob");
    return { path: entry.slice(tab + 1), hash };
  });
  const blobs = git(["cat-file", "--batch"], files.map(file => file.hash + "\n").join(""));
  let offset = 0;
  for (const file of files) {
    const newline = blobs.indexOf(10, offset);
    const [hash, type, size] = blobs.toString("ascii", offset, newline).split(" ");
    assert.equal(hash, file.hash);
    assert.equal(type, "blob");
    const end = newline + 1 + Number(size);
    assert.equal(blobs[end], 10, "Git batch blob has a trailing newline");
    const path = join(temp, file.path);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, blobs.subarray(newline + 1, end));
    offset = end + 1;
  }
  const plugin = join(temp, "feishu-bots");
  await symlink(fileURLToPath(new URL("../../node_modules", import.meta.url)), join(plugin, "node_modules"), "junction");
  const runtimes: Pick<typeof import("../../server/runtime.ts"), "createRuntime" | "createRoleRuntime"> =
    await import(pathToFileURL(join(plugin, "server", "runtime.ts")).href);
  const { FakeLarkHttp: OldLark }: { FakeLarkHttp: typeof FakeLarkHttp } =
    await import(pathToFileURL(join(plugin, "tests", "fakes", "fake-lark-http.ts")).href);
  return { runtimes, OldLark };
}

test("P026-B-R1-04 sanitized queues are cancelled by the published 9913 runtime", async t => {
  for (const role of [false, true]) await t.test(role ? "role app state" : "root state", async st => {
    const f = await setupSingle(st, { chatType: "p2p", role });
    await f.startJob("a");
    const b = await enqueue(f, "b");
    const c = await enqueue(f, "c");
    const aKey = keys(f)[0];
    await f.stopRuntime();
    if (role) await writeFile(join(f.root, "state.json"), JSON.stringify(emptyState()));

    const original = await readFile(f.statePath, "utf8");
    const before = JSON.parse(original) as PluginState;
    assert.equal(before.jobs[0].dispatch, "sent");
    assert.deepEqual(before.jobs.slice(1).map(job => job.dispatch), ["pending", "pending"]);
    runRollback(f.root);
    const changed = await f.state();
    assert.deepEqual(changed.jobs[0], before.jobs[0]);
    assert.deepEqual(changed.jobs.slice(1).map(job => job.dispatch), ["failed", "failed"]);
    for (const job of changed.jobs.slice(1)) {
      assert.ok(job.stoppedAt);
      const previous = before.jobs.find(row => row.id === job.id)!;
      assert.deepEqual(job, { ...previous, dispatch: "failed", stoppedAt: job.stoppedAt });
    }
    const backups = (await readdir(dirname(f.statePath))).filter(name => name.startsWith("state.json.p026b-backup-"));
    assert.equal(backups.length, 1);
    assert.equal(await readFile(join(dirname(f.statePath), backups[0]), "utf8"), original);
    runRollback(f.root);
    assert.equal((await readdir(dirname(f.statePath))).filter(name => name.startsWith("state.json.p026b-backup-")).length, 1);

    const old = await publishedKit(st);
    await f.restart(old.runtimes, old.OldLark);
    await f.until(async () => {
      const state = await readJsonIfPresent<PluginState>(f.statePath);
      return state?.jobs.slice(1).every(job => job.card?.shown?.kind === "cancelled" && job.card.closed) === true;
    }, "9913 patches both cancelled cards in place", 500);
    for (const mid of [b, c]) {
      assert.match(cardText(f.status(mid)), /\*\*\u5df2\u505c\u6b62\*\*/);
      assert.deepEqual(buttonsOf(f.status(mid)), []);
    }
    assert.deepEqual(keys(f), [aKey]);
    assert.deepEqual(f.port.cancelCalls, []);
    assert.equal((await f.state()).jobs[0].supersededBy, undefined);
    f.port.finish(aKey);
    await f.until(async () => (await f.savedJobIfPresent("a"))?.reply?.state === "sent", "9913 delivers the active job's reply", 500);
    assert.deepEqual(keys(f), [aKey]);
  });
});

test("P026-B-R1-05 rollback dry run lists pending cancellations without touching files", async t => {
  for (const role of [false, true]) await t.test(role ? "role app state" : "root state", async st => {
    const f = await setupSingle(st, { chatType: "p2p", role });
    await f.startJob("a");
    await enqueue(f, "b");
    await f.stopRuntime();
    if (role) await writeFile(join(f.root, "state.json"), JSON.stringify(emptyState()));
    const before = await readFile(f.statePath);
    const directory = dirname(f.statePath);
    const entries = await readdir(directory);
    assert.match(runRollback(f.root, "--dry-run"), /would cancel 1 queued job/);
    assert.deepEqual(await readFile(f.statePath), before);
    assert.deepEqual(await readdir(directory), entries);
  });
});

test("P026-B-R1-06 rollback validates all app states before changing any and preserves dispatched jobs", async t => {
  const f = await setupSingle(t, { chatType: "p2p" });
  await f.startJob("a");
  await enqueue(f, "b");
  await f.stopRuntime();
  const seed = await f.state();
  const receiving = { ...seed.jobs[1], id: "sending", dispatch: "sending", after: { epoch: "e", seq: 2 }, sendStartedAt: START_ISO };
  const legacy = { ...seed.jobs[1], id: "legacy", interruptOf: "a" };
  const original = JSON.stringify({ ...seed, jobs: [...seed.jobs, receiving, legacy] });
  const appPath = join(f.root, "apps", ROLE_APP_ID, "state.json");
  await mkdir(dirname(appPath), { recursive: true });
  await writeFile(f.statePath, original);
  await writeFile(appPath, "{invalid json");
  const failed = spawnSync(process.execPath, [rollbackScript, f.root], { encoding: "utf8", timeout: 15_000 });
  assert.equal(failed.status, 2);
  assert.match(failed.stderr, /not valid JSON/);
  assert.equal(await readFile(f.statePath, "utf8"), original);
  assert.equal(await readFile(appPath, "utf8"), "{invalid json");

  await writeFile(appPath, original);
  assert.equal(runRollback(f.root).match(/cancelled 1 queued job/g)?.length, 2);
  for (const path of [f.statePath, appPath]) {
    const jobs = JSON.parse(await readFile(path, "utf8")).jobs;
    assert.deepEqual([jobs[0], jobs[2], jobs[3]], [seed.jobs[0], receiving, legacy]);
    assert.equal(jobs[1].dispatch, "failed");
    assert.ok(jobs[1].stoppedAt);
  }
});

test("P026-B-R1-07 rollback rejects a missing root state file in apply and dry-run modes", async t => {
  const root = await mkdtemp(join(tmpdir(), "p026b-wrong-root-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const appState = join(root, "apps", ROLE_APP_ID, "state.json");
  await mkdir(dirname(appState), { recursive: true });
  const original = JSON.stringify({ version: 1, jobs: [{ id: "queued", dispatch: "pending", after: null, reply: null }] });
  await writeFile(appState, original);

  for (const dir of [join(root, "missing"), root]) {
    for (const flags of [[], ["--dry-run"]]) {
      const result = spawnSync(process.execPath, [rollbackScript, ...flags, dir], { encoding: "utf8", timeout: 15_000 });
      assert.equal(result.status, 2, result.stdout + result.stderr);
      assert.equal(result.stderr.trim(), "找不到插件数据目录：" + dir);
    }
  }
  assert.equal(await readFile(appState, "utf8"), original);
  assert.deepEqual(await readdir(dirname(appState)), ["state.json"]);
});
