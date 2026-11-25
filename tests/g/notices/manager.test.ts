import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import {
  G_EVENT_INBOX_DIR,
  type GEventConsumer,
  type GEventDelivery,
  type GNoticeData,
} from "../../../shared/g-events.ts";
import type { GCapabilitiesV1 } from "../../../shared/g-common.ts";
import type { Binding } from "../../../shared/state.ts";
import { NoticeStore } from "../../../server/store/event-inbox.ts";
import { createNoticeManager, type NoticeSessionSnapshot } from "../../../server/notices/manager.ts";
import { FakeClock } from "../../fakes/fake-clock.ts";

const appId = "cli_example";
const boundAt = "2026-01-01T00:00:00.000Z";
const owner = "owner-example";
const question = { agentId: "agent-q", chatId: "chat-q", boundAt, ownerOpenId: owner } satisfies Binding;
const assistant = { agentId: "agent-a", chatId: "chat-a", boundAt, ownerOpenId: owner } satisfies Binding;
const requestId = (index: number) => "10000000-0000-4000-8000-" + String(index).padStart(12, "0");
const scopeOf = (binding: Binding) => ({ agentId: binding.agentId, chatId: binding.chatId, boundAt: binding.boundAt });

const declaration: GCapabilitiesV1 = {
  version: 1,
  appId,
  bindings: [
    { bindingId: "question", agentId: question.agentId, chatId: question.chatId, boundAt },
    { bindingId: "assistant", agentId: assistant.agentId, chatId: assistant.chatId, boundAt },
  ],
  roleSlots: [{ slotId: "assistant", agentId: assistant.agentId, displayName: "Assistant", allowFollow: false }],
  capabilities: [{ bindingId: "question", capability: "notify" }],
  routes: [],
  producers: [{
    producerId: "scheduler",
    destinations: [
      { destinationAlias: "reminder", type: "notice", target: { bindingId: "question" } },
      { destinationAlias: "assistant-reminder", type: "notice", target: { slotId: "assistant" } },
      { destinationAlias: "card-sync", type: "card-update", target: { bindingId: "question" } },
      { destinationAlias: "role-follow", type: "role-follow", target: { slotId: "assistant" } },
    ],
  }],
};

type Sent = { chatId: string; card: Record<string, unknown>; uuid: string };
type SendOutcome = { kind: "sent"; messageId: string } | { kind: "rate_limited"; retryAfterMs: number | null } |
  { kind: "rejected"; code: string } | { kind: "unknown" };

async function makeHome(t: TestContext) {
  return await mkdtemp(join(tmpdir(), "feishu-g6-manager-"));
}

async function seedStore(home: string, mutate: (data: GNoticeData) => void) {
  const store = new NoticeStore({ root: home });
  await store.load();
  await store.update(mutate);
  await store.close();
}

function harness(t: TestContext, options: {
  consumers?: readonly GEventConsumer[];
  resolveSlot?: (slotId: string) => { bindingId: string | null; agentId: string; chatId: string; boundAt: string } | null;
  declaration?: () => GCapabilitiesV1 | null;
  outcomes?: SendOutcome[];
  throwValue?: unknown;
  hold?: boolean;
  seed?: (data: GNoticeData) => void;
} = {}) {
  const clock = new FakeClock();
  const sent: Sent[] = [];
  let outcomeIndex = 0;
  let idCounter = 0;
  const waiters: (() => void)[] = [];
  let home = "";
  const source = {
    async sendCard(chatId: string, card: Record<string, unknown>, uuid: string): Promise<SendOutcome> {
      sent.push({ chatId, card, uuid });
      if ("throwValue" in options) throw options.throwValue;
      if (options.hold) await new Promise<void>(resolve => waiters.push(resolve));
      const configured = options.outcomes;
      if (configured && configured.length > 0) return configured[Math.min(outcomeIndex++, configured.length - 1)];
      return { kind: "sent", messageId: "om_" + sent.length };
    },
  };
  const sessions = { kind: "ready" as const, appId, generation: 1, source, bindings: [question, assistant] };
  const readSession = (): NoticeSessionSnapshot =>
    sessions.kind === "ready" ? { ...sessions, bindings: sessions.bindings.map(row => ({ ...row })) } : sessions;
  return {
    clock, sent, sessions,
    async setup() {
      home = await makeHome(t);
      if (options.seed) await seedStore(home, options.seed);
      const store = new NoticeStore({ root: home });
      const manager = createNoticeManager({
        root: home, clock, store, readSession,
        random: () => (++idCounter).toString(16).padStart(32, "0"),
        consumers: options.consumers ?? [],
        resolveSlot: options.resolveSlot,
        declaration: options.declaration ?? (() => declaration),
        pollMs: 5000,
      });
      await manager.ready();
      await manager.resume();
      t.after(async () => {
        await manager.close();
        await rm(home, { recursive: true, force: true });
      });
      return { manager, store, home };
    },
    release() {
      for (const wake of waiters.splice(0)) wake();
    },
  };
}

