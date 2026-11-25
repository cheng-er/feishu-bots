import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { gInputFingerprint } from "../../../shared/g-common.ts";
import type { GCapabilitiesV1 } from "../../../shared/g-common.ts";
import type { GEventConsumer, GEventDelivery, GNoticeData } from "../../../shared/g-events.ts";
import type { Binding } from "../../../shared/state.ts";
import { createNoticeManager, type NoticeManager, type NoticeSessionSnapshot } from "../../../server/notices/manager.ts";
import {
  claimEventFile,
  ensureEventInbox,
  eventProcessingDir,
  listEventFiles,
  NoticeStore,
  readEventFile,
} from "../../../server/store/event-inbox.ts";
import { FakeClock } from "../../fakes/fake-clock.ts";

const fsPromises = createRequire(import.meta.url)("node:fs/promises");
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
  roleSlots: [{ slotId: "assistant", agentId: assistant.agentId, displayName: "Assistant", allowFollow: true }],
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

type Sent = { chatId: string; card: { body: { elements: { content: string }[] } }; uuid: string };
type SendOutcome = { kind: "sent"; messageId: string } | { kind: "rate_limited"; retryAfterMs: number | null } |
  { kind: "rejected"; code: string } | { kind: "unknown" };

function gate() {
  let release!: () => void;
  return { wait: new Promise<void>(resolve => { release = resolve; }), release: () => release() };
}

async function until(condition: () => boolean | Promise<boolean>, label: string, advance = () => {}) {
  for (let index = 0; index < 500; index++) {
    if (await condition()) return;
    advance();
    await delay(5);
  }
  assert.fail(label);
}

async function eventFile(home: string, name: string, value: unknown, raw = false) {
  await mkdir(join(home, "events"), { recursive: true });
  await writeFile(join(home, "events", name), raw ? value as string : JSON.stringify(value));
}

const event = (patch: Record<string, unknown> = {}) => ({
  producerId: "scheduler", eventId: "e-1", type: "notice", version: 1,
  expiresAt: "2026-01-01T01:00:00.000Z", destinationAlias: "reminder",
  payload: { text: "Synthetic reminder" }, ...patch,
});

function harness(t: TestContext, options: {
  consumers?: readonly GEventConsumer[];
  resolveSlot?: (slotId: string) => ReturnType<NonNullable<Parameters<typeof createNoticeManager>[0]["resolveSlot"]>>;
  declaration?: () => GCapabilitiesV1 | null;
  outcomes?: SendOutcome[];
  hold?: boolean;
  guarded?: boolean;
  seed?: (data: GNoticeData) => void;
} = {}) {
  const clock = new FakeClock();
  const sent: Sent[] = [];
  let outcomeIndex = 0;
  let idCounter = 0;
  const waiters: (() => void)[] = [];
  let home = "";
  const source = {
    async sendCard(chatId: string, card: Sent["card"], uuid: string): Promise<SendOutcome> {
      sent.push({ chatId, card, uuid });
      if (options.hold) await new Promise<void>(resolve => waiters.push(resolve));
      const configured = options.outcomes;
      if (configured && configured.length > 0) return configured[Math.min(outcomeIndex++, configured.length - 1)];
      return { kind: "sent", messageId: "om_" + sent.length };
    },
    ...(options.guarded ? {
      async sendF7Card(chatId: string, card: Sent["card"], uuid: string, beforePost: () => boolean) {
        if (!beforePost()) return { kind: "cancelled_before_post" as const };
        sent.push({ chatId, card, uuid });
        const configured = options.outcomes;
        const result = configured && configured.length > 0
          ? configured[Math.min(outcomeIndex++, configured.length - 1)]
          : { kind: "sent" as const, messageId: "om_" + sent.length };
        return { kind: "dispatched" as const, result };
      },
    } : {}),
  };
  const sessions = { kind: "ready" as const, appId, generation: 1, source, bindings: [question, assistant] };
  const readSession = (): NoticeSessionSnapshot =>
    sessions.kind === "ready" ? { ...sessions, bindings: sessions.bindings.map(row => ({ ...row })) } : sessions;
  async function makeManager(targetHome: string, overrides: Partial<Parameters<typeof createNoticeManager>[0]> = {}) {
    const store = new NoticeStore({ root: targetHome });
    const manager = createNoticeManager({
      root: targetHome, clock, store, readSession,
      random: () => (++idCounter).toString(16).padStart(32, "0"),
      consumers: options.consumers ?? [],
      resolveSlot: options.resolveSlot,
      declaration: options.declaration ?? (() => declaration),
      pollMs: 5000,
      ...overrides,
    });
    await manager.ready();
    await manager.resume();
    return { manager, store };
  }
  return {
    clock, sent, sessions, source,
    get home() { return home; },
    async setup() {
      home = await mkdtemp(join(tmpdir(), "feishu-g6-rework-"));
      if (options.seed) {
        const store = new NoticeStore({ root: home });
        await store.load();
        await store.update(data => { options.seed!(data); });
        await store.close();
      }
      const created = await makeManager(home);
      t.after(async () => {
        for (const wake of waiters.splice(0)) wake();
        await created.manager.close();
        await rm(home, { recursive: true, force: true });
      });
      return { ...created, home };
    },
    makeManager,
    release() { for (const wake of waiters.splice(0)) wake(); },
  };
}

