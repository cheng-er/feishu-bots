import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { loadLark } from "../../server/channel/feishu/runtime-loader.ts";
import type { AgentPort } from "../../server/paseo/agents.ts";
import { createRuntime } from "../../server/runtime.ts";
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

const appId = "cli_00000000000000c3";
const ownerOpenId = "ou_rework_owner";
const chatId = "oc_rework_group";
const agentId = "agent-rework";
const boundAt = "2026-01-01T00:00:00.000Z";
const groupResponse = { body: { code: 0, data: { chat_mode: "group", name: "Rework group" } } };
const binding: Binding = { chatId, ownerOpenId, agentId, boundAt };

const pendingReply = {
  text: "queued answer", state: "pending" as const, attempts: 2, cardsSent: 0,
  nextAt: "2026-01-01T00:01:00.000Z", code: null, messageId: null, outcome: "reply" as const,
};

function job(patch: Partial<Job> = {}): Job {
  return {
    id: "m_active", chatId, agentId, text: "please work", createdAt: "2026-01-01T00:00:01.000Z",
    dispatch: "sent", after: { epoch: "e", seq: 1 }, reply: null, card: null, ...patch,
  };
}

const busy = (turnId = "turn-1"): StopSnapshot => ({ archived: false, busy: true, activeTurnId: turnId });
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

  async receiptsSupported() { return true; }
  async snapshot() { return { archived: false, busy: false }; }
  async tail() { return { epoch: "e", seq: 0 }; }
  async send(id: string, text: string, key: string) { this.sends.push({ id, text, key }); return "accepted" as const; }
  async progress(): Promise<AgentProgress> { return { turnFound: false, phase: "thinking", waiting: false }; }
  async readTurn(): Promise<TurnRead> { return { kind: "reset" }; }
  async permissions() { return []; }
  async respondPermission(): Promise<RespondResult> { return { kind: "uncertain" }; }
  async finalReply() { return this.finalReplyResult; }
  async stopSnapshot(id: string) {
    const queue = this.snapshots.get(id);
    return queue?.length ? queue.shift()! : idle;
  }
  async turnOf(_agentId: string, _after: { epoch: string; seq: number }, requestId: string) {
    return this.turns.get(requestId) ?? null;
  }
  async cancelAgent(id: string) { this.cancels.push(id); if (this.cancelError) throw this.cancelError; }
  async close() {}
}

function deferred<T>() {
  const { promise, resolve } = Promise.withResolvers<T>();
  return { promise, resolve };
}

async function setup(t: TestContext, options: {
  jobs?: Job[];
  snapshots?: Record<string, (StopSnapshot | null)[]>;
  turns?: Record<string, string | null>;
} = {}) {
  const home = await mkdtemp(join(tmpdir(), "feishu-g2bc-rework-"));
  const root = join(home, "plugin-data", "feishu-bots");
  const clock = new FakeClock();
  const port = new StopPort();
  for (const [id, queue] of Object.entries(options.snapshots ?? {})) port.snapshots.set(id, [...queue]);
  for (const [key, value] of Object.entries(options.turns ?? {})) port.turns.set(key, value);
  const lark = new FakeLarkHttp();
  const feishu = await lark.install(t);
  lark.chat = () => groupResponse;
  const settings = new FakeSettings("en");

  await writeAppSecret(root, { appId, appSecret: "fixture" });
  const seed = new StateStore({ root });
  await seed.load();
  await seed.update(state => {
    state.bindings = [binding];
    state.jobs = options.jobs ?? [];
  });
  await seed.close();

  const start = async () => {
    const runtime = createRuntime({
      root, home: dirname(dirname(root)), preferences: settings.registerSettings(preferences),
      connect: async () => port, feishu, clock, statusCards: false,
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
        message_id: id, chat_id: chatId, chat_type: "group", message_type: "text",
        create_time: String(Date.parse(clock.now())), content: JSON.stringify({ text }),
      },
    }));
  }
  const state = async () => JSON.parse(await readFile(join(root, "state.json"), "utf8")) as PluginState;
  const stopNotices = () => lark.sent.filter(row => row.uuid.startsWith("stop:"));
  const noticeText = (row: { card: object }) => {
    const card = row.card as { body: { elements: { content: string }[] } };
    return card.body.elements[0].content;
  };
  async function until(condition: () => boolean | Promise<boolean>, label: string, step = 0) {
    const end = performance.now() + 5000;
    while (!(await condition())) {
      if (performance.now() >= end) assert.fail(label);
      clock.advance(step);
      await delay(10);
    }
  }
  return {
    lark, port, clock, message, state, stopNotices, noticeText, until,
    waitFor: (condition: () => boolean | Promise<boolean>, label: string) => until(condition, label),
    advanceFor: (condition: () => boolean | Promise<boolean>, label: string, stepMs = 1000) => until(condition, label, stepMs),
    get runtime() { return runtime; },
    async restart() { await runtime.stop(); runtime = await start(); },
    async patchState(mutator: (state: PluginState) => void) {
      await runtime.stop();
      const editor = new StateStore({ root });
      await editor.load();
      await editor.update(mutator);
      await editor.close();
      runtime = await start();
    },
  };
}

