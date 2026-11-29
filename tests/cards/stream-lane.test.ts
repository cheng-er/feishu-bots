import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { createStatusLane, type StatusChannel } from "../../server/cards/status-lane.ts";
import type { AgentProgress, CardkitResult, EntityResult, SendResult } from "../../server/core/types.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { en } from "../../shared/i18n/en.ts";
import type { Job, Reply, StatusCard } from "../../shared/state.ts";
import { FakeClock } from "../fakes/fake-clock.ts";

type Call = { method: keyof StatusChannel; args: unknown[]; at: number };
type CardkitMethod = Exclude<keyof StatusChannel, "sendCard" | "patchCard" | "uploadImage">;

function fakeChannel(clock: FakeClock) {
  const calls: Call[] = [];
  const entity: EntityResult[] = [];
  const send: SendResult[] = [];
  const put: (CardkitResult | Promise<CardkitResult>)[] = [];
  const content: CardkitResult[] = [];
  const settings: CardkitResult[] = [];
  let entities = 0;
  let uploaded = 0;
  function record(method: Call["method"], ...args: unknown[]) {
    calls.push({ method, args, at: Date.parse(clock.now()) });
  }
  const channel: StatusChannel = {
    async sendCard(chatId, card, uuid, options) {
      record("sendCard", chatId, card, uuid, options);
      return { kind: "sent", messageId: "json_" + chatId };
    },
    async patchCard(messageId, card) {
      record("patchCard", messageId, card);
      return { kind: "sent", messageId };
    },
    async uploadImage(bytes, name) {
      record("uploadImage", bytes, name);
      return "img_" + ++uploaded;
    },
    async createCardEntity(card) {
      record("createCardEntity", card);
      return entity.shift() ?? { kind: "created", cardId: "card_" + ++entities };
    },
    async sendCardEntity(chatId, cardId, uuid) {
      record("sendCardEntity", chatId, cardId, uuid);
      return send.shift() ?? { kind: "sent", messageId: "entity_" + chatId };
    },
    async updateCardEntity(cardId, card, sequence) {
      record("updateCardEntity", cardId, card, sequence);
      return put.shift() ?? { kind: "ok" };
    },
    async streamCardContent(cardId, elementId, text, sequence) {
      record("streamCardContent", cardId, elementId, text, sequence);
      return content.shift() ?? { kind: "ok" };
    },
    async setCardStreaming(cardId, config, sequence) {
      record("setCardStreaming", cardId, config, sequence);
      return settings.shift() ?? { kind: "ok" };
    },
  };
  return { channel, calls, entity, send, put, content, settings };
}

async function setup(t: TestContext, options: {
  streaming?: true | "default";
  preview?: false;
  missing?: CardkitMethod;
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "feishu-stream-lane-"));
  const store = new StateStore({ root });
  await store.load();
  const clock = new FakeClock();
  const fake = fakeChannel(clock);
  if (options.missing) delete fake.channel[options.missing];
  const phase = new Map<string, AgentProgress["phase"]>();
  const preview = new Map<string, string>();
  let onProgress: (() => void) | undefined;
  let writes = 0;
  const update = store.update.bind(store);
  store.update = mutator => { writes++; return update(mutator); };
  const lane = createStatusLane({
    store, clock, channel: fake.channel, texts: () => en, isActive: () => true, timeZone: "UTC",
    progressOf: id => {
      onProgress?.();
      return { turnFound: true, phase: phase.get(id) ?? "thinking", waiting: false };
    },
    ...(options.streaming === "default" ? {} : { streaming: true }),
    ...(options.preview === false ? {} : { previewOf: (id: string) => preview.get(id) ?? null }),
  });
  t.after(async () => {
    await lane.stop();
    await store.close();
    await rm(root, { recursive: true, force: true });
  });

  const card = (id = "job") => store.get().jobs.find(j => j.id === id)?.card ?? null;
  const calls = () => fake.calls.filter(c => c.method !== "uploadImage");
  const methods = () => calls().map(c => c.method);
  async function add(id = "job", existing: StatusCard | null = null, text = "Question") {
    const job: Job = {
      id, chatId: "chat_" + id, agentId: "agent_" + id, text, createdAt: clock.now(),
      dispatch: "sent", after: { epoch: "fixture", seq: 0 }, reply: null, card: existing,
    };
    await store.update(d => { d.jobs.push(job); });
    lane.kick(id);
  }
  async function until(condition: () => boolean, label: string) {
    const end = performance.now() + 2000;
    while (!condition() && performance.now() < end) { clock.advance(0); await tick(); }
    assert.ok(condition(), label + ": " + methods().join(", "));
    await flush();
  }
  async function flush(ms = 0) {
    clock.advance(ms);
    await tick();
    clock.advance(0);
    await tick();
  }
  async function start(id = "job") {
    await add(id);
    await until(() => !!card(id)?.cardId && !!card(id)?.messageId, "entity sent");
  }
  async function body(text: string, ms = 0, id = "job") {
    preview.set(id, text);
    lane.kick(id);
    await flush(ms);
  }
  async function open(first = "Hello", second = "Hello world") {
    await start();
    await body(first);
    await body(second, 1100);
    assert.deepEqual(methods(), ["createCardEntity", "sendCardEntity", "updateCardEntity", "setCardStreaming", "streamCardContent"]);
  }
  async function finish(outcome: Reply["outcome"], id = "job") {
    await store.update(d => {
      d.jobs.find(j => j.id === id)!.reply = { text: "Formal response", state: "sent", outcome,
        attempts: 0, cardsSent: 1, nextAt: clock.now(), code: null, messageId: "reply" };
    });
    lane.kick(id);
    await flush();
  }
  return { store, clock, fake, lane, card, calls, methods, add, until, flush, start, body, open, finish, phase, preview,
    observeProgress(callback: () => void) { onProgress = callback; },
    get writes() { return writes; } };
}