test("G6-R01 a junction swapped in before cleanup never lets the plugin delete an outside file", async t => {
  const f = harness(t);
  const { manager, store, home } = await f.setup();
  const inbox = join(home, "events");
  const outside = join(home, "synthetic-outside");
  await mkdir(outside);
  await writeFile(join(outside, "same.json"), "synthetic sibling sentinel");
  await eventFile(home, "same.json", event());
  const update = store.update.bind(store);
  let swapped = false;
  t.mock.method(store, "update", async (fn: Parameters<NoticeStore["update"]>[0]) => {
    if (!swapped) {
      swapped = true;
      await rename(inbox, join(home, "retired-inbox"));
      await symlink(outside, inbox, "junction");
    }
    return update(fn);
  });
  try {
    await manager.scan();
    await delay(20);
    assert.deepEqual(await readdir(outside), ["same.json"], "outside file must survive");
    assert.deepEqual(await listEventFiles(home), [], "a junction inbox is not listed");
    assert.equal(await readEventFile(home, "same.json"), null, "a junction inbox is not read");
  } finally {
    await unlink(inbox).catch(() => {});
  }
});

test("G6-R01 a new file replacing the inbox name during processing survives cleanup", async t => {
  const f = harness(t);
  const { manager, store, home } = await f.setup();
  await eventFile(home, "same.json", event({ payload: { text: "old body" } }));
  const update = store.update.bind(store);
  let replaced = false;
  t.mock.method(store, "update", async (fn: Parameters<NoticeStore["update"]>[0]) => {
    if (!replaced) {
      replaced = true;
      await writeFile(join(home, "events", "same.json"),
        JSON.stringify(event({ eventId: "new", payload: { text: "new body" } })));
    }
    return update(fn);
  });
  await manager.scan();
  await until(() => f.sent.some(row => row.uuid.startsWith("g6:")), "old body delivered");
  assert.deepEqual(await readdir(join(home, "events")), ["same.json"], "replacement stays for a later scan");
  const replacement = JSON.parse(await readFile(join(home, "events", "same.json"), "utf8"));
  assert.equal(replacement.eventId, "new");
});