async function until(condition: () => boolean | Promise<boolean>, label: string, advance = () => {}) {
  for (let index = 0; index < 400; index++) {
    if (await condition()) return;
    advance();
    await delay(5);
  }
  assert.fail(label);
}

async function eventFile(home: string, name: string, event: unknown) {
  await mkdir(join(home, G_EVENT_INBOX_DIR), { recursive: true });
  await writeFile(join(home, G_EVENT_INBOX_DIR, name), typeof event === "string" ? event : JSON.stringify(event));
}

const event = (patch: Record<string, unknown> = {}) => ({
  producerId: "scheduler", eventId: "e-1", type: "notice", version: 1,
  expiresAt: "2026-01-01T01:00:00.000Z", destinationAlias: "reminder",
  payload: { text: "Synthetic reminder" }, ...patch,
});

test("G6-03a/b/c events are validated against the declaration, expiry and duplicate IDs before one send", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  const f = harness(t);
  const { manager, store, home } = await f.setup();
  await eventFile(home, "a-valid.json", event());
  await eventFile(home, "b-duplicate.json", event({ payload: { text: "Duplicate body" } }));
  await eventFile(home, "c-expired.json", event({ eventId: "e-expired", expiresAt: "2025-12-31T23:59:59.000Z" }));
  await eventFile(home, "c-equal.json", event({ eventId: "e-equal", expiresAt: "2026-01-01T00:00:00.000Z" }));
  await eventFile(home, "d-producer.json", event({ eventId: "e-producer", producerId: "unknown" }));
  await eventFile(home, "e-shape.json", event({ eventId: "e-shape", payload: { text: "x", chatId: "manual" } }));
  await eventFile(home, "f-broken.json", "{broken");
  await manager.scan();
  await until(() => store.get().items.length === 0 && f.sent.length >= 1, "valid events settled");
  await delay(20);
  assert.equal(f.sent.length, 1, "duplicate event ID must not send twice");
  assert.equal(f.sent[0].chatId, "chat-q");
  assert.deepEqual(JSON.parse(JSON.stringify(f.sent[0].card)), {
    schema: "2.0", config: { update_multi: true },
    body: { elements: [{ tag: "markdown", content: "Synthetic reminder" }] },
  });
  assert.match(f.sent[0].uuid, /^g6:[a-f0-9]{40}$/);
  const codes = warn.mock.calls.map(call => call.arguments[1]);
  assert.ok(codes.includes("G_INVALID_DATA"));
  for (const call of warn.mock.calls) {
    assert.equal(JSON.stringify(call.arguments).includes("Synthetic reminder"), false);
    assert.equal(JSON.stringify(call.arguments).includes("Duplicate body"), false);
  }
  assert.deepEqual(await readdir(join(home, G_EVENT_INBOX_DIR)), []);
});

test("G6-03d card and role-follow events reach their own ports once and never the notice queue", async t => {
  const deliveries: GEventDelivery[] = [];
  const consumer = (type: string): GEventConsumer => ({
    type,
    payload: z.object({ key: z.string().max(64), version: z.number().int().positive() }).strict(),
    consume(delivery) { deliveries.push(delivery as GEventDelivery); },
  });
  const f = harness(t, { consumers: [consumer("card-update"), consumer("role-follow")] });
  const { manager, home } = await f.setup();
  const card = {
    producerId: "scheduler", eventId: "card-1", type: "card-update", version: 1,
    expiresAt: "2026-01-01T01:00:00.000Z", destinationAlias: "card-sync",
    payload: { key: "roadmap", version: 2 },
  };
  const follow = {
    producerId: "scheduler", eventId: "follow-1", type: "role-follow", version: 3,
    expiresAt: "2026-01-01T01:00:00.000Z", destinationAlias: "role-follow",
    payload: { key: "assistant", version: 4 },
  };
  await eventFile(home, "card.json", card);
  await eventFile(home, "card-copy.json", card);
  await eventFile(home, "follow.json", follow);
  await manager.scan();
  assert.equal(deliveries.length, 2);
  assert.deepEqual(deliveries.map(row => row.type), ["card-update", "role-follow"]);
  assert.deepEqual(JSON.parse(JSON.stringify(deliveries[0])), {
    appId, producerId: "scheduler", eventId: "card-1", type: "card-update", version: 1,
    expiresAt: "2026-01-01T01:00:00.000Z", receivedAt: "2026-01-01T00:00:00.000Z",
    destinationAlias: "card-sync", target: { kind: "binding", bindingId: "question" },
    binding: { bindingId: "question", agentId: "agent-q", chatId: "chat-q", boundAt },
    session: { appId, generation: 1 },
    payload: { key: "roadmap", version: 2 },
  });
  assert.deepEqual(JSON.parse(JSON.stringify(deliveries[1].target)), { kind: "slot", slotId: "assistant" });
  assert.equal(deliveries[1].binding, null);
  assert.equal(f.sent.length, 0);
});