function elements(card: unknown, id: string): unknown[] {
  if (typeof card !== "object" || card === null) return [];
  const matches: unknown[] = "element_id" in card && card.element_id === id ? [card] : [];
  return matches.concat(Object.values(card).flatMap(value => elements(value, id)));
}

function bodyElement(content: string) {
  return { tag: "markdown", element_id: "body", text_size: "normal", content };
}

const off = { config: { streaming_mode: false } };
const on = { config: { streaming_mode: true, summary: { content: "Working" },
  streaming_config: { print_frequency_ms: { default: 50 }, print_step: { default: 2 }, print_strategy: "fast" } } };
const toolLine = "<text_tag color='blue'>Working on it</text_tag>";
const toolLineUpdated = `${toolLine}\n<font color='grey'>Updated 00:00</font>`;

function sequences(calls: Call[]) {
  return calls.map(c => Number(c.args.at(-1)));
}

function increasing(calls: Call[]) {
  const seq = sequences(calls);
  assert.ok(seq.every((n, i) => Number.isInteger(n) && n > (seq[i - 1] ?? 0)), seq.join(", "));
}

test("F4b4-01 creates and sends an entity without a body", async t => {
  const f = await setup(t);
  await f.start();
  assert.deepEqual(f.methods(), ["createCardEntity", "sendCardEntity"]);
  const [create, send] = f.calls();
  assert.equal(elements(create.args[0], "st").length, 1);
  assert.deepEqual(elements(create.args[0], "body"), []);
  assert.deepEqual(send.args, ["chat_job", "card_1", "st:job"]);
  assert.equal(f.card()?.cardId, "card_1");
  assert.equal(f.card()?.messageId, "entity_chat_job");
});

test("F4b4-02 default and every incomplete channel use the F3 send and patch", async t => {
  for (const missing of [null, "createCardEntity", "sendCardEntity", "updateCardEntity", "streamCardContent", "setCardStreaming"] as const) {
    const f = await setup(t, missing === null ? { streaming: "default" } : { missing });
    await f.add();
    await f.until(() => !!f.card()?.messageId, "JSON sent");
    f.phase.set("job", "tool");
    f.lane.kick("job");
    await f.flush(2000);
    await f.until(() => f.card()?.shown?.kind === "tool", "JSON patched");
    assert.deepEqual(f.methods(), ["sendCard", "patchCard"]);
    assert.deepEqual(f.calls()[0].args.slice(2), ["st:job", { silent: true }]);
    assert.equal(f.card()?.cardId, null);
  }
});

test("F4b4-03 rejected create falls back and disables new entities for one hour", async t => {
  const f = await setup(t);
  const warn = t.mock.method(console, "warn", () => {});
  f.fake.entity.push({ kind: "rejected", code: "FEISHU_99991672" });
  await f.add();
  await f.until(() => !!f.card()?.messageId, "JSON fallback sent");
  assert.deepEqual(f.methods(), ["createCardEntity", "sendCard"]);
  assert.equal(f.calls()[1].args[2], "st:job");
  assert.deepEqual(elements(f.calls()[1].args[1], "st"), []);
  await f.flush(59 * 60_000);
  await f.add("during");
  await f.until(() => !!f.card("during")?.messageId, "JSON sent in cooldown");
  assert.deepEqual(f.methods(), ["createCardEntity", "sendCard", "sendCard"]);
  await f.flush(60_001);
  await f.start("after");
  assert.deepEqual(f.methods().slice(3), ["createCardEntity", "sendCardEntity"]);
  assert.deepEqual(warn.mock.calls.map(c => c.arguments.slice(1)), [["FEISHU_REJECTED", { operation: "statusCard.entity" }]]);
});