test("G6-R02 a binding and App swap while the send intent commits prevents the POST", async t => {
  const f = harness(t);
  const { manager, store } = await f.setup();
  const claimed = gate(), release = gate();
  const update = store.update.bind(store);
  let intercepted = false;
  t.mock.method(store, "update", async (fn: Parameters<NoticeStore["update"]>[0]) => {
    const value = await update(fn);
    if (!intercepted && value.items.some(row => row.status === "sending")) {
      intercepted = true;
      claimed.release();
      await release.wait;
    }
    return value;
  });
  const work = manager.submitTool({
    agentId: question.agentId, background: false, input: { requestId: requestId(50), text: "old generation" },
  });
  await claimed.wait;
  f.sessions.appId = "cli_other";
  f.sessions.generation++;
  f.sessions.bindings = [assistant];
  release.release();
  await work;
  await until(() => store.get().items.length === 0, "old generation settled");
  assert.equal(f.sent.length, 0);
});

test("G6-R02 the guarded channel rejects the POST in the same segment when the binding changed", async t => {
  const f = harness(t, { guarded: true });
  const { manager, store } = await f.setup();
  const claimed = gate(), release = gate();
  const update = store.update.bind(store);
  let intercepted = false;
  t.mock.method(store, "update", async (fn: Parameters<NoticeStore["update"]>[0]) => {
    const value = await update(fn);
    if (!intercepted && value.items.some(row => row.status === "sending")) {
      intercepted = true;
      claimed.release();
      await release.wait;
    }
    return value;
  });
  const work = manager.submitTool({
    agentId: question.agentId, background: false, input: { requestId: requestId(51), text: "guarded" },
  });
  await claimed.wait;
  f.sessions.bindings = [{ ...question, boundAt: "2026-01-01T00:00:01.000Z" }];
  release.release();
  await work;
  await until(() => store.get().items.length === 0, "guarded request settled");
  assert.equal(f.sent.length, 0, "guarded wire must not POST");
});

test("G6-R01 a claimed file is read from the processing directory and a replaced claim is not deleted", async t => {
  const f = harness(t);
  const { home } = await f.setup();
  await ensureEventInbox(home);
  await eventFile(home, "same.json", event());
  const claimed = await claimEventFile(home, "same.json", () => "a".repeat(32));
  assert.ok(claimed);
  assert.deepEqual(await readdir(join(home, "events")), []);
  assert.deepEqual(await readdir(eventProcessingDir(home)), ["same.json." + "a".repeat(32) + ".claim"]);
  assert.ok(claimed!.bytes.length > 0);
  const originalLstat = fsPromises.lstat;
  const spy = t.mock.method(fsPromises, "lstat", async (...args: Parameters<typeof fsPromises.lstat>) => {
    const stat = await originalLstat(...args);
    if (args[0] === claimed!.path) {
      return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { ino: stat.ino + 1n });
    }
    return stat;
  });
  syncBuiltinESMExports();
  try {
    assert.equal(await claimed!.remove(), false, "a different inode is not deleted");
    assert.equal(await readFile(claimed!.path, "utf8"), JSON.stringify(event()));
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(await claimed!.remove(), true);
  await claimed!.release();
});

test("G6-R02 a session swap during event handoff prevents the G4 consumer call", async t => {
  const seen: GEventDelivery[] = [];
  const consumer: GEventConsumer = {
    type: "card-update", payload: z.object({ key: z.string() }).strict(),
    consume: delivery => { seen.push(delivery); },
  };
  const f = harness(t, { consumers: [consumer] });
  const { manager, store, home } = await f.setup();
  const entered = gate(), unblock = gate();
  const update = store.update.bind(store);
  let gated = false;
  t.mock.method(store, "update", async (fn: Parameters<NoticeStore["update"]>[0]) => {
    const result = await update(fn);
    if (!gated) {
      gated = true;
      entered.release();
      await unblock.wait;
    }
    return result;
  });
  await eventFile(home, "handoff.json", event({ type: "card-update", destinationAlias: "card-sync", payload: { key: "item" } }));
  const scan = manager.scan();
  await entered.wait;
  await manager.suspend();
  f.sessions.generation++;
  f.sessions.appId = "cli_next";
  unblock.release();
  await scan;
  assert.equal(seen.length, 0);
});

