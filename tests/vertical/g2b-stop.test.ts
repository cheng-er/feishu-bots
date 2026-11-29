import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentPort } from "../../server/paseo/agents.ts";
import { createRuntime } from "../../server/runtime.ts";
import { statusCardUuid } from "../../server/core/status-card.ts";
import { writeAppSecret } from "../../server/store/secret-store.ts";
import { StateStore } from "../../server/store/state-store.ts";
import type { AgentProgress, RespondResult, TurnRead } from "../../server/core/types.ts";
import type { StopSnapshot, StopTurnOrigin } from "../../server/commands/stop.ts";
import { preferences } from "../../shared/settings.ts";
import type { Binding, Job, PluginState } from "../../shared/state.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLarkHttp } from "../fakes/fake-lark-http.ts";
import { wireEvent } from "../fakes/fake-lark.ts";
import { FakeSettings } from "../fakes/fake-settings.ts";

const appId = "cli_00000000000000b2";
const ownerOpenId = "ou_g2b_owner";
const chatId = "oc_g2b_group";
const agentId = "agent-g2b";
const boundAt = "2026-01-01T00:00:00.000Z";
const groupResponse = { body: { code: 0, data: { chat_mode: "group", name: "G2b group" } } };

const binding: Binding = { chatId, ownerOpenId, agentId, boundAt };

function activeJob(patch: Partial<Job> = {}): Job {
  return {
    id: "m_active",
    chatId,
    agentId,
    text: "please work",
    createdAt: "2026-01-01T00:00:01.000Z",
    dispatch: "sent",
    after: { epoch: "e", seq: 1 },
    reply: null,
    card: null,
    ...patch,
  };
}

const pendingReply = {
  text: "queued partial answer",
  state: "pending" as const,
  attempts: 2,
  cardsSent: 0,
  nextAt: "2026-01-01T00:01:00.000Z",
  code: null,
  messageId: null,
  outcome: "reply" as const,
};

const busy = (turnId: string | null = "turn-1"): StopSnapshot => ({ archived: false, busy: true, activeTurnId: turnId });
const idle: StopSnapshot = { archived: false, busy: false, activeTurnId: null };

class StopPort implements AgentPort {
  online = true;
  connected = () => this.online;
  snapshots = new Map<string, (StopSnapshot | null)[]>();
  turns = new Map<string, string | null>();
  turnOrigin?: (agentId: string, after: { epoch: string; seq: number }, requestId: string) => Promise<StopTurnOrigin>;
  cancels: string[] = [];
  sends: { id: string; text: string; key: string }[] = [];
  cancelError?: Error;
  finalReplyResult: { kind: "pending" } | { kind: "reply"; text: string } = { kind: "pending" };
  replyCalls = 0;

  async receiptsSupported() {
    return true;
  }
  async snapshot() {
    return { archived: false, busy: false };
  }
  async tail() {
    return { epoch: "e", seq: 0 };
  }
  async send(id: string, text: string, key: string) {
    this.sends.push({ id, text, key });
    return "accepted" as const;
  }
  async progress(): Promise<AgentProgress> {
    return { turnFound: false, phase: "thinking", waiting: false };
  }
  async readTurn(): Promise<TurnRead> {
    return { kind: "reset" };
  }
  async permissions() {
    return [];
  }
  async respondPermission(): Promise<RespondResult> {
    return { kind: "uncertain" };
  }
  async finalReply() {
    this.replyCalls += 1;
    return this.finalReplyResult;
  }
  async stopSnapshot(id: string) {
    const queue = this.snapshots.get(id);
    return queue?.length ? queue.shift()! : idle;
  }
  async turnOf(_agentId: string, _after: { epoch: string; seq: number }, requestId: string) {
    return this.turns.get(requestId) ?? null;
  }
  async cancelAgent(id: string) {
    this.cancels.push(id);
    if (this.cancelError) throw this.cancelError;
  }
  async close() {}
}