test("F4b4-04 rate limit and unknown fall back without disabling entities", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  for (const result of [{ kind: "rate_limited", retryAfterMs: null }, { kind: "unknown" }] as const) {
    const f = await setup(t);
    f.fake.entity.push(result);
    await f.add();
    await f.until(() => !!f.card()?.messageId, "JSON fallback sent");
    await f.start("next");
    assert.deepEqual(f.methods(), ["createCardEntity", "sendCard", "createCardEntity", "sendCardEntity"]);
  }
  assert.deepEqual(warn.mock.calls.map(c => c.arguments.slice(1)), [
    ["FEISHU_RATE_LIMIT", { operation: "statusCard.entity" }],
    ["FEISHU_UNAVAILABLE", { operation: "statusCard.entity" }],
  ]);
});

test("F4b4-05 retries an unknown entity send with the persisted identifiers", async t => {
  const f = await setup(t);
  f.fake.send.push({ kind: "unknown" });
  const sendCardEntity = f.fake.channel.sendCardEntity!;
  f.fake.channel.sendCardEntity = (...args) => {
    assert.equal(f.card()?.cardId, "card_1");
    assert.equal(f.card()?.messageId, null);
    return sendCardEntity(...args);
  };
  await f.add();
  await f.until(() => f.card()?.attempts === 1, "attempt persisted");
  assert.equal(f.card()?.cardId, "card_1");
  assert.equal(f.card()?.messageId, null);
  f.phase.set("job", "tool");
  await f.flush(999);
  assert.deepEqual(f.methods(), ["createCardEntity", "sendCardEntity"]);
  await f.flush(1);
  await f.until(() => !!f.card()?.messageId, "retry sent");
  assert.deepEqual(f.methods(), ["createCardEntity", "sendCardEntity", "sendCardEntity"]);
  assert.deepEqual(f.calls()[1].args, ["chat_job", "card_1", "st:job"]);
  assert.deepEqual(f.calls()[2].args, f.calls()[1].args);
  assert.equal(f.card()?.shown?.kind, "thinking");
  await f.flush(2000);
  await f.until(() => f.card()?.shown?.kind === "tool", "view changed during send retry is now shown");
  assert.deepEqual(f.methods().slice(3), ["updateCardEntity"]);
});

test("F4b4-06 restarts an unconfirmed entity send with the original card", async t => {
  const f = await setup(t);
  await f.add("job", { cardId: "card_9", messageId: null, shown: null, nextAt: f.clock.now(), attempts: 0, closed: false });
  await f.until(() => !!f.card()?.messageId, "restarted send");
  assert.deepEqual(f.fake.calls.map(c => c.method), ["sendCardEntity"]);
  assert.deepEqual(f.calls()[0].args, ["chat_job", "card_9", "st:job"]);
});

test("F4b4-07 puts the first body, then opens streaming and pushes changed text", async t => {
  const f = await setup(t);
  await f.open();
  const [put, settings, content] = f.calls().slice(2);
  assert.deepEqual(elements(put.args[1], "body"), [bodyElement("Hello")]);
  assert.deepEqual(settings.args.slice(0, 2), ["card_1", on]);
  assert.deepEqual(content.args.slice(0, 3), ["card_1", "body", "Hello world"]);
  increasing([put, settings, content]);
});

test("F4b4-08 coalesces ten body changes until the 1000 ms deadline", async t => {
  const f = await setup(t);
  await f.open();
  const before = f.calls().length;
  for (let i = 1; i <= 10; i++) {
    await f.body("change " + i, 90);
    assert.equal(f.calls().length, before);
  }
  await f.flush(100);
  assert.deepEqual(f.methods().slice(before), ["streamCardContent"]);
  assert.deepEqual(f.calls().at(-1)?.args.slice(0, 3), ["card_1", "body", "change 10"]);
});

test("F4b4-09 streams only the status line while streaming is on", async t => {
  const f = await setup(t);
  await f.open();
  f.phase.set("job", "tool");
  f.lane.kick("job");
  await f.flush(1000);
  await f.until(() => f.card()?.shown?.kind === "tool", "tool status persisted");
  assert.deepEqual(f.methods().slice(5), ["streamCardContent"]);
  assert.deepEqual(f.calls().at(-1)?.args.slice(0, 3), ["card_1", "st", toolLineUpdated]);
});