test("G6-R03 cancellation while waiting for the tool transaction leaves nothing queued", async t => {
  const f = harness(t);
  const { manager, store } = await f.setup();
  const entered = gate(), unblock = gate();
  const update = store.update.bind(store);
  t.mock.method(store, "update", async (fn: Parameters<NoticeStore["update"]>[0]) => {
    entered.release();
    await unblock.wait;
    return update(fn);
  });
  const controller = new AbortController();
  const work = manager.submitTool({
    agentId: question.agentId, background: false, input: { requestId: requestId(40), text: "cancel" },
    signal: controller.signal,
  });
  await entered.wait;
  controller.abort();
  unblock.release();
  const result = await work;
  assert.deepEqual([result.status, f.sent.length, store.get().requests.length], ["rejected", 0, 0]);
});

test("G6-R03 aborting at the final asynchronous inbox EOF returns null", async t => {
  const f = harness(t);
  const { home } = await f.setup();
  await eventFile(home, "eof.json", event());
  const filename = join(home, "events", "eof.json");
  const originalOpen = fsPromises.open;
  const controller = new AbortController();
  const openMock = t.mock.method(fsPromises, "open", async (...args: Parameters<typeof fsPromises.open>) => {
    const handle = await originalOpen(...args);
    if (args[0] === filename) {
      const read = handle.read.bind(handle);
      handle.read = async (...readArgs: Parameters<typeof handle.read>) => {
        const result = await read(...readArgs);
        if (result.bytesRead === 0) controller.abort();
        return result;
      };
    }
    return handle;
  });
  syncBuiltinESMExports();
  try {
    assert.equal(await readEventFile(home, "eof.json", controller.signal), null);
  } finally {
    openMock.mock.restore();
    syncBuiltinESMExports();
  }
});

test("G6-R04 an event notice that expires or loses its producer before retry is not posted twice", async t => {
  const counts: number[] = [];
  for (const variant of ["expiry", "revoke"] as const) {
    let active: GCapabilitiesV1 = declaration;
    const f = harness(t, {
      declaration: () => active,
      outcomes: [{ kind: "rate_limited", retryAfterMs: 1000 }, { kind: "sent", messageId: "example" }],
    });
    const { manager, store, home } = await f.setup();
    await eventFile(home, variant + ".json", event({
      expiresAt: variant === "expiry" ? "2026-01-01T00:00:00.500Z" : "2026-01-01T01:00:00.000Z",
    }));
    await manager.scan();
    await until(() => store.get().items.some(row => row.attempts === 1), "scheduled retry");
    if (variant === "revoke") {
      await manager.close();
      active = { ...declaration, producers: [] };
      const restarted = await f.makeManager(home, { declaration: () => active });
      try {
        f.clock.advance(1100);
        restarted.manager.kick();
        await until(() => restarted.manager.counts().items === 0, "retry after reload");
      } finally {
        await restarted.manager.close();
      }
    } else {
      f.clock.advance(1100);
      await until(() => store.get().items.length === 0, "retry after expiry");
    }
    counts.push(f.sent.length);
  }
  assert.deepEqual(counts, [1, 1]);
});

test("G6-R05 live event IDs stay remembered at capacity and overflow is left for a later scan", async t => {
  const f = harness(t);
  const { manager, store, home } = await f.setup();
  await eventFile(home, "original.json", event({ eventId: "old" }));
  await manager.scan();
  await until(() => f.sent.length === 1 && store.get().items.length === 0, "original settled");
  await manager.suspend();
  await store.update(data => {
    data.events.push(...Array.from({ length: 1998 }, (_, i) => JSON.stringify([appId, "scheduler", "fill" + i])) as never[]);
  });
  await manager.resume();
  await eventFile(home, "rollover.json", event({ eventId: "evicts-old" }));
  await manager.scan();
  await until(() => f.sent.length === 2 && store.get().items.length === 0, "rollover settled");
  await manager.close();
  const restarted = await f.makeManager(home);
  try {
    await eventFile(home, "replay.json", event({ eventId: "old" }));
    await restarted.manager.scan();
    await delay(20);
    assert.equal(f.sent.length, 2, "live event ID must not be forgotten");
    await eventFile(home, "overflow.json", event({ eventId: "overflow", payload: { text: "overflow" } }));
    await restarted.manager.scan();
    await delay(20);
    assert.equal(f.sent.length, 2, "full journal rejects the new event");
    assert.deepEqual(await readdir(join(home, "events")), ["overflow.json"], "rejected event stays for a later scan");
  } finally {
    await restarted.manager.close();
  }
});