test("G6-03e a slot destination resolves through the injected port and rejects when the slot is unknown", async t => {
  let resolved: { bindingId: string | null; agentId: string; chatId: string; boundAt: string } | null = null;
  const f = harness(t, { resolveSlot: () => resolved });
  const { manager, home } = await f.setup();
  const slotEvent = event({ eventId: "slot-1", destinationAlias: "assistant-reminder", payload: { text: "Slot" } });
  await eventFile(home, "slot-a.json", slotEvent);
  await manager.scan();
  assert.equal(f.sent.length, 0);
  resolved = { bindingId: null, agentId: "agent-a", chatId: "chat-a", boundAt };
  await eventFile(home, "slot-b.json", event({ ...slotEvent, eventId: "slot-2" }));
  await manager.scan();
  await until(() => f.sent.length === 1, "resolved slot notice");
  assert.equal(f.sent[0].chatId, "chat-a");
});

test("G6-04a manager bounds each binding at 200 pending items and evicts the oldest with a diagnostic", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  const f = harness(t, { hold: true });
  const { manager, store } = await f.setup();
  for (let index = 0; index < 200; index++) {
    assert.deepEqual(await manager.submitTool({
      agentId: question.agentId, background: false,
      input: { requestId: requestId(index), text: "Notice " + index },
    }), { status: "queued" });
  }
  await until(() => store.get().items.some(row => row.status === "sending"), "first notice in flight");
  const oldest = store.get().items.filter(row => row.status === "pending").sort((a, b) => a.seq - b.seq)[0];
  assert.deepEqual(await manager.submitTool({
    agentId: question.agentId, background: false,
    input: { requestId: requestId(200), text: "Notice 200" },
  }), { status: "queued" });
  const after = store.get().items;
  assert.equal(after.length, 200);
  assert.equal(after.some(row => row.id === oldest.id), false);
  assert.equal(after.some(row => row.originId === requestId(200)), true);
  const dropped = store.get().requests.find(row => row.requestId === oldest.originId)!;
  assert.equal(dropped.result, "rejected");
  assert.equal(dropped.code, "G_BUSY");
  assert.ok(warn.mock.calls.some(call => call.arguments[1] === "G_BUSY" && call.arguments[2]?.operation === "notices.evict"));
  f.release();
});