test("F4b4-10 disables streaming before replacing the done card and closes it", async t => {
  const f = await setup(t);
  await f.open();
  await f.flush(1000);
  await f.finish("reply");
  await f.until(() => f.card()?.closed === true, "done card closed");
  const [settings, put] = f.calls().slice(5);
  assert.deepEqual(f.methods().slice(5), ["setCardStreaming", "updateCardEntity"]);
  assert.deepEqual(settings.args.slice(0, 2), ["card_1", off]);
  assert.match(JSON.stringify(put.args[1]), /\*\*Replied\*\*/);
  assert.deepEqual(elements(put.args[1], "body"), []);
  increasing([settings, put]);
  await f.body("ignored", 2000);
  assert.equal(f.calls().length, 7);
});

test("F4b4-11 retains the accepted body only for an interrupted reply", async t => {
  for (const outcome of ["interrupted", "error"] as const) {
    const f = await setup(t);
    await f.start();
    await f.body("partial");
    await f.flush(2000);
    const displayed = f.calls().findLast(call => call.method === "updateCardEntity");
    assert.deepEqual(elements(displayed?.args[1], "body"), [bodyElement("partial")]);
    const offset = f.calls().length;
    await f.finish(outcome);
    await f.until(() => f.card()?.closed === true, "final card closed");
    if (outcome === "interrupted") {
      const finalCalls = f.calls().slice(offset);
      assert.equal(finalCalls.length, 1);
      assert.equal(finalCalls[0].method, "updateCardEntity");
      assert.match(JSON.stringify(finalCalls[0].args[1]), /\*\*Interrupted\*\*/);
      assert.ok(!JSON.stringify(finalCalls[0].args[1]).includes('"tag":"button"'));
      assert.deepEqual(elements(finalCalls[0].args[1], "body"), [bodyElement("partial")]);
    } else {
      assert.equal(f.methods().at(-1), "updateCardEntity");
      const put = f.calls().at(-1)!;
      assert.match(JSON.stringify(put.args[1]), /\*\*Failed\*\*/);
      assert.deepEqual(elements(put.args[1], "body"), []);
    }
  }
});

test("F4b4-12 restarts a writing card by switching off before restoring the body", async t => {
  const f = await setup(t);
  f.phase.set("job", "writing");
  f.preview.set("job", "X");
  await f.add("job", { cardId: "card_9", messageId: "old_msg", shown: { kind: "writing", endedAt: null },
    nextAt: f.clock.now(), attempts: 0, closed: false });
  await f.flush();
  assert.deepEqual(f.methods(), ["setCardStreaming", "updateCardEntity"]);
  assert.deepEqual(f.calls()[0].args.slice(0, 2), ["card_9", off]);
  assert.deepEqual(elements(f.calls()[1].args[1], "body"), [bodyElement("X")]);
  await f.body("XY", 1100);
  assert.deepEqual(f.methods().slice(2), ["setCardStreaming", "streamCardContent"]);
  assert.deepEqual(f.calls()[2].args.slice(0, 2), ["card_9", on]);
  assert.deepEqual(f.calls()[3].args.slice(0, 3), ["card_9", "body", "XY"]);
});

test("F4b4-13 reopens streaming after a 300309 body rejection", async t => {
  const f = await setup(t);
  await f.open();
  f.fake.content.push({ kind: "rejected", code: "FEISHU_300309" });
  await f.body("retry me", 1000);
  assert.deepEqual(f.methods().slice(5), ["streamCardContent"]);
  await f.body("retry me", 1);
  assert.deepEqual(f.methods().slice(6), ["setCardStreaming", "streamCardContent"]);
  assert.deepEqual(f.calls()[6].args.slice(0, 2), ["card_1", on]);
  assert.deepEqual(f.calls()[7].args.slice(0, 3), ["card_1", "body", "retry me"]);
});

test("F4b4-14 advances sequence by at least 1000 after 300317 in the same millisecond", async t => {
  const f = await setup(t);
  await f.start();
  f.fake.put.push({ kind: "rejected", code: "FEISHU_300317" });
  await f.body("first", 100);
  await f.body("first");
  const calls = f.calls().slice(2);
  assert.deepEqual(calls.map(c => c.method), ["updateCardEntity", "updateCardEntity"]);
  const [first, next] = sequences(calls);
  assert.ok(next >= first + 1000);
});

