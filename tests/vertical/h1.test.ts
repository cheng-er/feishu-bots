import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as tick } from "node:timers/promises";
import { settleInterrupt } from "../../server/core/jobs.ts";
import { rememberFollowBinding } from "../../shared/g-follow.ts";
import { createMediaCapabilities } from "../../server/media/capabilities.ts";
import { createAgentPort } from "../../server/paseo/agents.ts";
import { createRuntime } from "../../server/runtime.ts";
import { writeAppSecret } from "../../server/store/secret-store.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { preferences } from "../../shared/settings.ts";
import type { Job, PluginState } from "../../shared/state.ts";
import { readJsonIfPresent } from "../helpers/wait.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { wireEvent } from "../fakes/fake-lark.ts";
import { FakeSettings } from "../fakes/fake-settings.ts";
import { appId, declaration, FakeMediaLarkHttp, imageKey, installDeclaration, MediaPaseo, PNG } from "../g/media/media-support.ts";

const agentId = "agent-h1";
const chatId = "oc_h1";
const ownerOpenId = "ou_h1_owner";
type Api = Parameters<typeof createAgentPort>[0]["api"];
type Handle = ReturnType<Api["agents"]["ref"]>;
type Stream = Parameters<Parameters<Handle["timeline"]["subscribe"]>[0]>[0];