type SetupOptions = {
  jobs?: Job[];
  bindings?: Binding[];
  snapshots?: Record<string, (StopSnapshot | null)[]>;
  turns?: Record<string, string | null>;
  origins?: Record<string, StopTurnOrigin>;
  cancelError?: Error;
  statusCards?: boolean;
  locale?: "en" | "zh-CN";
};

async function setup(t: TestContext, options: SetupOptions = {}) {
  const home = await mkdtemp(join(tmpdir(), "feishu-g2b-stop-"));
  const root = join(home, "plugin-data", "feishu-bots");
  const clock = new FakeClock();
  const port = new StopPort();
  port.cancelError = options.cancelError;
  for (const [id, queue] of Object.entries(options.snapshots ?? {})) port.snapshots.set(id, [...queue]);
  for (const [key, value] of Object.entries(options.turns ?? {})) port.turns.set(key, value);
  if (options.origins) {
    port.turnOrigin = async (_agentId, _after, requestId) => options.origins![requestId] ?? { kind: "other" };
  }
  const lark = new FakeLarkHttp();
  const feishu = await lark.install(t);
  lark.chat = () => groupResponse;
  const settings = new FakeSettings(options.locale);

  await writeAppSecret(root, { appId, appSecret: "fixture" });
  const seed = new StateStore({ root });
  await seed.load();
  await seed.update(state => {
    state.bindings = options.bindings ?? [binding];
    state.jobs = options.jobs ?? [];
  });
  await seed.close();

  const start = async () => {
    const runtime = createRuntime({
      root,
      home: dirname(dirname(root)),
      preferences: settings.registerSettings(preferences),
      connect: async () => port,
      feishu,
      clock,
      ...(options.statusCards === false ? { statusCards: false } : {}),
    });
    await runtime.start();
    return runtime;
  };
  let runtime = await start();
  t.after(async () => {
    await runtime.stop();
    await rm(home, { recursive: true, force: true });
  });

  async function message(id: string, text: string) {
    await lark.invoke(wireEvent({
      sender: { sender_id: { open_id: ownerOpenId }, sender_type: "user" },
      message: {
        message_id: id,
        chat_id: chatId,
        chat_type: "group",
        message_type: "text",
        create_time: String(Date.parse(clock.now())),
        content: JSON.stringify({ text }),
      },
    }));
  }

  const state = async () => JSON.parse(await readFile(join(root, "state.json"), "utf8")) as PluginState;
  const stopNotices = () => lark.sent.filter(row => row.uuid.startsWith("stop:"));
  const replyPosts = (id: string) => lark.sent.filter(row => row.uuid === id + ":0");
  const noticeText = (row: { card: object }) => {
    const card = row.card as { body: { elements: { content: string }[] } };
    return card.body.elements[0].content;
  };

  async function until(condition: () => boolean | Promise<boolean>, label: string, step = 0) {
    const end = performance.now() + 5000;
    while (performance.now() < end) {
      clock.advance(step);
      if (await condition()) return;
      await delay(15);
    }
    assert.fail(label);
  }

  return {
    lark, port, clock,
    message,
    state,
    stopNotices,
    replyPosts,
    noticeText,
    waitFor: (condition: () => boolean | Promise<boolean>, label: string) => until(condition, label),
    advanceFor: (condition: () => boolean | Promise<boolean>, label: string, stepMs = 2000) => until(condition, label, stepMs),
    restart: async () => {
      await runtime.stop();
      runtime = await start();
    },
    get runtime() { return runtime; },
  };
}