test("G6-05a rate limits retry within budget, definitive rejections stop and unknown results settle uncertain", async t => {
  const limitedThenSent = harness(t, {
    outcomes: [
      { kind: "rate_limited", retryAfterMs: 1000 },
      { kind: "rate_limited", retryAfterMs: 1000 },
      { kind: "sent", messageId: "om_ok" },
    ],
  });
  const first = await limitedThenSent.setup();
  assert.deepEqual(await first.manager.submitTool({
    agentId: question.agentId, background: false, input: { requestId: requestId(1), text: "Retry me" },
  }), { status: "queued" });
  await until(() => limitedThenSent.sent.length === 1, "first limited attempt");
  limitedThenSent.clock.advance(1000);
  await until(() => limitedThenSent.sent.length === 2, "second limited attempt");
  limitedThenSent.clock.advance(1000);
  await until(() => first.store.get().requests[0]?.result === "confirmed", "confirmed after retries");
  assert.equal(limitedThenSent.sent.length, 3);
  assert.equal(first.store.get().items.length, 0);

  const rejected = harness(t, { outcomes: [{ kind: "rejected", code: "FEISHU_99991" }] });
  const second = await rejected.setup();
  await second.manager.submitTool({
    agentId: question.agentId, background: false, input: { requestId: requestId(2), text: "Reject me" },
  });
  await until(() => second.store.get().requests[0]?.result === "rejected", "definitive rejection");
  assert.equal(rejected.sent.length, 1);
  assert.equal(second.store.get().requests[0].code, "FEISHU_REJECTED");

  const unknown = harness(t, { outcomes: [{ kind: "unknown" }] });
  const third = await unknown.setup();
  await third.manager.submitTool({
    agentId: question.agentId, background: false, input: { requestId: requestId(3), text: "Unknown result" },
  });
  await until(() => third.store.get().requests[0]?.result === "uncertain", "unknown result");
  assert.equal(unknown.sent.length, 1);
  assert.equal(third.store.get().requests[0].code, "SEND_UNCERTAIN");

  const exhausted = harness(t, { outcomes: [{ kind: "rate_limited", retryAfterMs: 1000 }] });
  const fourth = await exhausted.setup();
  await fourth.manager.submitTool({
    agentId: question.agentId, background: false, input: { requestId: requestId(4), text: "Always limited" },
  });
  await until(() => exhausted.sent.length === 1, "first limited");
  exhausted.clock.advance(1000);
  await until(() => exhausted.sent.length === 2, "second limited");
  exhausted.clock.advance(1000);
  await until(() => fourth.store.get().requests[0]?.result === "rejected", "rate limit budget exhausted");
  assert.equal(exhausted.sent.length, 3);
  assert.equal(fourth.store.get().requests[0].code, "FEISHU_RATE_LIMIT");
  assert.equal(fourth.store.get().items.length, 0);
});

test("G6-05d non-Error channel throws settle uncertain with one POST and no retry", async t => {
  for (const [index, throwValue] of [undefined, null, "boom", 42].entries()) {
    const f = harness(t, { throwValue });
    const { manager, store } = await f.setup();
    await manager.submitTool({
      agentId: question.agentId, background: false,
      input: { requestId: requestId(70 + index), text: "Throw " + index },
    });
    await until(() => store.get().requests[0]?.result === "uncertain", "throw settles uncertain");
    assert.equal(f.sent.length, 1, String(throwValue));
    assert.equal(store.get().requests[0].code, "SEND_UNCERTAIN");
    assert.equal(store.get().items.length, 0);
  }
});

test("G6-05h a rebind during a rate-limit wait ends in one honest rejection instead of a retry", async t => {
  const f = harness(t, { outcomes: [{ kind: "rate_limited", retryAfterMs: 1000 }] });
  const { manager, store } = await f.setup();
  await manager.submitTool({
    agentId: question.agentId, background: false, input: { requestId: requestId(80), text: "Rebind later" },
  });
  await until(() => f.sent.length === 1, "first limited attempt");
  f.sessions.bindings = [{ ...question, boundAt: "2026-01-01T00:00:01.000Z" }];
  f.clock.advance(1000);
  await until(() => store.get().requests[0]?.result === "rejected", "retry rejected after rebind");
  assert.equal(store.get().requests[0].code, "G_NOT_AUTHORIZED");
  assert.equal(f.sent.length, 1);
  assert.equal(store.get().items.length, 0);
});

test("G6-05i a session that stops during the POST settles uncertain instead of being resent", async t => {
  const f = harness(t, { hold: true });
  const { manager, store } = await f.setup();
  await manager.submitTool({
    agentId: question.agentId, background: false, input: { requestId: requestId(90), text: "Stop during POST" },
  });
  await until(() => store.get().items.some(row => row.status === "sending"), "notice claimed");
  f.sessions.kind = "stopped";
  f.release();
  await until(() => store.get().requests[0]?.result === "uncertain", "in-flight result reconciled");
  assert.equal(store.get().requests[0].code, "SEND_UNCERTAIN");
  assert.equal(f.sent.length, 1);
  assert.equal(store.get().items.length, 0);
});