async function setup(t: TestContext, options: { legacy?: boolean; approvals?: boolean; streaming?: boolean; zh?: boolean; retiredImage?: boolean } = {}) {
  const home = await mkdtemp(join(tmpdir(), "feishu-h1-"));
  const root = join(home, "plugin-data", "feishu-bots");
  const clock = new FakeClock();
  const lark = new FakeMediaLarkHttp();
  const feishu = await lark.installMedia(t);
  const host = new MediaPaseo(clock, home);
  const settings = new FakeSettings(options.zh ? "zh-CN" : "en");
  const binding = { chatId, agentId, ownerOpenId, boundAt: clock.now() };
  const stateFile = join(root, "state.json");
  await writeAppSecret(root, { appId, appSecret: "fixture" });
  await installDeclaration(root, declaration(agentId, chatId, binding.boundAt));
  const store = new StateStore({ root });
  await store.load();
  await store.update(draft => {
    draft.bindings.push(binding, { ...binding, agentId: "other-agent", chatId: "oc_other" });
    if (options.retiredImage) {
      const oldTime = new Date(Date.parse(clock.now()) - 3_600_001).toISOString();
      const oldBinding = { ...binding, boundAt: oldTime };
      draft.bindings[0] = { ...binding, agentId: "replacement-agent" };
      rememberFollowBinding(draft, draft.bindings[0]);
      draft.jobs.push({
        id: "retired-image", chatId, agentId, text: "", createdAt: oldTime, boundAt: oldTime, ownerOpenId, appId,
        dispatch: "failed", legacyResult: "accepted", after: null, reply: null, card: null,
        media: { kind: "image", fileKey: imageKey, fileName: null, appId, binding: oldBinding,
          stage: "uploaded", path: "media/11111111111111111111111111111111/11111111111111111111111111111111.png",
          savedAt: oldTime, mimeType: "image/png",
          upload: { id: "uf_retired", fileName: "old.png", mimeType: "image/png", size: PNG.byteLength, path: "old.png" },
        },
      });
    }
    if (options.legacy) draft.jobs.push({ id: "legacy", chatId, agentId, text: "legacy body",
      createdAt: clock.now(), dispatch: "pending", after: null, reply: null, card: null });
  });
  await store.close();

  const calls: { id: string; key: string; behavior?: string; attachments: number }[] = [];
  const listeners = new Map<string, Set<(event: Stream) => void>>();
  const active = new Map<string, string>();
  const cursors = new Map<string, number>();
  const canceled: string[] = [];
  let beforeSend: ((key: string) => Promise<void>) | undefined;
  let afterSend: ((key: string) => Promise<void>) | undefined;
  let waitGate: Promise<void> | undefined;
  let waits = 0;
  let permissions: unknown[] = [];
  let suppressStream = false;
  let failSubscription = false;
  let subscriptions = 0;
  function stream(id: string, event: Stream["event"]) {
    if (suppressStream) return;
    for (const handle of listeners.get(id) ?? []) handle({ agentId: id, event } as Stream);
  }
  function finish(key: string, text: string | null, id = agentId) {
    if (text !== null) host.append(id, key, { type: "assistant_message", text });
    if (active.get(id) === key) active.delete(id);
    if (text === null) canceled.push(key);
    stream(id, text === null ? { type: "turn_canceled", reason: "interrupted", provider: "codex", turnId: key }
      : { type: "turn_completed", provider: "codex", turnId: key });
  }
  const api = { agents: { ...host.api.agents, ref: (id: string) => {
    const base = host.api.agents.ref(id);
    return {
      ...base,
      async send(text: string, options: Parameters<Handle["send"]>[1]) {
        const key = options!.messageId!;
        calls.push({ id, key, behavior: options?.activeTurnBehavior, attachments: options?.attachments?.length ?? 0 });
        await beforeSend?.(key);
        const prior = active.get(id);
        if (prior && options?.activeTurnBehavior === "interrupt") { finish(prior, null, id); permissions = []; }
        if (!cursors.has(key)) {
          cursors.set(key, calls.length);
          active.set(id, key);
          const item = { type: "user_message", text, clientMessageId: key } as const;
          host.append(id, key, item);
          stream(id, { type: "timeline", provider: "codex", turnId: key, item });
        }
        await afterSend?.(key);
      },
      async refresh() {
        const prior = await base.refresh();
        return { ...prior, agent: { ...prior?.agent, pendingPermissions: permissions,
          status: active.has(id) ? "running" : "idle", activeTurn: active.has(id) ? { turnId: active.get(id) } : null } };
      },
      async waitForFinish() {
        waits++;
        await waitGate;
        return { status: active.has(id) ? (permissions.length ? "permission" : "timeout") : "idle" };
      },
      timeline: {
        ...base.timeline,
        subscribe(listener: (event: Stream) => void) {
          subscriptions++;
          const set = listeners.get(id) ?? new Set();
          listeners.set(id, set);
          set.add(listener);
          const ready = failSubscription ? Promise.reject(Error("fixture observation temporarily unavailable")) : Promise.resolve();
          failSubscription = false;
          return Object.assign(() => set.delete(listener), { ready });
        },
      },
    };
  } } } as unknown as Api;

  const make = () => createRuntime({
    root, home, clock, feishu, approvals: options.approvals, streaming: options.streaming,
    mediaCapabilities: createMediaCapabilities(root), preferences: settings.registerSettings(preferences),
    connect: async () => ({ ...createAgentPort({ api, receiptsSupported: () => true,
      cancelAgent: async id => { const key = active.get(id); if (key) finish(key, null, id); },
    }, { clock }), uploadFile: host.uploadFile, close: async () => {} }),
  });
  let runtime = make();
  t.after(async () => {
    await runtime.stop();
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  await runtime.start();
  const state = async () => JSON.parse(await readFile(stateFile, "utf8")) as PluginState;
  async function until(condition: () => boolean | Promise<boolean>, message: string) {
    const deadline = performance.now() + 20_000;
    while (performance.now() < deadline) {
      clock.advance(0);
      if (await condition()) return;
      await tick(15);
    }
    assert.ok(await condition(), message);
  }
  async function advanceUntil(condition: () => boolean | Promise<boolean>, message: string, maxSteps = 30) {
    const deadline = performance.now() + 20_000;
    let steps = 0;
    while (performance.now() < deadline) {
      clock.advance(0);
      if (await condition()) return;
      if (steps < maxSteps && clock.pending > 0) {
        clock.advance(1000);
        steps++;
        if (await condition()) return;
      }
      await tick(steps <= 5 ? 50 : 20);
    }
    assert.ok(await condition(), message);
  }
  async function emit(id: string, text: string, chat = chatId, image = false, invalid = false) {
    if (image) lark.resource(id, imageKey, "image", { kind: "bytes", chunks: [invalid ? new Uint8Array() : PNG], contentType: "image/png" });
    await lark.invoke(wireEvent({ sender: { sender_id: { open_id: ownerOpenId }, sender_type: "user" }, message: {
      message_id: id, chat_id: chat, chat_type: "group", message_type: image ? "image" : "text",
      create_time: String(Date.parse(clock.now())), content: JSON.stringify(image ? { image_key: imageKey } : { text }),
    } }));
    await until(async () => Boolean((await readJsonIfPresent<PluginState>(stateFile))?.seen.includes(id)), "event committed");
  }
  async function emitLegacyInterrupt(id: string, text: string, predecessor: string, image = false, restart = false) {
    const update = StateStore.prototype.update;
    const inject = t.mock.method(StateStore.prototype, "update", function (this: StateStore, mutate: Parameters<StateStore["update"]>[0]) {
      return update.call(this, draft => {
        const existed = draft.jobs.some(job => job.id === id);
        mutate(draft);
        const job = draft.jobs.find(row => row.id === id && row.dispatch === "pending");
        if (!existed && job) job.interruptOf = predecessor;
      });
    });
    try {
      await emit(id, text, chatId, image);
    } finally {
      inject.mock.restore();
    }
    if (restart) {
      await runtime.stop();
      runtime = make();
      await runtime.start();
    } else clock.advance(2000);
  }
  const replies = () => lark.sent.filter(row => /^(?:j[123]|legacy):\d+$/.test(row.uuid));
  const keys = () => calls.map(call => call.key);
  return {
    clock, lark, host, state, calls, keys, replies, canceled, until, advanceUntil, emit, emitLegacyInterrupt, finish,
    get waits() { return waits; },
    get subscriptions() { return subscriptions; },
    suppressStream: (value: boolean) => { suppressStream = value; },
    failNextSubscription: () => { failSubscription = true; },
    stream: (event: Stream["event"]) => stream(agentId, event),
    revokeMedia: () => installDeclaration(root, { ...declaration(agentId, chatId, binding.boundAt), capabilities: [] }),
    setWaitGate: (gate: typeof waitGate) => { waitGate = gate; },
    job: async (id: string) => (await readJsonIfPresent<PluginState>(stateFile))?.jobs.find(row => row.id === id),
    partial: () => {
      host.append(agentId, "j1", { type: "assistant_message", text: "unfinished fragment" });
      host.append(agentId, "j1", { type: "reasoning", text: "working" });
    },
    setBeforeSend: (gate: typeof beforeSend) => { beforeSend = gate; },
    setAfterSend: (gate: typeof afterSend) => { afterSend = gate; },
    setPermissions: (rows: unknown[]) => { permissions = rows; },
    stop: () => runtime.stop(),
    async restart() { await runtime.stop(); runtime = make(); await runtime.start(); },
  };
}

type Fixture = Awaited<ReturnType<typeof setup>>;
async function sent(f: Fixture, key: string) {
  await f.until(() => f.keys().includes(key), `Paseo must receive ${key} without advancing the clock`);
}
async function replied(f: Fixture, ...keys: string[]) {
  f.clock.advance(5000);
  await f.until(() => f.replies().length >= keys.length, "complete replies must reach Feishu");
  assert.deepEqual(f.replies().map(row => row.uuid), keys.map(key => `${key}:0`));
}
async function interrupt(f: Fixture) {
  await f.emitLegacyInterrupt("j2", "continue with this", "j1");
  await f.advanceUntil(() => f.keys().includes("j2"), "legacy successor dispatched");
  assert.equal(f.calls[1].behavior, "interrupt");
  await f.until(() => f.canceled.includes("j1"), "host interrupts the first turn");
}

test("H1-01 image turn is replaced by text and its card is closed", async t => {
  const f = await setup(t, { zh: true });
  await f.emit("j1", "", chatId, true);
  await sent(f, "j1");
  assert.equal(f.calls[0].attachments, 1);
  await f.until(async () => (await f.job("j1"))?.card?.messageId != null, "first card posted");
  await interrupt(f);
  f.finish("j2", "answer for the image");
  await replied(f, "j2");
  await f.until(() => f.lark.patched.some(row => JSON.stringify(row.card).includes("已转到下一条继续")), "replacement label on the first card");
  await f.until(async () => (await f.job("j1"))?.card?.closed === true, "first card persisted as closed");
});

test("H1-02 a persisted legacy intent interrupts the active turn", async t => {
  const f = await setup(t);
  await f.emit("j1", "first"); await sent(f, "j1");
  await interrupt(f);
  f.finish("j2", "one answer");
  await replied(f, "j2");
  await f.until(() => f.lark.patched.some(row => JSON.stringify(row.card).includes("Continued in the next message")), "English replacement label");
});

test("H1-02b a new message waits while the first reply poll is in flight", async t => {
  const f = await setup(t);
  const gate = Promise.withResolvers<void>();
  t.after(() => gate.resolve());
  f.setWaitGate(gate.promise);
  await f.emit("j1", "first"); await sent(f, "j1");
  await f.until(() => f.waits === 1, "first turn is inside the host reply poll");
  await f.emit("j2", "second");
  assert.deepEqual(f.keys(), ["j1"]);
  assert.equal((await f.job("j2"))?.interruptOf, undefined);
  f.finish("j1", "first answer");
  gate.resolve();
  await f.advanceUntil(() => f.keys().includes("j2"), "second starts after the first completes");
  f.finish("j2", "second answer");
  await replied(f, "j1", "j2");
  assert.deepEqual(f.canceled, []);
});

test("H1-03 a message after a reply starts a new turn", async t => {
  const f = await setup(t);
  await f.emit("j1", "first"); await sent(f, "j1");
  f.finish("j1", "first answer"); await replied(f, "j1");
  await f.emit("j2", "second"); await sent(f, "j2");
  assert.notEqual(f.calls[1].behavior, "interrupt");
  f.finish("j2", "second answer"); await replied(f, "j1", "j2");
});

test("H1-04 completion before interrupt delivery keeps the complete first reply", async t => {
  const f = await setup(t);
  await f.emit("j1", "first"); await sent(f, "j1");
  f.setBeforeSend(async key => { if (key === "j2") f.finish("j1", "first completed before delivery"); });
  await f.emitLegacyInterrupt("j2", "second", "j1"); await sent(f, "j2");
  assert.deepEqual(f.canceled, []);
  await replied(f, "j1");
  assert.match(JSON.stringify(f.replies()[0].card), /first completed before delivery/);
  f.finish("j2", "second answer"); await replied(f, "j1", "j2");
});

test("H1-05 a canceled turn's partial text never becomes a reply", async t => {
  const f = await setup(t);
  await f.emit("j1", "first"); await sent(f, "j1"); f.partial();
  await interrupt(f);
  f.finish("j2", "complete"); await replied(f, "j2");
  assert.doesNotMatch(JSON.stringify(f.lark.sent), /unfinished fragment/);
});

test("H1-05b the replacement card removes an already visible streaming preview", async t => {
  const f = await setup(t, { streaming: true });
  await f.emit("j1", "first"); await sent(f, "j1");
  f.partial();
  await f.advanceUntil(() => f.lark.cardkitCalls.some(row => row.op === "update" &&
    JSON.stringify(row.body).includes("unfinished fragment")), "preview rendered before the interruption");
  const card = (await f.job("j1"))?.card?.cardId;
  await interrupt(f);
  f.finish("j2", "complete"); await replied(f, "j2");
  await f.advanceUntil(async () => (await f.job("j1"))?.card?.closed === true, "replacement card closed");
  const terminal = f.lark.cardkitCalls.filter(row => row.op === "update" && row.cardId === card).at(-1);
  assert.match(JSON.stringify(terminal), /Continued in the next message/);
  assert.doesNotMatch(JSON.stringify(terminal), /unfinished fragment/);
});

test("H1-06 consecutive legacy intents leave only the last reply", async t => {
  const f = await setup(t);
  await f.emit("j1", "one"); await sent(f, "j1");
  await interrupt(f);
  await f.emitLegacyInterrupt("j3", "three", "j2");
  await f.advanceUntil(() => f.keys().includes("j3"), "second legacy successor dispatched");
  assert.equal(f.calls[2].behavior, "interrupt");
  f.finish("j3", "third answer"); await replied(f, "j3");
  assert.deepEqual(f.canceled, ["j1", "j2"]);
});

for (const phase of ["before send intent", "before host accept", "after host accept", "after raced completion", "while the first turn completes offline"] as const) {
  test(`H1-07 restart ${phase} reconciles the interruption`, async t => {
    const f = await setup(t);
    await f.emit("j1", "first"); await sent(f, "j1"); f.partial();
    const gate = Promise.withResolvers<void>();
    let blocked = true;
    const update = StateStore.prototype.update;
    const beforeIntent = phase === "before send intent" || phase === "while the first turn completes offline";
    if (beforeIntent) t.mock.method(StateStore.prototype, "update", function (this: StateStore, mutate: Parameters<StateStore["update"]>[0]) {
      return update.call(this, draft => {
        mutate(draft);
        const successor = draft.jobs.find(job => job.id === "j2");
        if (blocked && successor?.interruptOf && successor.sendStartedAt) throw Error("fixture send-intent write failure");
      });
    });
    if (phase === "before host accept") f.setBeforeSend(async key => {
      if (key !== "j2" || !blocked) return;
      await gate.promise;
      throw Error("fixture request never reached host");
    });
    if (phase === "after host accept" || phase === "after raced completion") f.setAfterSend(async key => {
      if (key === "j2" && blocked) await gate.promise;
    });
    if (phase === "after raced completion") f.setBeforeSend(async key => {
      if (key === "j2" && blocked) f.finish("j1", "complete first answer");
    });
    await f.emitLegacyInterrupt("j2", "second", "j1");
    if (beforeIntent) {
      await f.until(async () => (await f.job("j2"))?.interruptOf === "j1", "takeover intent precedes send intent");
      assert.deepEqual(f.keys(), ["j1"]);
    } else await sent(f, "j2");
    if (phase === "before send intent" || phase === "before host accept") f.finish("j1", "complete first answer");
    if (phase !== "after host accept" && phase !== "while the first turn completes offline") await f.until(async () =>
      (await f.job("j1"))?.turnEnded === "completed", "positive completion evidence survives restart");
    await f.stop();
    if (phase === "while the first turn completes offline") f.finish("j1", "complete first answer");
    blocked = false;
    gate.resolve();
    await f.restart();
    await sent(f, "j2");
    await f.until(async () => (await f.job("j2"))?.dispatch === "sent", "second turn reconciled as sent");
    f.finish("j2", "second complete");
    await replied(f, ...(phase === "after host accept" ? ["j2"] : ["j1", "j2"]));
    assert.deepEqual(f.keys(), phase === "before host accept" ? ["j1", "j2", "j2"] : ["j1", "j2"]);
    if (phase === "before host accept") assert.deepEqual(f.calls.slice(1).map(call => call.behavior), ["interrupt", "interrupt"]);
    assert.doesNotMatch(JSON.stringify(f.replies()), /unfinished fragment/);
  });
}

test("H1-08 stop cancels only the replacement turn and dedupes its receipt", async t => {
  const f = await setup(t);
  await f.emit("j1", "first"); await sent(f, "j1");
  await interrupt(f);
  await f.until(async () => (await f.job("j2"))?.dispatch === "sent", "new turn recorded");
  await f.emit("stop", "停止");
  await f.until(async () => (await f.job("j2"))?.stoppedAt !== undefined, "stop recorded for second job");
  await f.emit("stop", "停止");
  await f.until(() => f.lark.sent.some(row => row.uuid === "stop:stop:0"), "stop receipt sent");
  assert.equal(f.lark.sent.filter(row => row.uuid === "stop:stop:0").length, 1);
  assert.equal((await f.job("j1"))?.stoppedAt, undefined);
  assert.deepEqual(f.canceled, ["j1", "j2"]);
  assert.deepEqual(f.replies(), []);
});

test("H1-09 an uploading job keeps its place ahead of queued text", async t => {
  const f = await setup(t);
  const upload = Promise.withResolvers<void>();
  t.after(() => upload.resolve());
  f.host.uploadGate = upload.promise;
  await f.emit("j1", "", chatId, true);
  await f.until(() => f.host.uploads.length === 1, "upload started");
  await f.emit("j2", "use the uploaded picture");
  assert.deepEqual(f.keys(), []);
  upload.resolve();
  await sent(f, "j1");
  assert.deepEqual(f.keys(), ["j1"]);
  assert.equal(f.calls[0].attachments, 1);
  f.finish("j1", "first answer");
  await f.advanceUntil(() => f.keys().includes("j2"), "queued text dispatched");
  assert.deepEqual(f.calls.slice(1).map(call => call.behavior), ["steer"]);
  f.finish("j2", "second answer");
  await replied(f, "j1", "j2");
});

test("H1-10 admission never writes an interrupt intent", async t => {
  const f = await setup(t);
  const diagnostic = t.mock.method(console, "warn");
  await f.emit("j1", "first"); await sent(f, "j1");
  await f.emit("j2", "second");
  assert.equal((await f.job("j2"))?.interruptOf, undefined);
  assert.deepEqual(f.keys(), ["j1"]);
  assert.equal(diagnostic.mock.calls.some(call => call.arguments[2]?.operation === "interrupt.intent"), false);
  f.finish("j1", "first full answer"); await replied(f, "j1");
  await f.advanceUntil(() => f.keys().includes("j2"), "second dispatched in arrival order");
  assert.notEqual(f.calls[1].behavior, "interrupt");
  f.finish("j2", "second full answer"); await replied(f, "j1", "j2");
});

test("H1-11 legacy state has no interrupt fields and still delivers its reply", async t => {
  const f = await setup(t, { legacy: true });
  await sent(f, "legacy");
  assert.notEqual(f.calls[0].behavior, "interrupt");
  f.finish("legacy", "legacy answer"); await replied(f, "legacy");
});

test("H1-12 a legacy interrupt retires an approval for the old turn", async t => {
  const f = await setup(t, { approvals: true });
  f.setPermissions([{ id: "perm1", kind: "tool", name: "Run tests" }]);
  await f.emit("j1", "first"); await sent(f, "j1");
  await f.until(async () => (await f.state()).approvals.some(row => row.state === "open"), "first turn has an open approval");
  await interrupt(f);
  f.finish("j2", "approved answer"); await replied(f, "j2");
  assert.ok((await f.state()).approvals.every(row => row.state !== "open"));
});

test("H1-13 status and other groups do not interrupt a running turn", async t => {
  const f = await setup(t);
  await f.emit("j1", "first"); await sent(f, "j1");
  await f.emit("status", "状态");
  await f.emit("other", "other group", "oc_other"); await sent(f, "other");
  assert.deepEqual(f.keys(), ["j1", "other"]);
  assert.notEqual(f.calls[1].behavior, "interrupt");
  assert.deepEqual(f.canceled, []);
  f.finish("j1", "first answer"); await replied(f, "j1");
});

test("H1-R1-C1 absent successor preserves the turn that completed offline after the send intent", async t => {
  const f = await setup(t);
  const gate = Promise.withResolvers<void>();
  f.setBeforeSend(async key => {
    if (key !== "j2") return;
    await gate.promise;
    throw Error("fixture request never reached the host");
  });
  await f.emit("j1", "first"); await sent(f, "j1");
  await f.emitLegacyInterrupt("j2", "second", "j1"); await sent(f, "j2");
  assert.ok((await f.job("j2"))?.sendStartedAt, "successor send intent is durable");
  await f.stop();
  gate.resolve();
  f.setBeforeSend(undefined);
  f.finish("j1", "COMPLETE FIRST REPLY");
  await f.restart();
  await f.until(() => f.keys().filter(key => key === "j2").length === 2, "successor resumes");
  assert.deepEqual(f.replies().map(reply => reply.uuid), ["j1:0"], "the complete first reply precedes the successor");
  assert.match(JSON.stringify(f.replies()[0].card), /COMPLETE FIRST REPLY/);
  assert.notEqual(f.calls.at(-1)?.behavior, "interrupt");
  f.finish("j2", "complete second reply");
  await replied(f, "j1", "j2");
});

for (const condition of ["expired", "revoked"] as const) {
  test(`H1-R1-C2 reconciles an accepted image before ${condition} media checks`, async t => {
    const f = await setup(t);
    const gate = Promise.withResolvers<void>();
    f.setAfterSend(async key => { if (key === "j2") await gate.promise; });
    await f.emit("j1", "first"); await sent(f, "j1"); f.partial();
    await f.emitLegacyInterrupt("j2", "", "j1", true);
    await f.until(async () => f.canceled.includes("j1") && (await f.job("j1"))?.turnEnded === "canceled", "host canceled J1 and accepted the image");
    await f.stop();
    gate.resolve();
    if (condition === "expired") f.clock.advance(8 * 24 * 60 * 60 * 1000);
    else await f.revokeMedia();
    f.finish("j2", "accepted image answer");
    await f.restart();
    await f.advanceUntil(() => f.replies().length > 0, "accepted image reply available");
    assert.deepEqual(f.replies().map(reply => reply.uuid), ["j2:0"]);
    assert.match(JSON.stringify(f.replies()[0].card), /accepted image answer/);
    assert.deepEqual(f.keys(), ["j1", "j2"], "accepted image sent only once");
  });
}

test("H1-R1-C2 an explicitly canceled turn cannot reply with a fragment", async t => {
  const f = await setup(t);
  await f.emit("j1", "first"); await sent(f, "j1"); f.partial();
  f.finish("j1", null);
  await f.until(async () => (await f.job("j1"))?.turnEnded === "canceled", "cancellation recorded");
  await f.emit("j2", "second");
  await f.advanceUntil(() => f.keys().includes("j2"), "the canceled turn releases the queue");
  f.finish("j2", "second answer");
  await replied(f, "j2");
});

for (const reason of ["sendAgentMessage rejected", "agent_request_key_conflict"]) {
  test(`H1-R1-C3 bounds absent retries after ${reason}`, async t => {
    const f = await setup(t);
    f.setBeforeSend(async key => { if (key === "j2") throw Error(reason); });
    await f.emit("j1", "first"); await sent(f, "j1");
    await f.emitLegacyInterrupt("j2", "second", "j1"); await sent(f, "j2");
    await f.advanceUntil(async () => (await f.job("j2"))?.dispatch === "failed", "absent successor settles within the retry budget", 120);
    assert.equal(f.calls.filter(call => call.key === "j2").length, 3);
    f.finish("j1", "complete first reply");
    await replied(f, "j1", "j2");
    assert.match(JSON.stringify(f.replies()[0].card), /complete first reply/);
    assert.match(JSON.stringify(f.replies()[1].card), /didn’t go through/i);
    await f.emit("j3", "another message"); await sent(f, "j3");
    f.finish("j3", "queue recovered");
    await replied(f, "j1", "j2", "j3");
  });
}

for (const eventType of ["initial failure", "error", "replacement"] as const) {
  test(`H1-R1-I1 reopens turn observation after ${eventType}`, async t => {
    const f = await setup(t);
    if (eventType === "initial failure") f.failNextSubscription();
    await f.emit("j1", "first"); await sent(f, "j1");
    if (eventType === "error") f.stream({ type: "error", error: "fixture observation lost" });
    if (eventType === "replacement") {
      f.host.epoch = "replacement-e";
      f.stream({ type: "replacement", epoch: f.host.epoch });
    }
    await f.advanceUntil(() => f.subscriptions >= 2, "active job establishes a new timeline subscription");
    f.setBeforeSend(async key => { if (key === "j2") f.finish("j1", "complete after re-subscribe"); });
    await f.emitLegacyInterrupt("j2", "second", "j1"); await sent(f, "j2");
    await replied(f, "j1");
    assert.match(JSON.stringify(f.replies()[0].card), /complete after re-subscribe/);
    f.finish("j2", "second answer"); await replied(f, "j1", "j2");
  });
}

test("H1-R1-I1 reconnect correlates a buffered end event with the missed timeline request", async t => {
  const f = await setup(t);
  f.suppressStream(true);
  await f.emit("j1", "first"); await sent(f, "j1");
  await f.until(async () => (await f.job("j1"))?.dispatch === "sent", "host accepted the missed request");
  f.suppressStream(false);
  f.stream({ type: "subscription_restored" });
  f.setBeforeSend(async key => { if (key === "j2") f.finish("j1", "complete after reconnect"); });
  await f.emitLegacyInterrupt("j2", "second", "j1"); await sent(f, "j2");
  await replied(f, "j1");
  assert.match(JSON.stringify(f.replies()[0].card), /complete after reconnect/);
  f.finish("j2", "second answer"); await replied(f, "j1", "j2");
});

test("H1-R1-M2 receipt order survives a backwards wall clock", async t => {
  const f = await setup(t);
  await f.emit("j1", "first"); await sent(f, "j1");
  await f.until(async () => (await f.job("j1"))?.dispatch === "sent", "first job dispatched");
  f.clock.advance(-60000);
  await f.emit("j2", "second");
  assert.deepEqual(f.keys(), ["j1"]);
  assert.deepEqual((await f.state()).jobs.map(row => row.id), ["j1", "j2"]);
  f.clock.advance(60000);
  f.finish("j1", "first answer"); await replied(f, "j1");
  await f.advanceUntil(() => f.keys().includes("j2"), "second starts in ingress order");
  assert.equal(f.calls[1].behavior, "steer");
  f.finish("j2", "second answer"); await replied(f, "j1", "j2");
});

test("H1-R1-M2 settling an interruption leaves both input jobs unchanged", () => {
  const previous: Job = { id: "j1", chatId, agentId, text: "first", createdAt: "2026-01-01T00:00:00.000Z",
    dispatch: "sent", after: { epoch: "e", seq: 0 }, reply: null, card: null };
  const next: Job = { ...previous, id: "j2", text: "second", interruptOf: "j1", interruptRequested: true };
  const originals = structuredClone([previous, next]);
  const result = settleInterrupt(previous, next, previous.createdAt);
  assert.deepEqual([previous, next], originals);
  assert.deepEqual(result.previous?.supersededBy, { id: "j2", at: previous.createdAt });
  assert.equal(result.next.interruptOf, undefined);
});


test("H2-01 card success suppresses the queued receipt and preserves the reply", async t => {
  const f = await setup(t);
  await f.emit("j1", "", chatId, true);
  await sent(f, "j1");
  await f.until(async () => (await f.job("j1"))?.card?.messageId != null, "status card sent");
  f.finish("j1", "image answer");
  await replied(f, "j1");
  assert.equal(f.lark.sent.filter(row => row.uuid === "media:j1:0").length, 0);
});

test("H2-02 card creation failures send the original receipt once after retries", async t => {
  const f = await setup(t);
  const original = f.lark.send!;
  f.lark.send = req => req.data.uuid === "st:j1"
    ? { body: { code: 99991663, msg: "fixture rejection" } }
    : original(req);
  await f.emit("j1", "", chatId, true);
  await sent(f, "j1");
  await f.until(async () => ((await f.job("j1"))?.card?.attempts ?? 0) >= 1, "first failure");
  assert.equal(f.lark.sent.filter(row => row.uuid === "media:j1:0").length, 0);
  await f.advanceUntil(() => f.lark.sent.some(row => row.uuid === "media:j1:0"), "fallback receipt", 120);
  assert.equal((await f.job("j1"))?.card?.attempts, 3);
  assert.equal(f.lark.sent.filter(row => row.uuid === "media:j1:0").length, 1);
  assert.match(JSON.stringify(f.lark.sent.find(row => row.uuid === "media:j1:0")?.card), /Got your attachment. I’ll handle it shortly./);
});

test("H2-03 completion before retry abandons card without receipt", async t => {
  const f = await setup(t);
  const original = f.lark.send!;
  f.lark.send = req => req.data.uuid === "st:j1"
    ? { body: { code: 99991663, msg: "fixture rejection" } }
    : original(req);
  await f.emit("j1", "", chatId, true);
  await sent(f, "j1");
  await f.until(async () => ((await f.job("j1"))?.card?.attempts ?? 0) >= 1, "first failure");
  f.finish("j1", "completed quickly");
  await replied(f, "j1");
  await f.advanceUntil(async () => (await f.job("j1"))?.card?.closed === true, "abandoned card");
  assert.equal((await f.job("j1"))?.card?.messageId, null);
  assert.equal(f.lark.sent.filter(row => row.uuid === "media:j1:0").length, 0);
});

test("H2-05 interrupted image has its continuation card without queued receipt", async t => {
  const f = await setup(t, { zh: true });
  await f.emit("j1", "", chatId, true);
  await sent(f, "j1");
  await f.until(async () => (await f.job("j1"))?.card?.messageId != null, "first card sent");
  await interrupt(f);
  f.finish("j2", "answer");
  await replied(f, "j2");
  await f.until(async () => (await f.job("j1"))?.card?.closed === true, "continuation card closed");
  assert.ok(f.lark.patched.some(row => JSON.stringify(row.card).includes("已转到下一条继续")));
  assert.equal(f.lark.sent.filter(row => row.uuid === "media:j1:0").length, 0);
});

test("H2-06 invalid attachment still sends its failure reason", async t => {
  const f = await setup(t);
  await f.emit("j1", "", chatId, true, true);
  await f.advanceUntil(() => f.replies().length > 0, "attachment failure reply");
  assert.equal((await f.job("j1"))?.reply?.text, "This type of attachment isn’t supported yet.");
  assert.match(JSON.stringify(f.replies()[0].card), /This type of attachment isn’t supported yet/);
});

test("H2-R1-01 retired attachment is not queued again after restart", async t => {
  const f = await setup(t, { retiredImage: true });
  await f.until(async () => (await f.job("retired-image"))?.card?.closed === true, "old uncreated card closes");
  const job = await f.job("retired-image");
  assert.equal(job?.legacyResult, "accepted");
  assert.equal(job?.card?.messageId, null);
  assert.deepEqual(f.keys(), []);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.lark.sent.filter(row => row.uuid === "media:retired-image:0").length, 0);
  assert.equal(f.lark.sent.filter(row => row.uuid === "st:retired-image").length, 0);
});

for (const stop of [false, true]) {
  test(stop ? "H2-R1-04 stopped image abandons retry without receipt" : "H2-R1-03 superseded image abandons retry without receipt", async t => {
    const f = await setup(t);
    const original = f.lark.send!;
    f.lark.send = req => req.data.uuid === "st:j1"
      ? { body: { code: 99991663, msg: "fixture rejection" } } : original(req);
    await f.emit("j1", "", chatId, true);
    await sent(f, "j1");
    await f.until(async () => (await f.job("j1"))?.card?.attempts === 1, "initial card rejected");
    if (stop) {
      await f.emit("stop", "\u505c\u6b62");
      await f.until(() => f.lark.sent.some(row => row.uuid === "stop:stop:0"), "stop receipt");
      assert.ok((await f.job("j1"))?.stoppedAt);
    } else {
      await f.emitLegacyInterrupt("j2", "continue with this", "j1", false, true);
      await sent(f, "j2");
      await f.until(async () => (await f.job("j1"))?.supersededBy?.id === "j2", "supersession committed");
    }
    await f.advanceUntil(async () => (await f.job("j1"))?.card?.closed === true, "pending card abandoned");
    const card = (await f.job("j1"))?.card;
    assert.equal(card?.messageId, null);
    assert.equal(card?.attempts, 1);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.lark.sent.filter(row => row.uuid === "media:j1:0").length, 0);
  });
}
