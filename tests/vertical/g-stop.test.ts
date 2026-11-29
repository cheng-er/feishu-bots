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
import type { StopSnapshot } from "../../server/commands/stop.ts";
import { preferences } from "../../shared/settings.ts";
import type { Approval, Binding, Job, PluginState } from "../../shared/state.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLarkHttp } from "../fakes/fake-lark-http.ts";
import { wireEvent } from "../fakes/fake-lark.ts";
import { FakeSettings } from "../fakes/fake-settings.ts";

const appId = "cli_00000000000000a1";
const ownerOpenId = "ou_example_owner";
const chatId = "oc_stop_group";
const agentId = "agent-stop";
const boundAt = "2026-01-01T00:00:00.000Z";
const groupResponse = { body: { code: 0, data: { chat_mode: "group", name: "Stop group" } } };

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

function approval(): Approval {
  return {
    id: "approval-1",
    jobId: "m_active",
    chatId,
    agentId,
    requestId: "request-1",
    kind: "tool",
    title: "Approve",
    body: "Body",
    choices: [],
    nonce: "0123456789abcdef0123456789abcdef",
    state: "open",
    chosen: null,
    note: null,
    messageId: null,
    attempts: 0,
    nextAt: "2026-01-01T00:00:02.000Z",
    createdAt: "2026-01-01T00:00:01.000Z",
  };
}

const busy = (turnId: string | null = "turn-1"): StopSnapshot => ({ archived: false, busy: true, activeTurnId: turnId });
const idle: StopSnapshot = { archived: false, busy: false, activeTurnId: null };

class StopPort implements AgentPort {
  online = true;
  connected = () => this.online;
  snapshots = new Map<string, (StopSnapshot | null)[]>();
  turns = new Map<string, string | null>();
  cancels: string[] = [];
  sends: { id: string; text: string; key: string }[] = [];
  cancelError?: Error;
  finalReplyResult: { kind: "pending" } | { kind: "reply"; text: string } = { kind: "pending" };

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
    return this.finalReplyResult;
  }
  async stopSnapshot(id: string) {
    const queue = this.snapshots.get(id);
    return queue?.length ? queue.shift()! : { archived: false, busy: false, activeTurnId: null };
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

async function until(condition: () => boolean | Promise<boolean>, label: string) {
  for (let i = 0; i < 300; i++) {
    if (await condition()) return;
    await delay(10);
  }
  assert.fail(label);
}

function deferred<T>() {
  const { promise, resolve } = Promise.withResolvers<T>();
  return { promise, resolve };
}

type SetupOptions = {
  jobs?: Job[];
  approvals?: Approval[];
  bindings?: Binding[];
  seen?: string[];
  snapshots?: Record<string, (StopSnapshot | null)[]>;
  turns?: Record<string, string | null>;
  cancelError?: Error;
  initialSocketStop?: boolean;
  approvalLane?: boolean;
  locale?: "en" | "zh-CN";
};

async function setup(t: TestContext, options: SetupOptions = {}) {
  const home = await mkdtemp(join(tmpdir(), "feishu-g2-stop-"));
  const root = join(home, "plugin-data", "feishu-bots");
  const clock = new FakeClock();
  const port = new StopPort();
  port.cancelError = options.cancelError;
  for (const [id, queue] of Object.entries(options.snapshots ?? {})) port.snapshots.set(id, [...queue]);
  for (const [key, value] of Object.entries(options.turns ?? {})) port.turns.set(key, value);
  const lark = new FakeLarkHttp();
  const feishu = await lark.install(t);
  lark.chat = () => groupResponse;
  if (options.initialSocketStop) {
    port.snapshots.set(agentId, [busy(), busy(), idle]);
    port.turns.set("m_active", "turn-1");
    const original = feishu.createWSClient;
    feishu.createWSClient = (...args) => {
      const socket = original(...args);
      return {
        ...socket,
        async start(input) {
          await socket.start(input);
          await lark.invoke(wireEvent({
            sender: { sender_id: { open_id: ownerOpenId }, sender_type: "user" },
            message: {
              message_id: "early-stop", chat_id: chatId, chat_type: "group", message_type: "text",
              create_time: "0", content: JSON.stringify({ text: "停止" }),
            },
          }));
        },
      };
    };
  }
  const settings = new FakeSettings(options.locale);

  await writeAppSecret(root, { appId, appSecret: "fixture" });
  const seed = new StateStore({ root });
  await seed.load();
  await seed.update(state => {
    state.bindings = options.bindings ?? [binding];
    state.jobs = options.jobs ?? [];
    state.approvals = options.approvals ?? [];
    if (options.seen) state.seen = options.seen;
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
      statusCards: false,
      approvals: options.approvalLane ?? false,
    });
    await runtime.start();
    return runtime;
  };
  let runtime = await start();
  t.after(async () => {
    await runtime.stop();
    await rm(home, { recursive: true, force: true });
  });

  async function message(id: string, text: string, opts?: { sender?: string; chat?: string }) {
    await lark.invoke(wireEvent({
      sender: { sender_id: { open_id: opts?.sender ?? ownerOpenId }, sender_type: "user" },
      message: {
        message_id: id,
        chat_id: opts?.chat ?? chatId,
        chat_type: "group",
        message_type: "text",
        create_time: String(Date.parse(clock.now())),
        content: JSON.stringify({ text }),
      },
    }));
  }

  const stopNotices = (chat = chatId) => lark.sent.filter(row => row.uuid.startsWith("stop:") && row.chatId === chat);
  const noticeText = (row: { card: object }) => {
    const card = row.card as { body: { elements: { content: string }[] } };
    return card.body.elements[0].content;
  };
  const state = async () => JSON.parse(await readFile(join(root, "state.json"), "utf8")) as PluginState;

  return {
    lark, port, clock,
    message,
    stopNotices,
    noticeText,
    state,
    waitFor: (condition: () => boolean | Promise<boolean>, label: string) => until(condition, label),
    restart: async () => {
      await runtime.stop();
      runtime = await start();
    },
    patchState: async (mutate: (state: PluginState) => void) => {
      await runtime.stop();
      const store = new StateStore({ root });
      await store.load();
      await store.update(mutate);
      await store.close();
      runtime = await start();
    },
    get runtime() { return runtime; },
  };
}