test("G2b-01 a confirmed stop posts no final reply and closes the card as stopped", async t => {
  const f = await setup(t, {
    jobs: [activeJob()],
    snapshots: { [agentId]: [busy("turn-1"), busy("turn-1"), idle] },
    turns: { m_active: "turn-1" },
  });
  await f.waitFor(async () => Boolean((await f.state()).jobs[0]?.card?.messageId), "status card");

  await f.message("m_stop", "停止");
  await f.waitFor(() => f.stopNotices().length === 1, "stop notice");
  assert.equal(f.noticeText(f.stopNotices()[0]), "Stopped. Completed steps won’t be undone.");

  f.port.finalReplyResult = { kind: "reply", text: "partial body from the stopped turn" };
  f.clock.advance(5000);
  await f.advanceFor(async () => (await f.state()).jobs[0]?.card?.closed === true, "stopped card");

  const saved = (await f.state()).jobs[0];
  assert.ok(saved.stoppedAt, "the job must be marked as stopped");
  assert.equal(saved.card?.shown?.kind, "cancelled");
  assert.equal(f.replyPosts("m_active").length, 0, "no final reply POST after the stop");
  assert.equal(f.runtime.status().pendingJobs, 0, "the stopped job must leave the pending queue");
});

test("G2b-02 a reply already waiting for a rate-limit retry is never posted after the stop", async t => {
  const queued = activeJob({
    id: "m_queued",
    createdAt: "2026-01-01T00:00:02.000Z",
    reply: pendingReply,
  });
  const f = await setup(t, {
    jobs: [queued],
    turns: { m_queued: "turn-1" },
  });
  await f.waitFor(async () => Boolean((await f.state()).jobs[0]?.card?.messageId), "status card");

  await f.message("m_stop_queued", "停止");
  await f.waitFor(() => f.stopNotices().length === 1, "stop notice");
  assert.equal(f.noticeText(f.stopNotices()[0]), "Stopped. Completed steps won’t be undone.");
  assert.ok((await f.state()).jobs[0].stoppedAt, "the queued reply job must be marked");

  f.clock.advance(120_000);
  await f.advanceFor(async () => (await f.state()).jobs[0]?.card?.shown?.kind === "cancelled", "stopped card");
  assert.equal(f.replyPosts("m_queued").length, 0, "the queued reply must not be posted");
});

test("G2b-03 a reply already sent before the stop is left alone", async t => {
  const sentReply = {
    text: "already delivered",
    state: "sent" as const,
    attempts: 1,
    cardsSent: 1,
    nextAt: "2026-01-01T00:00:02.000Z",
    code: null,
    messageId: "om_delivered",
    outcome: "reply" as const,
  };
  const card = {
    messageId: "om_card",
    shown: { kind: "done" as const, endedAt: "2026-01-01T00:00:03.000Z" },
    attempts: 0,
    nextAt: "2026-01-01T00:00:03.000Z",
    closed: true,
    cardId: null,
  };
  const f = await setup(t, {
    jobs: [activeJob({ id: "m_done", reply: sentReply, card })],
  });

  await f.message("m_stop_done", "停止");
  await f.waitFor(() => f.stopNotices().length === 1, "stop notice");
  assert.equal(f.noticeText(f.stopNotices()[0]), "Nothing is running right now.");

  f.clock.advance(60_000);
  await delay(30);
  const saved = (await f.state()).jobs[0];
  assert.equal(saved.stoppedAt, undefined);
  assert.deepEqual(saved.reply, sentReply);
  assert.deepEqual(saved.card, card);
  assert.equal(f.replyPosts("m_done").length, 0);
});

test("G2b-04 stopUncertain keeps the normal reply path", async t => {
  const f = await setup(t, {
    jobs: [activeJob()],
    snapshots: { [agentId]: [busy("turn-1"), busy("turn-1")] },
    turns: { m_active: "turn-1" },
    cancelError: new Error("connection lost"),
  });
  await f.waitFor(async () => Boolean((await f.state()).jobs[0]?.card?.messageId), "status card");

  await f.message("m_stop_uncertain", "停止");
  await f.waitFor(() => f.stopNotices().length === 1, "stop notice");
  assert.equal(f.noticeText(f.stopNotices()[0]), "Couldn’t confirm whether it stopped. Check Paseo on your computer.");

  f.port.finalReplyResult = { kind: "reply", text: "normal answer" };
  f.clock.advance(5000);
  await f.advanceFor(() => f.replyPosts("m_active").length === 1, "normal reply");
  const saved = (await f.state()).jobs[0];
  assert.equal(saved.stoppedAt, undefined);
  await f.advanceFor(async () => (await f.state()).jobs[0]?.card?.shown?.kind === "done", "done card");
});