test("G6-05c a stored in-flight notice becomes uncertain after restart and pending work resumes without duplicates", async t => {
  const clock = new FakeClock();
  const home = await makeHome(t);
  await seedStore(home, data => {
    data.seq = 2;
    data.items.push({
      id: "1".repeat(32), appId, ...scopeOf(question), origin: "tool", originId: requestId(10),
      text: "Was sending", status: "sending", attempts: 1, seq: 1,
      nextAt: "2026-01-01T00:00:00.000Z", createdAt: "2026-01-01T00:00:00.000Z",
    }, {
      id: "2".repeat(32), appId, ...scopeOf(question), origin: "tool", originId: requestId(11),
      text: "Still queued", status: "pending", attempts: 0, seq: 2,
      nextAt: "2026-01-01T00:00:00.000Z", createdAt: "2026-01-01T00:00:00.000Z",
    });
    data.requests.push({
      appId, ...scopeOf(question), requestId: requestId(10), fingerprint: "a".repeat(64),
      result: "queued", code: null, retryAfterMs: null,
    }, {
      appId, ...scopeOf(question), requestId: requestId(11), fingerprint: "b".repeat(64),
      result: "queued", code: null, retryAfterMs: null,
    });
  });
  const store = new NoticeStore({ root: home });
  const sent: Sent[] = [];
  const manager = createNoticeManager({
    root: home, clock, store,
    readSession: () => ({
      kind: "ready", appId, generation: 2, bindings: [question],
      source: { async sendCard(chatId, card, uuid) {
        sent.push({ chatId, card, uuid });
        return { kind: "sent", messageId: "om_" + sent.length };
      } },
    }),
    declaration: () => declaration,
    pollMs: 5000,
  });
  await manager.ready();
  await manager.resume();
  t.after(async () => {
    await manager.close();
    await rm(home, { recursive: true, force: true });
  });
  await until(() => sent.length === 1 && store.get().items.length === 0, "pending notice resumes");
  assert.equal(sent[0].chatId, "chat-q");
  const data = store.get();
  assert.equal(data.items.length, 0);
  assert.equal(data.requests.find(row => row.requestId === requestId(10))!.result, "uncertain");
  assert.equal(data.requests.find(row => row.requestId === requestId(10))!.code, "SEND_UNCERTAIN");
  assert.equal(data.requests.find(row => row.requestId === requestId(11))!.result, "confirmed");
  assert.equal(sent.length, 1);
  await manager.close();
});

test("G6-05e/f rebinding, unbinding and switching the app drop old notices without a POST", async t => {
  const cases = [
    { label: "rebind", binding: { ...question, boundAt: "2026-01-01T00:00:01.000Z" }, app: appId },
    { label: "unbind", binding: null, app: appId },
    { label: "app", binding: question, app: "cli_other" },
  ] as const;
  for (const [index, stamp] of cases.entries()) {
    const clock = new FakeClock();
    const home = await makeHome(t);
    await seedStore(home, data => {
      data.seq = 1;
      data.items.push({
        id: String(index + 1).repeat(32), appId, ...scopeOf(question), origin: "tool", originId: requestId(20),
        text: "Old notice", status: "pending", attempts: 0, seq: 1,
        nextAt: "2026-01-01T00:00:00.000Z", createdAt: "2026-01-01T00:00:00.000Z",
      });
      data.requests.push({
        appId, ...scopeOf(question), requestId: requestId(20), fingerprint: "c".repeat(64),
        result: "queued", code: null, retryAfterMs: null,
      });
    });
    let sent = 0;
    const store = new NoticeStore({ root: home });
    const manager = createNoticeManager({
      root: home, clock, store,
      readSession: () => ({
        kind: "ready", appId: stamp.app, generation: 1,
        bindings: stamp.binding ? [stamp.binding] : [],
        source: { async sendCard() { sent++; return { kind: "sent", messageId: "om" }; } },
      }),
      declaration: () => declaration,
      pollMs: 5000,
    });
    await manager.ready();
    await manager.resume();
    t.after(async () => {
      await manager.close();
      await rm(home, { recursive: true, force: true });
    });
    await until(() => store.get().items.length === 0, stamp.label + " notice dropped");
    assert.equal(sent, 0, stamp.label);
    assert.equal(store.get().requests[0].result, "rejected", stamp.label);
    assert.equal(store.get().requests[0].code, "G_NOT_AUTHORIZED", stamp.label);
    await manager.close();
  }
});