test("F4b4-15 waits 5000 ms after body rate limiting without a retry hint", async t => {
  const f = await setup(t);
  await f.open();
  f.fake.content.push({ kind: "rate_limited", retryAfterMs: null });
  await f.body("limited", 1000);
  assert.deepEqual(f.methods().slice(5), ["streamCardContent"]);
  for (const delay of [1000, 1500, 2499]) {
    await f.body("latest", delay);
    assert.equal(f.calls().length, 6);
  }
  await f.flush(1);
  assert.deepEqual(f.methods().slice(6), ["streamCardContent"]);
  assert.deepEqual(f.calls()[6].args.slice(0, 3), ["card_1", "body", "latest"]);
});

async function brokenBody(t: TestContext, failures: CardkitResult[]) {
  const f = await setup(t);
  await f.open("first", "last accepted");
  f.fake.content.push(...failures);
  for (let i = 0; i < failures.length; i++) await f.body("failed " + i, 1000);
  assert.deepEqual(f.methods().slice(5), failures.map(() => "streamCardContent"));
  const before = f.calls().length;
  await f.body("ignored", 1000);
  assert.equal(f.calls().length, before);
  f.phase.set("job", "tool");
  f.lane.kick("job");
  await f.until(() => f.card()?.shown?.kind === "tool", "status still updates");
  assert.deepEqual(f.methods().slice(before), ["setCardStreaming", "updateCardEntity"]);
  assert.deepEqual(f.calls()[before].args.slice(0, 2), ["card_1", off]);
  assert.deepEqual(elements(f.calls()[before + 1].args[1], "body"), [bodyElement("last accepted")]);
  await f.flush(2000);
  await f.finish("reply");
  await f.until(() => f.card()?.closed === true, "broken body still closes");
  assert.deepEqual(f.methods().slice(before + 2), ["updateCardEntity"]);
  assert.deepEqual(elements(f.calls().at(-1)?.args[1], "body"), []);
}

test("F4b4-16 permanent body rejection stops preview but preserves status updates", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  await brokenBody(t, [{ kind: "rejected", code: "FEISHU_230099" }]);
  assert.deepEqual(warn.mock.calls.map(c => c.arguments.slice(1)), [
    ["FEISHU_REJECTED", { operation: "statusCard.stream" }],
  ]);
});

test("F4b4-17 three consecutive unknown body results stop preview", async t => {
  await brokenBody(t, [{ kind: "unknown" }, { kind: "unknown" }, { kind: "unknown" }]);
});

test("F4b4-18 rejected terminal switch-off retries directly with a put", async t => {
  const f = await setup(t);
  await f.open();
  await f.flush(1000);
  f.fake.settings.push({ kind: "rejected", code: "FEISHU_10002" });
  await f.finish("reply");
  await f.until(() => f.card()?.attempts === 1, "terminal failure persisted");
  assert.deepEqual(f.methods().slice(5), ["setCardStreaming"]);
  assert.equal(f.card()?.closed, false);
  await f.flush(999);
  assert.equal(f.calls().length, 6);
  await f.flush(1);
  await f.until(() => f.card()?.closed === true, "retry closed");
  assert.deepEqual(f.methods().slice(5), ["setCardStreaming", "updateCardEntity"]);
});

test("F4b4-19 absent and null previews keep streaming off", async t => {
  for (const preview of [undefined, false] as const) {
    const f = await setup(t, { preview });
    await f.start();
    f.phase.set("job", "tool");
    f.lane.kick("job");
    await f.flush(2000);
    await f.until(() => f.card()?.shown?.kind === "tool", "status updated without body");
    assert.deepEqual(f.methods(), ["createCardEntity", "sendCardEntity", "updateCardEntity"]);
    assert.deepEqual(elements(f.calls()[2].args[1], "body"), []);
  }
});

test("F4b4-20 caps all three cards and image uploads at five calls per 1000 ms", async t => {
  const f = await setup(t);
  const ids = ["one", "two", "three"];
  for (const id of ids) {
    await f.add(id);
    f.preview.set(id, "first " + id);
  }
  await f.until(() => f.fake.calls.length === 5, "first rate window filled");
  await f.flush(1000);
  await f.until(() => f.fake.calls.length === 10, "three entities sent and initial bodies displayed");
  await f.flush(2000);
  for (const id of ids) {
    f.phase.set(id, "tool");
    f.preview.set(id, "more " + id);
    f.lane.kick(id);
  }
  for (const id of ids) await f.until(() => f.card(id)?.shown?.kind === "tool", "tool status persisted");
  assert.equal(f.fake.calls.length, 13);
  await f.flush(1000);
  await f.until(() => f.fake.calls.length === 18, "second rate window filled");
  await f.flush(1000);
  await f.until(() => f.fake.calls.filter(c => c.method === "streamCardContent" && c.args[1] === "body").length === 3, "all three previews streamed");
  assert.ok(f.fake.calls.some(c => c.method === "uploadImage"));
  for (const call of f.fake.calls) {
    assert.ok(f.fake.calls.filter(c => call.at <= c.at && c.at < call.at + 1000).length <= 5);
  }
});