test("G6-R05 tool results stay replayable across request-table rollover and restart", async t => {
  const f = harness(t);
  const { manager, store, home } = await f.setup();
  await manager.submitTool({ agentId: question.agentId, background: false,
    input: { requestId: requestId(190), text: "original" } });
  await until(() => f.sent.length === 1 && store.get().items.length === 0, "original confirmed");
  await store.update(data => {
    const original = data.requests[0];
    data.requests.push(...Array.from({ length: 499 }, (_, i) => ({ ...original, requestId: requestId(500 + i) })));
  });
  await manager.submitTool({ agentId: question.agentId, background: false,
    input: { requestId: requestId(191), text: "rollover" } });
  await until(() => f.sent.length === 2 && store.get().items.length === 0, "rollover confirmed");
  await manager.close();
  const restarted = await f.makeManager(home);
  try {
    const replay = await restarted.manager.submitTool({
      agentId: question.agentId, background: false, input: { requestId: requestId(190), text: "original" },
    });
    assert.deepEqual(replay, { status: "confirmed" });
    assert.equal(f.sent.length, 2);
  } finally {
    await restarted.manager.close();
  }
});

test("G6-R06 a failed first event commit leaves the file and replays exactly once", async t => {
  const f = harness(t);
  const { manager, store, home } = await f.setup();
  const update = store.update.bind(store);
  let writes = 0;
  t.mock.method(store, "update", (fn: Parameters<NoticeStore["update"]>[0]) =>
    ++writes === 2 ? Promise.reject(new Error("synthetic persistence failure")) : update(fn));
  await eventFile(home, "first.json", event({ eventId: "persist-gap" }));
  await manager.scan();
  await manager.close();
  const restarted = await f.makeManager(home);
  try {
    await eventFile(home, "replay.json", event({ eventId: "persist-gap" }));
    await restarted.manager.scan();
    await until(() => f.sent.length === 1 && restarted.manager.counts().items === 0, "replayed event");
    assert.equal(f.sent.length, 1);
  } finally {
    await restarted.manager.close();
  }
});

test("G6-R06 a throwing consumer leaves the event for retry instead of writing a terminal key", async t => {
  let calls = 0;
  const consumer: GEventConsumer = {
    type: "card-update", payload: z.object({ key: z.string() }).strict(),
    consume: () => { calls++; if (calls === 1) throw new Error("synthetic consumer failure"); },
  };
  const f = harness(t, { consumers: [consumer] });
  const { manager, home } = await f.setup();
  await eventFile(home, "consume.json", event({ type: "card-update", destinationAlias: "card-sync", payload: { key: "item" } }));
  await manager.scan();
  assert.equal(calls, 1);
  assert.deepEqual(await readdir(join(home, "events")), ["consume.json"], "retryable file returns to the inbox");
  await manager.scan();
  assert.equal(calls, 2, "a retryable consumer failure is redelivered");
});