test("G2-01 a bound owner's exact stop is deduped, creates no job, and preserves the approval queue", async t => {
  const f = await setup(t, {
    jobs: [activeJob()],
    approvals: [approval()],
    snapshots: {
      [agentId]: [
        { archived: false, busy: true, activeTurnId: "turn-1" },
        { archived: false, busy: true, activeTurnId: "turn-1" },
        { archived: false, busy: false, activeTurnId: null },
      ],
    },
    turns: { m_active: "turn-1" },
  });

  await f.message("m_stop", "停止");
  await f.waitFor(() => f.stopNotices().length === 1, "stop notice");
  assert.equal(f.noticeText(f.stopNotices()[0]), "Stopped. Completed steps won’t be undone.");
  assert.deepEqual(f.port.cancels, [agentId]);
  assert.deepEqual(f.port.sends, [], "the stop command must not prompt the agent");

  const afterStop = await f.state();
  assert.deepEqual(afterStop.jobs.map(job => job.id), ["m_active"]);
  assert.equal(afterStop.approvals.length, 1);
  assert.ok(afterStop.seen.includes("m_stop"));

  await f.message("m_stop", "停止");
  await delay(30);
  assert.deepEqual(f.port.cancels, [agentId], "a replayed message ID must not cancel twice");
  assert.equal(f.stopNotices().length, 1);

  await f.message("m_intruder", "停止", { sender: "ou_someone_else" });
  await delay(30);
  assert.deepEqual(f.port.cancels, [agentId]);
});

test("G2-02 a running turn recorded by this binding is cancelled exactly once", async t => {
  const f = await setup(t, {
    jobs: [activeJob()],
    snapshots: {
      [agentId]: [
        { archived: false, busy: true, activeTurnId: "turn-1" },
        { archived: false, busy: true, activeTurnId: "turn-1" },
        { archived: false, busy: false, activeTurnId: null },
      ],
    },
    turns: { m_active: "turn-1" },
  });

  await f.message("m_stop", "停止");
  await f.waitFor(() => f.stopNotices().length === 1, "stop notice");
  assert.equal(f.noticeText(f.stopNotices()[0]), "Stopped. Completed steps won’t be undone.");
  assert.deepEqual(f.port.cancels, [agentId]);
});