test("F4b4-21 stop fences a late cardkit result and clears timers", async t => {
  const f = await setup(t);
  await f.start();
  await f.flush(1000);
  await f.start("other");
  await f.flush(1000);
  assert.ok(f.clock.pending > 0);
  const gate = Promise.withResolvers<CardkitResult>();
  f.fake.put.push(gate.promise);
  const before = f.store.get();
  const writes = f.writes;
  try {
    f.phase.set("job", "tool");
    f.lane.kick("job");
    await f.flush();
    assert.deepEqual(f.methods().slice(4), ["updateCardEntity"]);
    const stopped = f.lane.stop();
    gate.resolve({ kind: "ok" });
    await stopped;
    assert.equal(f.clock.pending, 0);
  } finally {
    gate.resolve({ kind: "ok" });
  }
  await f.body("ignored", 2000);
  assert.deepEqual(f.store.get(), before);
  assert.equal(f.writes, writes);
  assert.equal(f.calls().length, 5);
  assert.equal(f.clock.pending, 0);
});

test("F4b4-22 twenty body pushes do not write persistent state", async t => {
  const f = await setup(t);
  await f.open();
  const writes = f.writes;
  const snapshot = f.store.get();
  for (let i = 1; i <= 20; i++) {
    await f.body("preview " + i, 1000);
    assert.deepEqual(f.calls().at(-1)?.args.slice(0, 3), ["card_1", "body", "preview " + i]);
  }
  assert.equal(f.calls().length, 25);
  assert.equal(f.writes, writes);
  assert.deepEqual(f.store.get(), snapshot);
});

test("F4b4-23 exposes agent text and omits the user's original text from channel calls", async t => {
  const f = await setup(t);
  await f.add("job", null, "SECRET-USER-TEXT");
  await f.until(() => !!f.card()?.messageId, "entity sent");
  await f.body("agent says hi");
  assert.deepEqual(f.methods(), ["createCardEntity", "sendCardEntity", "updateCardEntity"]);
  const serialized = JSON.stringify(f.fake.calls.map(c => c.args));
  assert.ok(serialized.includes("agent says hi"));
  assert.ok(!serialized.includes("SECRET-USER-TEXT"));
});

test("F4b4-24 keeps legacy JSON cards on the F3 terminal patch path", async t => {
  const f = await setup(t, { streaming: "default" });
  await f.add("job", { cardId: null, messageId: "old_json", shown: { kind: "thinking", endedAt: null },
    nextAt: f.clock.now(), attempts: 0, closed: false });
  f.preview.set("job", "agent preview");
  await f.finish("reply");
  await f.until(() => f.card()?.closed === true, "legacy JSON card closed");
  assert.deepEqual(f.methods(), ["patchCard"]);
  const [messageId, payload] = f.calls()[0].args;
  assert.equal(messageId, "old_json");
  assert.match(JSON.stringify(payload), /\*\*Replied\*\*/);
  assert.deepEqual(elements(payload, "body"), []);
  assert.equal(f.card()?.cardId, null);
});

test("F4b4-25 retries unknown body results automatically and honors the rate-limit deadline", async t => {
  for (const result of [{ kind: "unknown" }, { kind: "rate_limited", retryAfterMs: 8000 }] as const) {
    const f = await setup(t);
    await f.open();
    f.fake.content.push(result);
    await f.body("retry without a kick", 1000);
    const before = f.calls().length;
    assert.equal(before, 6);
    const failedAt = f.calls()[before - 1].at;
    assert.ok(f.clock.hasTimerAt(failedAt + 1000));
    await f.flush(999);
    assert.equal(f.calls().length, before);
    await f.flush(1);
    if (result.kind === "rate_limited") {
      assert.equal(f.calls().length, before);
      assert.ok(f.clock.hasTimerAt(failedAt + 8000));
      await f.flush(6999);
      assert.equal(f.calls().length, before);
      await f.flush(1);
    }
    const retries = f.calls().slice(before);
    assert.equal(retries.length, 1);
    assert.equal(retries[0].method, "streamCardContent");
    assert.deepEqual(retries[0].args.slice(0, 3), ["card_1", "body", "retry without a kick"]);
    assert.equal(retries[0].at - failedAt, result.kind === "unknown" ? 1000 : 8000);
  }
});