test("G6-05g an old-app notice stays unsent even after the declaration is reinstalled for the new app", async t => {
  const clock = new FakeClock();
  const home = await makeHome(t);
  await seedStore(home, data => {
    data.seq = 1;
    data.items.push({
      id: "7".repeat(32), appId: "cli_old", ...scopeOf(question), origin: "tool", originId: requestId(60),
      text: "Old app notice", status: "pending", attempts: 0, seq: 1,
      nextAt: "2026-01-01T00:00:00.000Z", createdAt: "2026-01-01T00:00:00.000Z",
    });
    data.requests.push({
      appId: "cli_old", ...scopeOf(question), requestId: requestId(60), fingerprint: "e".repeat(64),
      result: "queued", code: null, retryAfterMs: null,
    });
  });
  let sent = 0;
  const store = new NoticeStore({ root: home });
  const manager = createNoticeManager({
    root: home, clock, store,
    readSession: () => ({
      kind: "ready", appId: "cli_new", generation: 1, bindings: [question],
      source: { async sendCard() { sent++; return { kind: "sent", messageId: "om" }; } },
    }),
    declaration: () => ({ ...declaration, appId: "cli_new" }),
    pollMs: 5000,
  });
  await manager.ready();
  await manager.resume();
  t.after(async () => {
    await manager.close();
    await rm(home, { recursive: true, force: true });
  });
  await until(() => store.get().items.length === 0, "old app notice dropped");
  assert.equal(sent, 0);
  assert.equal(store.get().requests[0].result, "rejected");
  assert.equal(store.get().requests[0].code, "G_NOT_AUTHORIZED");
});

test("G6-06a/b tool authorization, background refusal and request replay stay scoped to the binding", async t => {
  const f = harness(t);
  const { manager, store } = await f.setup();
  const base = { agentId: question.agentId, background: false, input: { requestId: requestId(30), text: "Scoped" } };
  assert.deepEqual(await manager.submitTool(base), { status: "queued" });
  assert.deepEqual(await manager.submitTool(base), { status: "queued" });
  await until(() => store.get().requests[0]?.result === "confirmed", "first notice sent");
  assert.equal(f.sent.length, 1);
  assert.deepEqual(await manager.submitTool(base), { status: "confirmed" });
  assert.deepEqual(await manager.submitTool({
    ...base, input: { requestId: requestId(30), text: "Changed" },
  }), { status: "rejected", code: "G_REQUEST_CONFLICT", retryAfterMs: null });
  assert.equal(f.sent.length, 1);

  for (const [call, code] of [
    [{ ...base, agentId: "agent-unknown", input: { requestId: requestId(31), text: "x" } }, "G_NOT_AUTHORIZED"],
    [{ ...base, background: true, input: { requestId: requestId(32), text: "x" } }, "G_NOT_AUTHORIZED"],
  ] as const) {
    assert.deepEqual(await manager.submitTool(call), { status: "rejected", code, retryAfterMs: null });
  }
  assert.equal(f.sent.length, 1);
});

test("G6-05b a stored notice waits while the session is unavailable and resumes once it is ready", async t => {
  const clock = new FakeClock();
  const home = await makeHome(t);
  await seedStore(home, data => {
    data.seq = 1;
    data.items.push({
      id: "5".repeat(32), appId, ...scopeOf(question), origin: "tool", originId: requestId(50),
      text: "Wait for the socket", status: "pending", attempts: 0, seq: 1,
      nextAt: "2026-01-01T00:00:00.000Z", createdAt: "2026-01-01T00:00:00.000Z",
    });
    data.requests.push({
      appId, ...scopeOf(question), requestId: requestId(50), fingerprint: "d".repeat(64),
      result: "queued", code: null, retryAfterMs: null,
    });
  });
  const session: { kind: string; appId: string; generation: number; source: unknown; bindings: Binding[] } = {
    kind: "unavailable", appId, generation: 1, source: null, bindings: [],
  };
  let sent = 0;
  const store = new NoticeStore({ root: home });
  const manager = createNoticeManager({
    root: home, clock, store,
    readSession: () => session.kind === "ready"
      ? { kind: "ready", appId, generation: 1, bindings: [question],
        source: { async sendCard() { sent++; return { kind: "sent", messageId: "om" }; } } }
      : { kind: "unavailable" },
    declaration: () => declaration,
    pollMs: 5000,
  });
  await manager.ready();
  await manager.resume();
  t.after(async () => {
    await manager.close();
    await rm(home, { recursive: true, force: true });
  });
  await delay(20);
  assert.equal(sent, 0);
  assert.equal(store.get().items.length, 1);
  session.kind = "ready";
  manager.kick();
  await until(() => store.get().requests[0]?.result === "confirmed", "queued notice sent after reconnect");
  assert.equal(sent, 1);
  await manager.close();
});