test("G6-R07 an effective slot incumbent may differ from the declared original", async t => {
  const changed = structuredClone(declaration);
  changed.roleSlots[0].allowFollow = true;
  let binding: Binding = { ...assistant };
  const received: GEventDelivery[] = [];
  const f = harness(t, {
    declaration: () => changed,
    resolveSlot: () => ({ bindingId: "assistant", ...scopeOf(binding) }),
    consumers: [{
      type: "role-follow",
      payload: z.object({ slotId: z.string(), previousAgentId: z.string(), newAgentId: z.string(),
        revision: z.number().int() }).strict(),
      consume: delivery => { received.push(delivery); },
    }],
  });
  const { manager, home } = await f.setup();
  for (const [index, agent] of ["agent-next", "agent-final"].entries()) {
    const previous = binding;
    await eventFile(home, "follow.json", event({
      eventId: "role-" + index, type: "role-follow", destinationAlias: "role-follow",
      payload: { slotId: "assistant", previousAgentId: previous.agentId, newAgentId: agent, revision: index + 1 },
    }));
    await manager.scan();
    binding = { ...binding, agentId: agent, boundAt: "2026-01-01T00:00:0" + (index + 1) + ".000Z" };
    f.sessions.bindings = [question, binding];
  }
  await eventFile(home, "notice.json", event({ eventId: "slot-notice", destinationAlias: "assistant-reminder" }));
  await manager.scan();
  await until(() => manager.counts().items === 0, "slot notice disposition");
  assert.deepEqual([received.length, f.sent.length], [2, 1]);
});

test("G6-R08 an event eviction marks the dropped tool request rejected", async t => {
  const f = harness(t, { hold: true });
  const { manager, store, home } = await f.setup();
  t.after(() => f.release());
  const oldId = requestId(70);
  await store.update(data => {
    data.seq = 200;
    data.items = Array.from({ length: 200 }, (_, i) => ({
      id: (i + 1000).toString(16).padStart(32, "0"), appId, ...scopeOf(question),
      origin: i === 0 ? "tool" as const : "event" as const, originId: i === 0 ? oldId : "e" + i,
      text: "pending", status: "pending" as const, attempts: 0, seq: i + 1,
      nextAt: "2026-01-01T00:05:00.000Z", createdAt: boundAt,
    }));
    data.requests.push({
      appId, ...scopeOf(question), requestId: oldId,
      fingerprint: gInputFingerprint("notify", { requestId: oldId, text: "pending" },
        text => createHash("sha256").update(text).digest("hex")),
      result: "queued", code: null, retryAfterMs: null,
    });
  });
  await eventFile(home, "incoming.json", event({ payload: { text: "incoming" } }));
  await manager.scan();
  await until(() => f.sent.length === 1, "new event starts");
  const replay = await manager.submitTool({ agentId: question.agentId, background: false,
    input: { requestId: oldId, text: "pending" } });
  f.release();
  assert.deepEqual(replay, { status: "rejected", code: "G_BUSY", retryAfterMs: null });
});

test("G6-R09 close returns within its shutdown budget while a POST is still hanging", async t => {
  const f = harness(t, { hold: true });
  const { manager, store } = await f.setup();
  await manager.submitTool({ agentId: question.agentId, background: false,
    input: { requestId: requestId(120), text: "hung POST" } });
  await until(() => f.sent.length === 1, "POST hanging");
  const closing = manager.close();
  let early = false;
  try {
    early = await Promise.race([closing.then(() => true), delay(120, false)]);
  } finally {
    f.release();
    await closing;
  }
  assert.equal(early, true);
  assert.ok(store.get().items.every(row => row.status === "sending" || row.status === "pending"));
});

test("G6-R10 inbox listing materializes only one batch instead of the whole directory", async t => {
  const f = harness(t);
  const { home } = await f.setup();
  const inbox = join(home, "events");
  for (let index = 0; index < 205; index++) await writeFile(join(inbox, String(index).padStart(3, "0") + ".json"), "{}");
  let materialized = 0;
  const originalReaddir = fsPromises.readdir;
  const spy = t.mock.method(fsPromises, "readdir", async (...args: Parameters<typeof fsPromises.readdir>) => {
    const entries = await originalReaddir(...args);
    if (args[0] === inbox) materialized = entries.length;
    return entries;
  });
  syncBuiltinESMExports();
  try {
    assert.equal((await listEventFiles(home)).length, 100);
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
  }
  assert.ok(materialized <= 100, "listing must not allocate all 205 names (got " + materialized + ")");
});