function savedEntity(clock: FakeClock, messageId: string | null = "entity_old"): StatusCard {
  return { cardId: "card_9", messageId, shown: messageId === null ? null : { kind: "thinking", endedAt: null },
    attempts: 0, nextAt: clock.now(), closed: false };
}

test("F4b5-L1 unknown body push keeps the earlier 300 ms status wait", async t => {
  const f = await setup(t);
  await f.open();
  await f.flush(1000);
  const now = Date.parse(f.clock.now());
  await f.store.update(draft => {
    draft.jobs[0].card!.nextAt = new Date(now + 300).toISOString();
  });
  f.fake.content.push({ kind: "unknown" });
  await f.body("third body");
  assert.equal(f.calls().at(-1)?.args[1], "body");
  const before = f.calls().length;

  f.phase.set("job", "tool");
  await f.flush(299);
  assert.equal(f.calls().length, before);
  await f.flush(1);
  const status = f.calls()[before];
  assert.equal(status?.method, "streamCardContent");
  assert.deepEqual(status.args.slice(0, 3), ["card_1", "st", toolLineUpdated]);
  assert.equal(status.at, now + 300);
});

test("F5d2-15 unknown body push shortens a later 5000 ms status wait to 1000 ms", async t => {
  const f = await setup(t);
  await f.open();
  await f.flush(1000);
  const now = Date.parse(f.clock.now());
  await f.store.update(draft => {
    draft.jobs[0].card!.nextAt = new Date(now + 5000).toISOString();
  });
  f.fake.content.push({ kind: "unknown" });
  await f.body("third body");
  assert.equal(f.calls().at(-1)?.args[1], "body");
  const before = f.calls().length;
  assert.ok(f.clock.hasTimerAt(now + 1000));

  await f.flush(999);
  assert.equal(f.calls().length, before);
  await f.flush(1);
  const retry = f.calls()[before];
  assert.equal(retry?.method, "streamCardContent");
  assert.deepEqual(retry.args.slice(0, 3), ["card_1", "body", "third body"]);
  assert.equal(retry.at, now + 1000);
});

test("F4b4-26 syncs the current view once after sending a restored entity", async t => {
  const f = await setup(t, { preview: false });
  f.phase.set("job", "tool");
  await f.add("job", savedEntity(f.clock, null));
  await f.until(() => !!f.card()?.messageId, "restored entity sent");
  assert.deepEqual(f.methods(), ["sendCardEntity"]);
  await f.flush(2000);
  await f.until(() => f.methods().includes("updateCardEntity") && f.card()?.shown?.kind === "tool", "restored entity synchronized");
  assert.deepEqual(f.methods(), ["sendCardEntity", "setCardStreaming", "updateCardEntity"]);
  const [sent, settings, put] = f.calls();
  assert.deepEqual(sent.args, ["chat_job", "card_9", "st:job"]);
  assert.deepEqual(settings.args.slice(0, 2), ["card_9", off]);
  assert.equal(put.args[0], "card_9");
  assert.ok(JSON.stringify(put.args[1]).includes(toolLine));
  await f.flush(2000);
  f.lane.kick("job");
  await f.flush();
  assert.equal(f.calls().length, 3);
});

function callsAtSnapshotChange(f: Awaited<ReturnType<typeof setup>>, change: () => void) {
  let reads = 0;
  const observed: Call[] = [];
  f.observeProgress(() => {
    if (++reads === 2) queueMicrotask(() => {
      observed.push(...f.calls());
      change();
    });
  });
  return observed;
}

test("F4b4-27 creates the entity synchronously after its final recheck", async t => {
  const f = await setup(t, { preview: false });
  const calls = callsAtSnapshotChange(f, () => f.phase.set("job", "tool"));
  await f.start();
  assert.deepEqual(calls.map(c => c.method), ["createCardEntity"]);
  assert.ok(JSON.stringify(calls[0].args[0]).includes("Thinking"));
});

test("F4b4-28 sends a pending entity synchronously after its final recheck", async t => {
  const f = await setup(t, { preview: false });
  const calls = callsAtSnapshotChange(f, () => f.phase.set("job", "tool"));
  await f.add("job", savedEntity(f.clock, null));
  await f.until(() => !!f.card()?.messageId, "pending entity sent");
  assert.deepEqual(calls.map(c => c.method), ["sendCardEntity"]);
  assert.deepEqual(calls[0].args, ["chat_job", "card_9", "st:job"]);
});