test("G2-03 idle and other-source turns are skipped with their own notices", async t => {
  await t.test("idle", async t => {
    const f = await setup(t, {
      snapshots: { [agentId]: [{ archived: false, busy: false, activeTurnId: null }] },
    });
    await f.message("m_stop", "停止");
    await f.waitFor(() => f.stopNotices().length === 1, "idle notice");
    assert.equal(f.noticeText(f.stopNotices()[0]), "Nothing is running right now.");
    assert.deepEqual(f.port.cancels, []);
  });

  await t.test("other source", async t => {
    const f = await setup(t, {
      jobs: [activeJob()],
      snapshots: { [agentId]: [{ archived: false, busy: true, activeTurnId: "turn-other" }] },
      turns: { m_active: "turn-1" },
    });
    await f.message("m_stop", "停止");
    await f.waitFor(() => f.stopNotices().length === 1, "changed notice");
    assert.equal(f.noticeText(f.stopNotices()[0]), "The running task wasn’t started from this chat, so it wasn’t stopped.");
    assert.deepEqual(f.port.cancels, []);
  });
});

test("G2-04 stop stays inside its binding and leaves another group's turn alone", async t => {
  const other: Binding = { chatId: "oc_other_group", ownerOpenId: "ou_other_owner", agentId: "agent-other", boundAt };
  const f = await setup(t, {
    bindings: [binding, other],
    jobs: [activeJob()],
    approvals: [approval()],
    snapshots: {
      [agentId]: [
        { archived: false, busy: true, activeTurnId: "turn-1" },
        { archived: false, busy: true, activeTurnId: "turn-1" },
        { archived: false, busy: false, activeTurnId: null },
      ],
      [other.agentId]: [{ archived: false, busy: false, activeTurnId: null }],
    },
    turns: { m_active: "turn-1" },
  });

  await f.message("m_stop_other", "停止", { sender: other.ownerOpenId, chat: other.chatId });
  await f.waitFor(() => f.stopNotices(other.chatId).length === 1, "other group notice");
  assert.equal(f.noticeText(f.stopNotices(other.chatId)[0]), "Nothing is running right now.");

  await f.message("m_stop", "停止");
  await f.waitFor(() => f.stopNotices().length === 1, "bound group notice");
  assert.equal(f.noticeText(f.stopNotices()[0]), "Stopped. Completed steps won’t be undone.");
  assert.deepEqual(f.port.cancels, [agentId]);

  const state = await f.state();
  assert.equal(state.approvals.length, 1);
  assert.deepEqual(state.jobs.map(job => job.id), ["m_active"]);

  // The stopped job ends immediately: no final reply is posted, and the next job proceeds.
  f.port.finalReplyResult = { kind: "reply", text: "interrupted" };
  f.clock.advance(2000);
  await delay(30);
  assert.equal(f.lark.sent.some(row => row.uuid === "m_active:0"), false,
    "a stopped job must not post a final reply");
  assert.ok((await f.state()).jobs.find(job => job.id === "m_active")?.stoppedAt);
  await f.message("m_next", "next");
  f.clock.advance(0);
  await f.waitFor(() => f.port.sends.some(row => row.key === "m_next"), "next job sends");
});

test("G2-05 a failed cancel is reported as uncertain and is not retried", async t => {
  const f = await setup(t, {
    jobs: [activeJob()],
    snapshots: { [agentId]: [
      { archived: false, busy: true, activeTurnId: "turn-1" },
      { archived: false, busy: true, activeTurnId: "turn-1" },
    ] },
    turns: { m_active: "turn-1" },
    cancelError: new Error("connection lost"),
  });

  await f.message("m_stop", "停止");
  await f.waitFor(() => f.stopNotices().length === 1, "uncertain notice");
  assert.equal(f.noticeText(f.stopNotices()[0]), "Couldn’t confirm whether it stopped. Check Paseo on your computer.");
  assert.deepEqual(f.port.cancels, [agentId]);

  await f.message("m_stop", "停止");
  await delay(30);
  assert.deepEqual(f.port.cancels, [agentId]);
});

test("G2-02 a turn change during the ownership query does not cancel the new turn", async t => {
  const f = await setup(t, { jobs: [activeJob()] });
  const query = deferred<string>();
  const entered = deferred<void>();
  let liveTurn = "turn-1";
  f.port.stopSnapshot = async () => busy(liveTurn);
  f.port.turnOf = async () => {
    entered.resolve();
    return query.promise;
  };
  const cancelled: string[] = [];
  f.port.cancelAgent = async () => {
    cancelled.push(liveTurn);
  };
  await f.message("stop-race", "停止");
  await entered.promise;
  liveTurn = "turn-other";
  query.resolve("turn-1");
  await f.waitFor(() => f.stopNotices().length === 1, "race notice");
  assert.deepEqual(cancelled, []);
  assert.equal(f.noticeText(f.stopNotices()[0]), "The running task wasn’t started from this chat, so it wasn’t stopped.");
});