test("V2 restart before marker retry never posts the stopped reply", async t => {
  const original = StateStore.prototype.update;
  let fail = true;
  StateStore.prototype.update = function (mutator) {
    if (fail && /target\.stoppedAt\s*=/.test(mutator.toString())) return Promise.reject(new Error("disk full"));
    return original.call(this, mutator);
  };
  t.after(() => { StateStore.prototype.update = original; });
  const f = await setup(t, {
    jobs: [job({ reply: pendingReply })],
    snapshots: { [agentId]: [busy(), busy(), idle] },
    turns: { m_active: "turn-1" },
  });
  await f.message("m_stop_restart", "停止");
  await f.waitFor(() => f.stopNotices().length === 1, "stop receipt");
  await f.restart();
  f.clock.advance(70_000);
  await delay(200);
  assert.equal(f.lark.sent.filter(row => row.uuid === "m_active:0").length, 0);
  assert.equal((await f.state()).jobs[0].stoppedAt, undefined);
  fail = false;
  await f.advanceFor(async () => Boolean((await f.state()).jobs[0].stoppedAt), "recovered stop marker", 2000);
});

test("V2 a changed binding cannot discard a pending stop across two restarts", async t => {
  const original = StateStore.prototype.update;
  let fail = true;
  StateStore.prototype.update = function (mutator) {
    if (fail && /target\.stoppedAt\s*=/.test(mutator.toString())) return Promise.reject(new Error("disk full"));
    return original.call(this, mutator);
  };
  t.after(() => { StateStore.prototype.update = original; });
  const f = await setup(t, {
    jobs: [job({ reply: pendingReply })],
    snapshots: { [agentId]: [busy(), busy(), idle] },
    turns: { m_active: "turn-1" },
  });
  await f.message("m_stop_rebind", "停止");
  await f.waitFor(() => f.stopNotices().length === 1, "stop receipt");
  fail = false;
  await f.patchState(state => { state.bindings[0].ownerOpenId = "ou_new_owner"; });
  await f.restart();
  f.clock.advance(70_000);
  await delay(200);
  assert.equal(f.lark.sent.filter(row => row.uuid === "m_active:0").length, 0);
});

test("V3 concurrent job settlement preserves the collapse failure budget", async t => {
  const f = await setup(t);
  const original = StateStore.prototype.update;
  let runtimeStore: StateStore | undefined;
  StateStore.prototype.update = function (mutator) {
    runtimeStore = this;
    return original.call(this, mutator);
  };
  const entered = deferred<void>();
  const release = deferred<void>();
  t.after(() => { release.resolve(); StateStore.prototype.update = original; });
  let sending = false;
  f.port.send = async () => { sending = true; entered.resolve(); await release.promise; return "accepted"; };
  await f.message("m_budget", "work");
  await f.advanceFor(() => sending, "host send entered", 1000);
  await entered.promise;
  assert.ok(runtimeStore);
  await runtimeStore.update(draft => { draft.jobs.find(row => row.id === "m_budget")!.previewCollapseFailures = 2; });
  release.resolve();
  await f.waitFor(async () => (await f.state()).jobs.find(row => row.id === "m_budget")?.dispatch === "sent", "job settled");
  assert.equal((await f.state()).jobs.find(row => row.id === "m_budget")?.previewCollapseFailures, 2);
});

test("R1 the final reply is blocked by the wire guard when the stop latch closed", async t => {
  const f = await setup(t, {
    jobs: [job()],
    snapshots: { [agentId]: [busy(), busy(), idle] },
    turns: { m_active: "turn-1" },
  });
  const sdk = await loadLark();
  const entered = deferred<void>();
  const release = deferred<void>();
  const interceptor = sdk.defaultHttpInstance.interceptors.request.use(async config => {
    if (config.url?.includes("/im/v1/messages") &&
        (config.data as { uuid?: string } | undefined)?.uuid === "m_active:0") {
      entered.resolve();
      await release.promise;
    }
    return config;
  });
  t.after(() => sdk.defaultHttpInstance.interceptors.request.eject(interceptor));

  f.port.finalReplyResult = { kind: "reply", text: "partial body" };
  f.clock.advance(2000);
  await Promise.race([entered.promise, delay(1000)]);
  await f.message("m_stop_wire", "停止");
  await f.waitFor(() => f.stopNotices().length === 1, "stop notice");
  assert.equal(f.noticeText(f.stopNotices()[0]), "Turn stopped");
  release.resolve();
  await delay(60);
  assert.equal(f.lark.sent.filter(row => row.uuid === "m_active:0").length, 0,
    "a reply whose guard was closed at the wire must never reach the adapter");
});