test("G6-R11 an extreme finite retry-after is clamped and never leaves a sending intent", async t => {
  const f = harness(t, { outcomes: [{ kind: "rate_limited", retryAfterMs: 1e100 }] });
  const { manager, store } = await f.setup();
  const warn = t.mock.method(console, "warn", () => {});
  await manager.submitTool({ agentId: question.agentId, background: false,
    input: { requestId: requestId(210), text: "extreme retry" } });
  await until(() => warn.mock.calls.some(call => call.arguments[2]?.operation === "notices.retry") ||
    store.get().items.some(row => row.status === "pending" && row.attempts === 1), "retry scheduled");
  assert.notEqual(store.get().items[0]?.status, "sending");
  assert.ok(Number.isFinite(Date.parse(store.get().items[0]?.nextAt ?? "")), "persisted retry time is usable");
});

test("G6-R12 claim write failures are diagnosed and bounded", async t => {
  const f = harness(t);
  const { manager, store } = await f.setup();
  const warn = t.mock.method(console, "warn", () => {});
  const update = store.update.bind(store);
  let writes = 0;
  t.mock.method(store, "update", (fn: Parameters<NoticeStore["update"]>[0]) => {
    writes++;
    return writes >= 2 && writes <= 5 ? Promise.reject(new Error("synthetic disk failure")) : update(fn);
  });
  await manager.submitTool({ agentId: question.agentId, background: false,
    input: { requestId: requestId(170), text: "claim retry" } });
  await until(() => store.get().items.length === 0, "claim eventually succeeds");
  assert.ok(warn.mock.calls.length > 0, "claim I/O failures must be diagnosed");
  assert.ok(writes <= 12, "claim retries must be bounded");
});

test("G6-R13 a legal long escaped event ID is deduplicated and delivered", async t => {
  const maxApp = "cli_" + "a".repeat(60);
  const f = harness(t, { declaration: () => ({ ...declaration, appId: maxApp }) });
  f.sessions.appId = maxApp;
  const { manager, home } = await f.setup();
  const longId = "\\".repeat(128);
  await eventFile(home, "size.json", event({ eventId: longId }));
  await manager.scan();
  await until(() => manager.counts().items === 0, "escaped ID disposition");
  assert.equal(f.sent.length, 1);
});

test("G6-R14 tool visibility follows the current App and binding generation", async t => {
  const f = harness(t);
  const { manager } = await f.setup();
  f.sessions.bindings = [{ ...question, chatId: "chat-other", ownerOpenId: "owner-other" }];
  const wrongGroup = manager.approved(question.agentId);
  f.sessions.bindings = [question, assistant];
  f.sessions.appId = "cli_other";
  const wrongApp = manager.approved(question.agentId);
  assert.deepEqual([wrongGroup, wrongApp], [false, false]);
});

test("G6-R15 a close failure keeps the original inbox read error", async t => {
  const f = harness(t);
  const { home } = await f.setup();
  await eventFile(home, "error.json", event());
  const filename = join(home, "events", "error.json");
  const originalOpen = fsPromises.open;
  const openMock = t.mock.method(fsPromises, "open", async (...args: Parameters<typeof fsPromises.open>) => {
    const handle = await originalOpen(...args);
    if (args[0] === filename) {
      const close = handle.close.bind(handle);
      handle.read = async () => { throw new Error("ORIGINAL_SYNTHETIC_READ"); };
      handle.close = async () => { await close(); throw new Error("SECONDARY_SYNTHETIC_CLOSE"); };
    }
    return handle;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(readEventFile(home, "error.json"), (error: Error) =>
      error.message === "ORIGINAL_SYNTHETIC_READ");
  } finally {
    openMock.mock.restore();
    syncBuiltinESMExports();
  }
});