test("G2-01 a stop receipt survives removal of the ordinary seen entry", async t => {
  const f = await setup(t, {
    jobs: [activeJob()],
    snapshots: { [agentId]: [busy(), busy(), idle] },
    turns: { m_active: "turn-1" },
  });
  await f.message("stop-evicted", "停止");
  await f.waitFor(() => f.stopNotices().length === 1, "first stop");
  assert.deepEqual(f.port.cancels, [agentId]);

  await f.patchState(state => {
    state.seen = state.seen.filter(id => id !== "stop-evicted");
  });
  f.port.snapshots.set(agentId, [busy(), busy(), idle]);
  await f.message("stop-evicted", "停止");
  await delay(40);
  assert.deepEqual(f.port.cancels, [agentId]);
  assert.equal(f.stopNotices().length, 1);
});

test("G2-01 the same message ID under a new app is a new stop", async t => {
  const f = await setup(t, {
    jobs: [activeJob()],
    snapshots: { [agentId]: [busy(), busy(), idle] },
    turns: { m_active: "turn-1" },
  });
  await f.message("stop-app", "停止");
  await f.waitFor(() => f.stopNotices().length === 1, "old app stop");
  assert.deepEqual(f.port.cancels, [agentId]);

  await f.runtime.pairing.remove(chatId);
  const newAppId = "cli_00000000000000a2";
  await f.runtime.credentials.save({ appId: newAppId, appSecret: "fixture-next" });
  await f.waitFor(() => {
    const session = f.runtime.readF7Session();
    return session.kind === "ready" && session.appId === newAppId;
  }, "new app live");
  f.clock.advance(33);
  const { pairCode } = await f.runtime.pairing.create(agentId);
  await f.message("pair-next-app", pairCode, { sender: "ou_next" });
  assert.deepEqual((await f.state()).bindings.map(row => row.ownerOpenId), ["ou_next"]);

  await f.patchState(state => {
    state.jobs.push(activeJob({ id: "m_next_app", createdAt: state.bindings[0].boundAt }));
  });
  f.port.turns.set("m_next_app", "turn-next");
  f.port.snapshots.set(agentId, [busy("turn-next"), busy("turn-next"), idle]);
  await f.message("stop-app", "停止", { sender: "ou_next" });
  await f.waitFor(() => f.stopNotices().length === 2, "new app stop");
  assert.equal(f.port.cancels.length, 2);
});

test("G2-05 a retried stop notice stops after the binding is removed", async t => {
  const f = await setup(t, {
    jobs: [activeJob()],
    snapshots: { [agentId]: [busy(), busy(), idle] },
    turns: { m_active: "turn-1" },
  });
  f.lark.send = () => ({ body: { code: 230020 } });
  await f.message("stop-notice", "停止");
  await f.waitFor(() => f.stopNotices().length === 1, "first notice attempt");
  await f.runtime.pairing.remove(chatId);
  f.clock.advance(10_000);
  await delay(60);
  assert.equal(f.stopNotices().length, 1);
});

test("G2-01 a stop received before socket startup completes runs exactly once", async t => {
  const f = await setup(t, { jobs: [activeJob()], initialSocketStop: true });
  await f.message("early-stop", "停止");
  await f.waitFor(() => f.stopNotices().length === 1, "early stop notice");
  await delay(40);
  assert.deepEqual(f.port.cancels, [agentId]);
  assert.equal(f.stopNotices().length, 1);
});

test("G2-01 trailing JS whitespace at ingress is a stop; inner characters are not", async t => {
  const queue: StopSnapshot[] = [];
  for (let i = 0; i < 3; i++) queue.push(busy("turn-" + i), busy("turn-" + i), idle);
  const f = await setup(t, {
    jobs: Array.from({ length: 3 }, (_, i) => activeJob({ id: "m_active_" + i })),
    snapshots: { [agentId]: queue },
    turns: { m_active_0: "turn-0", m_active_1: "turn-1", m_active_2: "turn-2" },
  });
  for (const [i, text] of ["停止 ", "停止\n", "停止\u2028"].entries()) {
    await f.message("stop-ws-" + i, text);
    await f.waitFor(() => f.stopNotices().length === i + 1, "stop " + i);
    assert.equal(f.port.cancels.length, i + 1);
  }
  assert.equal(f.port.cancels.length, 3);

  await f.message("stop-inner", "停 止");
  await f.message("stop-zwsp", "停\u200B止");
  await delay(30);
  assert.equal(f.port.cancels.length, 3);
  assert.equal(f.stopNotices().length, 3);
});