test("R2 a failed stop-marker write keeps the in-memory latch, retries persistence, and tells the user", async t => {
  const originalUpdate = StateStore.prototype.update;
  let failed = false;
  StateStore.prototype.update = function (mutator) {
    if (!failed && /target\.stoppedAt\s*=/.test(mutator.toString())) {
      failed = true;
      return Promise.reject(new Error("disk full"));
    }
    return originalUpdate.call(this, mutator);
  };
  t.after(() => { StateStore.prototype.update = originalUpdate; });

  const f = await setup(t, {
    jobs: [job()],
    snapshots: { [agentId]: [busy(), busy(), idle] },
    turns: { m_active: "turn-1" },
  });
  await f.message("m_stop_disk", "停止");
  await f.waitFor(() => f.stopNotices().length === 1, "stop receipt");
  assert.equal(f.noticeText(f.stopNotices()[0]), "Turn stopped, but the record was not saved.");
  assert.equal((await f.state()).jobs[0].stoppedAt, undefined);

  f.port.finalReplyResult = { kind: "reply", text: "must not post" };
  f.clock.advance(10_000);
  await delay(50);
  assert.equal(f.lark.sent.filter(row => row.uuid === "m_active:0").length, 0,
    "the latch survives the failed persistence");
  await f.advanceFor(async () => Boolean((await f.state()).jobs[0].stoppedAt), "persistence retry", 2000);
});

test("R3 a delivery settled before the stop transaction wins and the receipt says already replied", async t => {
  const f = await setup(t, {
    jobs: [job()],
    snapshots: { [agentId]: [busy(), busy(), idle] },
    turns: { m_active: "turn-1" },
  });
  const replyEntered = deferred<void>();
  const replyRelease = deferred<void>();
  f.lark.send = async req => {
    if (req.data.uuid === "m_active:0") {
      replyEntered.resolve();
      await replyRelease.promise;
      return { body: { code: 0, data: { message_id: "out_reply" } } };
    }
    return { body: { code: 0, data: { message_id: "out_" + req.data.uuid } } };
  };
  const stopQueryEntered = deferred<void>();
  const stopQueryRelease = deferred<void>();
  f.port.turnOf = async () => {
    stopQueryEntered.resolve();
    await stopQueryRelease.promise;
    return "turn-1";
  };

  f.port.finalReplyResult = { kind: "reply", text: "delivered first" };
  f.clock.advance(2000);
  await Promise.race([replyEntered.promise, delay(1000)]);
  await f.message("m_stop_race", "停止");
  await stopQueryEntered.promise;
  replyRelease.resolve();
  await f.waitFor(async () => (await f.state()).jobs[0].reply?.state === "sent", "reply settled first");
  stopQueryRelease.resolve();
  await f.waitFor(() => f.stopNotices().length === 1, "stop receipt");
  assert.equal(f.noticeText(f.stopNotices()[0]), "This turn has already been replied.");
  const saved = (await f.state()).jobs[0];
  assert.equal(saved.stoppedAt, undefined);
  assert.equal(saved.reply?.state, "sent");
});

test("R7 stopped jobs are evictable when the job table is full", async t => {
  const jobs = Array.from({ length: 200 }, (_, i) => job({
    id: "old-" + i, createdAt: new Date(Date.parse(boundAt) + i).toISOString(), stoppedAt: boundAt,
  }));
  const f = await setup(t, { jobs });
  await f.message("m_new", "new work").catch(() => {});
  await f.waitFor(async () => (await f.state()).jobs.some(row => row.id === "m_new"), "new job stored after eviction");
  assert.equal((await f.state()).jobs.length, 200);
});

test("R8 a confirmed stop wakes the agent and lets a new job run before the old retry deadline", async t => {
  const old = job({ id: "m_old", reply: pendingReply, createdAt: "2026-01-01T00:00:01.000Z" });
  const f = await setup(t, {
    jobs: [old],
    turns: { m_old: "turn-1" },
  });
  await f.message("m_stop_wake", "停止");
  await f.waitFor(() => f.stopNotices().length === 1, "stop notice");
  f.clock.advance(1000);
  await f.message("m_new", "new work");
  f.clock.advance(5000);
  await delay(60);
  assert.ok(f.port.sends.some(row => row.key === "m_new"), "new job must not wait for the old 60-second retry");
});