test("F4b4-29 patches entity status synchronously after its final recheck", async t => {
  const f = await setup(t, { preview: false });
  await f.start();
  await f.flush(2000);
  const before = f.calls().length;
  const calls = callsAtSnapshotChange(f, () => f.phase.set("job", "writing"));
  f.phase.set("job", "tool");
  f.lane.kick("job");
  await f.until(() => f.card()?.shown?.kind === "tool", "rechecked tool status persisted");
  assert.deepEqual(calls.slice(before).map(c => c.method), ["updateCardEntity"]);
  assert.ok(JSON.stringify(calls[before].args[1]).includes(toolLine));
});

test("F4b4-30 puts body synchronously after its final recheck", async t => {
  const f = await setup(t);
  await f.start();
  const before = f.calls().length;
  const calls = callsAtSnapshotChange(f, () => f.preview.delete("job"));
  await f.body("still available at recheck");
  assert.deepEqual(calls.slice(before).map(c => c.method), ["updateCardEntity"]);
  assert.deepEqual(elements(calls[before].args[1], "body"), [bodyElement("still available at recheck")]);
});

test("F4b4-31 drops a body operation when its kind changes at recheck", async t => {
  const f = await setup(t);
  await f.start();
  let reads = 0;
  f.observeProgress(() => { if (++reads === 2) f.preview.delete("job"); });
  await f.body("gone by recheck");
  assert.ok(reads >= 2);
  assert.deepEqual(f.methods(), ["createCardEntity", "sendCardEntity"]);
});

test("F4b4-32 drops the stale body step when the current status is unsynchronized", async t => {
  const f = await setup(t);
  await f.start();
  let changed = false;
  f.observeProgress(() => {
    if (!changed) queueMicrotask(() => {
      changed = true;
      f.phase.set("job", "tool");
    });
  });
  await f.body("wait for the status to catch up");
  assert.ok(changed);
  assert.deepEqual(f.methods(), ["createCardEntity", "sendCardEntity"]);
  await f.flush(2000);
  await f.until(() => f.card()?.shown?.kind === "tool", "latest status patched first");
  const [patch] = f.calls().slice(2);
  assert.ok(JSON.stringify(patch.args[1]).includes(toolLine));
  assert.deepEqual(elements(patch.args[1], "body"), []);
});

test("F4b4-33 counts entity creation and sending in the shared five-call rate window", async t => {
  const f = await setup(t, { preview: false });
  const start = Date.parse(f.clock.now());
  for (let i = 1; i <= 6; i++) await f.add("job" + i);
  await f.until(() => f.clock.hasTimerAt(start + 1000), "entity calls fill the first rate window");
  assert.deepEqual(f.fake.calls.map(c => c.method), [
    "uploadImage", "createCardEntity", "sendCardEntity", "createCardEntity", "sendCardEntity",
  ]);
});

test("F4b4-34 rejects an exhausted patch sequence and marks the body stream broken", async t => {
  const f = await setup(t);
  const warn = t.mock.method(console, "warn", () => {});
  await f.add("job", savedEntity(f.clock));
  f.phase.set("job", "tool");
  await f.flush(2147483648);
  await f.until(() => f.card()?.attempts === 1, "exhausted sequence counted as a failed patch");
  assert.deepEqual(f.methods(), []);
  assert.equal(f.card()?.shown?.kind, "thinking");
  assert.equal(f.card()?.nextAt, new Date(Date.parse(f.clock.now()) + 1000).toISOString());
  assert.deepEqual(warn.mock.calls.map(c => c.arguments.slice(1)), [
    ["FEISHU_REJECTED", { operation: "statusCard.patch" }],
  ]);
  // Move back into the valid sequence range to isolate the broken flag from sequence exhaustion.
  f.clock.advance(-2147483648);
  f.phase.set("job", "thinking");
  await f.body("no longer streamed");
  assert.deepEqual(f.methods(), []);
});

test("F4b4-35 loads a spinner when an entity fallback becomes active during creation", async t => {
  const f = await setup(t, { preview: false });
  f.fake.entity.push({ kind: "unknown" });
  const create = f.fake.channel.createCardEntity!;
  f.fake.channel.createCardEntity = async card => {
    const result = await create(card);
    await f.store.update(d => { d.jobs = d.jobs.filter(j => j.id !== "ahead"); });
    return result;
  };
  await f.add();
  await f.store.update(d => { d.jobs.unshift({ ...d.jobs[0], id: "ahead" }); });
  await f.until(() => !!f.card()?.messageId, "fallback JSON card sent");
  assert.deepEqual(f.fake.calls.map(c => c.method), ["createCardEntity", "uploadImage", "sendCard"]);
  assert.ok(JSON.stringify(f.fake.calls[2].args[1]).includes('"img_key":"img_1"'));
});