test("G2-02 unverifiable origin replies with the unverified text", async t => {
  const f = await setup(t, { jobs: [activeJob()], turns: {} });
  f.port.stopSnapshot = async () => busy();
  f.port.turnOrigin = async () => ({ kind: "unknown" });
  await f.message("stop-unverified", "停止");
  await f.waitFor(() => f.stopNotices().length === 1, "unverified notice");
  assert.equal(f.noticeText(f.stopNotices()[0]),
    "Couldn’t confirm the running task came from this chat, so it wasn’t stopped.");
  assert.deepEqual(f.port.cancels, []);
});

test("G2-01 stop replay is blocked across the half-open 24h window", async t => {
  const ttl = 24 * 60 * 60 * 1000;
  for (const [label, offset] of [["ttl-1", ttl - 1], ["ttl", ttl], ["ttl+1", ttl + 1]] as const) {
    await t.test(label, async t => {
      const f = await setup(t, {
        jobs: [activeJob()],
        snapshots: { [agentId]: [busy(), busy(), idle] },
        turns: { m_active: "turn-1" },
      });
      const id = "stop-ttl";
      const createdAt = String(Date.parse(f.clock.now()));
      const send = () => f.lark.invoke(wireEvent({
        sender: { sender_id: { open_id: ownerOpenId }, sender_type: "user" },
        message: {
          message_id: id, chat_id: chatId, chat_type: "group", message_type: "text",
          create_time: createdAt, content: JSON.stringify({ text: "停止" }),
        },
      }));
      await send();
      await f.waitFor(() => f.stopNotices().length === 1, "first stop");
      assert.deepEqual(f.port.cancels, [agentId]);
      f.clock.advance(offset);
      await f.restart();
      f.port.snapshots.set(agentId, [busy(), busy(), idle]);
      await send();
      await delay(40);
      assert.deepEqual(f.port.cancels, [agentId]);
      assert.equal(f.stopNotices().length, 1);
    });
  }
});

test("G2-03 idle sent receipt without startup evidence is idle", async t => {
  const f = await setup(t, { jobs: [activeJob()] });
  f.port.stopSnapshot = async () => idle;
  f.port.turnOf = async () => null;
  await f.message("stop-idle-sent", "停止");
  await f.waitFor(() => f.stopNotices().length === 1, "idle notice");
  assert.equal(f.noticeText(f.stopNotices()[0]), "Nothing is running right now.");
  assert.deepEqual(f.port.cancels, []);
});

test("G2-05 a stop notice is blocked at the wire after unbind", async t => {
  const f = await setup(t, {
    jobs: [activeJob()],
    snapshots: { [agentId]: [busy(), busy(), idle] },
    turns: { m_active: "turn-1" },
  });
  const blocked = deferred<void>();
  const acknowledged = deferred<void>();
  const sdk = await loadLark();
  const interceptor = sdk.defaultHttpInstance.interceptors.request.use(async config => {
    if (config.url?.includes("/im/v1/messages") && config.method?.toUpperCase() === "POST") {
      acknowledged.resolve();
      await blocked.promise;
    }
    return config;
  });
  t.after(() => sdk.defaultHttpInstance.interceptors.request.eject(interceptor));
  await f.message("stop-before-wire", "停止");
  await acknowledged.promise;
  assert.equal(f.stopNotices().length, 0);
  await f.runtime.pairing.remove(chatId);
  blocked.resolve();
  await delay(50);
  assert.equal(f.stopNotices().length, 0);
});

test("G2-05 a restart and replay neither cancel again nor send a second notice", async t => {
  const f = await setup(t, {
    jobs: [activeJob()],
    snapshots: {
      [agentId]: [
        { archived: false, busy: true, activeTurnId: "turn-1" },
        { archived: false, busy: true, activeTurnId: "turn-1" },
        { archived: false, busy: false, activeTurnId: null },
      ],
    },
    turns: { m_active: "turn-1" },
  });

  await f.message("m_stop", "停止");
  await f.waitFor(() => f.stopNotices().length === 1, "stop notice");
  assert.deepEqual(f.port.cancels, [agentId]);

  await f.restart();
  await delay(30);
  assert.deepEqual(f.port.cancels, [agentId], "restart must not resume a stop");

  f.port.snapshots.set(agentId, [{ archived: false, busy: true, activeTurnId: "turn-1" }]);
  await f.message("m_stop", "停止");
  await delay(30);
  assert.deepEqual(f.port.cancels, [agentId], "a replayed message ID must not cancel after restart");
  assert.equal(f.stopNotices().length, 1);
});