test("X1 uncertainty before cancel keeps the normal reply path", async t => {
  const f = await setup(t, {
    jobs: [activeJob()],
    turns: { m_active: "turn-1" },
  });
  let queried = false;
  f.port.stopSnapshot = async () => {
    if (queried) throw new Error("connection lost before cancel");
    queried = true;
    return busy("turn-1");
  };
  await f.waitFor(async () => Boolean((await f.state()).jobs[0]?.card?.messageId), "status card");

  await f.message("m_stop_uncertain", "停止");
  await f.waitFor(() => f.stopNotices().length === 1, "stop notice");
  assert.equal(f.noticeText(f.stopNotices()[0]), "Couldn’t confirm whether it stopped. Check Paseo on your computer.");
  assert.deepEqual(f.port.cancels, []);

  f.port.finalReplyResult = { kind: "reply", text: "normal answer" };
  f.clock.advance(5000);
  await f.advanceFor(() => f.replyPosts("m_active").length === 1, "normal reply");
  const saved = (await f.state()).jobs[0];
  assert.equal(saved.stoppedAt, undefined);
  await f.advanceFor(async () => (await f.state()).jobs[0]?.card?.shown?.kind === "done", "done card");
});

test("G2b-04 stopUnverified keeps the normal reply path", async t => {
  const f = await setup(t, {
    jobs: [activeJob()],
    snapshots: { [agentId]: [busy("turn-1")] },
    origins: { m_active: { kind: "unknown" } },
  });
  await f.waitFor(async () => Boolean((await f.state()).jobs[0]?.card?.messageId), "status card");

  await f.message("m_stop_unverified", "停止");
  await f.waitFor(() => f.stopNotices().length === 1, "stop notice");
  assert.equal(f.noticeText(f.stopNotices()[0]),
    "Couldn’t confirm the running task came from this chat, so it wasn’t stopped.");

  f.port.finalReplyResult = { kind: "reply", text: "normal answer" };
  f.clock.advance(5000);
  await f.advanceFor(() => f.replyPosts("m_active").length === 1, "normal reply");
  assert.equal((await f.state()).jobs[0].stoppedAt, undefined);
});

test("G2b-05 a restart does not resend a stopped job or revert its card", async t => {
  const f = await setup(t, {
    jobs: [activeJob()],
    snapshots: { [agentId]: [busy("turn-1"), busy("turn-1"), idle] },
    turns: { m_active: "turn-1" },
  });
  await f.waitFor(async () => Boolean((await f.state()).jobs[0]?.card?.messageId), "status card");
  await f.message("m_stop_restart", "停止");
  await f.waitFor(() => f.stopNotices().length === 1, "stop notice");
  f.clock.advance(5000);
  await f.advanceFor(async () => (await f.state()).jobs[0]?.card?.shown?.kind === "cancelled", "stopped card");

  await f.restart();
  f.port.finalReplyResult = { kind: "reply", text: "should never be sent" };
  f.clock.advance(120_000);
  await delay(60);

  const saved = (await f.state()).jobs[0];
  assert.ok(saved.stoppedAt);
  assert.equal(saved.card?.shown?.kind, "cancelled");
  assert.equal(f.replyPosts("m_active").length, 0);
  assert.equal(f.runtime.status().pendingJobs, 0);
});

test("G2b-06 an old archive without the new field behaves as before", async t => {
  const f = await setup(t, {
    jobs: [activeJob({ id: "m_old" })],
    statusCards: false,
  });
  f.port.finalReplyResult = { kind: "reply", text: "old archive answer" };
  await f.waitFor(() => f.replyPosts("m_old").length === 1, "old archive reply");
  const saved = (await f.state()).jobs[0];
  assert.equal(saved.stoppedAt, undefined);
});
