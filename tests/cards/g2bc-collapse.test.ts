import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as tick, setTimeout as delay } from "node:timers/promises";
import { createStatusLane, type StatusChannel } from "../../server/cards/status-lane.ts";
import type { CardkitResult, EntityResult, SendResult } from "../../server/core/types.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { en } from "../../shared/i18n/en.ts";
import type { CardView, Job, Reply, StatusCard } from "../../shared/state.ts";
import { FakeClock } from "../fakes/fake-clock.ts";

const NOW = "2026-01-01T00:00:00.000Z";

type Call = { method: keyof StatusChannel; args: unknown[] };

function fakeChannel() {
  const calls: Call[] = [];
  const put: CardkitResult[] = [];
  const content: CardkitResult[] = [];
  const settings: CardkitResult[] = [];
  const channel: StatusChannel = {
    async sendCard() { return { kind: "sent", messageId: "json" }; },
    async patchCard(_id, _card) { return { kind: "sent", messageId: "json" }; },
    async uploadImage() { return "img"; },
    async createCardEntity(): Promise<EntityResult> { return { kind: "created", cardId: "card_new" }; },
    async sendCardEntity() { return { kind: "sent", messageId: "entity" }; },
    async updateCardEntity(cardId, card, sequence) {
      calls.push({ method: "updateCardEntity", args: [cardId, card, sequence] });
      return put.shift() ?? { kind: "ok" };
    },
    async streamCardContent(cardId, elementId, text, sequence) {
      calls.push({ method: "streamCardContent", args: [cardId, elementId, text, sequence] });
      return content.shift() ?? { kind: "ok" };
    },
    async setCardStreaming(cardId, config, sequence) {
      calls.push({ method: "setCardStreaming", args: [cardId, config, sequence] });
      return settings.shift() ?? { kind: "ok" };
    },
  };
  return { channel, calls, put, content, settings };
}

const sentReply: Reply = {
  text: "formal", state: "sent", attempts: 1, cardsSent: 1, nextAt: NOW, code: null, messageId: "om_reply", outcome: "reply",
};

const openCard: StatusCard = {
  messageId: "om_card", shown: { kind: "writing", endedAt: null }, attempts: 0, nextAt: NOW, closed: false, cardId: "card_1",
};

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "feishu-g2bc-collapse-"));
  const store = new StateStore({ root });
  await store.load();
  const clock = new FakeClock();
  const fake = fakeChannel();
  const preview = new Map<string, string>();
  const lanes: ReturnType<typeof createStatusLane>[] = [];
  const makeLane = () => {
    const lane = createStatusLane({
      store, clock, channel: fake.channel, texts: () => en, isActive: () => true, timeZone: "UTC",
      progressOf: () => ({ turnFound: true, phase: "writing", waiting: false }),
      streaming: true,
      previewOf: id => preview.get(id) ?? null,
    });
    lanes.push(lane);
    return lane;
  };
  let lane = makeLane();
  t.after(async () => {
    for (const item of lanes) await item.stop();
    await store.close();
    await rm(root, { recursive: true, force: true });
  });
  const saved = (id = "job") => store.get().jobs.find(job => job.id === id);
  const add = async (job: Job) => {
    await store.update(draft => { draft.jobs.push(job); });
    lane.kick(job.id);
  };
  const flush = async (ms = 0) => {
    clock.advance(ms);
    for (let i = 0; i < 10; i++) await tick();
    clock.advance(0);
    for (let i = 0; i < 10; i++) await tick();
    await delay(2);
    await store.drain();
  };
  const run = async (rounds = 20) => {
    for (let i = 0; i < rounds; i++) await flush(5000);
  };
  const advanceUntil = async (condition: () => boolean) => {
    const deadline = performance.now() + 5000;
    while (!condition() && performance.now() < deadline) await flush(5000);
  };
  const updates = () => fake.calls.filter(call => call.method === "updateCardEntity").length;
  const streamed = () => fake.calls.filter(call => call.method === "streamCardContent");
  return {
    store, clock, fake, preview, saved, add, flush, run, advanceUntil, updates, streamed,
    get lane() { return lane; },
    async restartLane() { await lane.stop(); lane = makeLane(); },
  };
}

function job(patch: Partial<Job> = {}): Job {
  return {
    id: "job", chatId: "chat", agentId: "agent", text: "go", createdAt: NOW,
    dispatch: "sent", after: { epoch: "e", seq: 1 }, reply: sentReply, card: { ...openCard }, ...patch,
  };
}

test("R4 collapse failures stop at the ordinary card failure limit and abandon collapse", async t => {
  const f = await setup(t);
  f.preview.set("job", "partial preview");
  f.fake.put.push(...Array.from({ length: 10 }, () => ({ kind: "rejected" as const, code: "FEISHU_500" })));
  await f.add(job());
  await f.advanceUntil(() => f.saved()?.previewCollapseState === "abandoned");
  const saved = f.saved()!;
  assert.ok(f.updates() <= 3, `collapse updates ${f.updates()} exceed the 3-failure budget`);
  assert.equal((saved as { previewCollapseState?: string }).previewCollapseState, "abandoned");
});

test("V4 a failed collapse marker write replays the idempotent PATCH and settles", async t => {
  const f = await setup(t);
  f.preview.set("job", "partial preview");
  const original = f.store.update.bind(f.store);
  let rejected = false;
  f.store.update = mutator => {
    if (!rejected && mutator.toString().includes("previewCollapsed")) {
      rejected = true;
      return Promise.reject(new Error("disk"));
    }
    return original(mutator);
  };
  await f.add(job());
  await f.run();
  assert.equal(f.updates(), 2, "unknown marker outcome is resolved by replaying the idempotent update");
  const [first, replay] = f.fake.calls.filter(call => call.method === "updateCardEntity");
  assert.deepEqual(replay.args.slice(0, 2), first.args.slice(0, 2), "replay keeps the target and rendered collapse payload");
  await f.flush(10_000);
  await f.restartLane();
  f.lane.kick("job");
  await f.run();
  assert.equal(f.updates(), 2, "a confirmed collapse must not be patched again");
});

test("R5 recovery for a stopped card with no in-memory preview only updates the status field", async t => {
  const f = await setup(t);
  await f.add(job({ stoppedAt: NOW, reply: null, card: { ...openCard } }));
  await f.run();
  assert.equal(f.updates(), 0, "terminal recovery must not full-overwrite the card and delete the preview");
  const calls = f.streamed();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args[1], "st");
  assert.match(String(calls[0].args[2]), /Stopped/);
  assert.equal(f.saved()?.card?.shown?.kind, "cancelled");
});

test("R5 recovery for a failed send with no in-memory preview preserves the preview", async t => {
  const failed: Reply = { ...sentReply, state: "failed", code: "SEND_UNCERTAIN", cardsSent: 0, messageId: null };
  const f = await setup(t);
  await f.add(job({ reply: failed, card: { ...openCard, shown: { kind: "writing", endedAt: null } } }));
  await f.run();
  assert.equal(f.updates(), 0);
  const calls = f.streamed();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args[1], "st");
  assert.match(String(calls[0].args[2]), /Failed/);
  assert.equal(f.saved()?.card?.shown?.kind, "failed");
});

test("R3b a stopped+replied card is corrected to stopped with a partial status update", async t => {
  const f = await setup(t);
  await f.add(job({ stoppedAt: NOW, reply: sentReply, card: { ...openCard } }));
  await f.run();
  assert.equal(f.updates(), 0, "the combined state must not enter the collapse branch");
  assert.equal(f.streamed().length, 1);
  assert.match(String(f.streamed()[0].args[2]), /Stopped/);
  assert.equal(f.saved()?.card?.shown?.kind, "cancelled");
});

test("V3 collapse 429s consume three attempts then preserve the preview", async t => {
  const f = await setup(t);
  f.fake.put.push(...Array.from({ length: 10 }, () => ({ kind: "rate_limited" as const, retryAfterMs: 5000 })));
  await f.add(job());
  await f.run(30);
  assert.equal(f.updates(), 3);
  assert.equal(f.saved()?.previewCollapseState, "abandoned");
  assert.notEqual(f.saved()?.previewCollapsed, true);
});

test("W3 collapse requires a durable reservation before a full update", async t => {
  const f = await setup(t);
  const original = f.store.update.bind(f.store);
  let blockReservation = true;
  f.store.update = mutate => original(draft => {
    const before = draft.jobs[0]?.previewCollapseAttempts;
    mutate(draft);
    if (blockReservation && draft.jobs[0]?.previewCollapseAttempts !== before) throw new Error("disk full");
  });
  await f.add(job());
  await f.run();
  assert.equal(f.updates(), 0, "a collapse without durable quota must never reach CardKit");
  assert.equal(f.saved()?.previewCollapseAttempts, undefined);
  blockReservation = false;
  await f.run();
  assert.equal(f.updates(), 1);
  assert.equal(f.saved()?.previewCollapsed, true);
});

test("W3 a rejected collapse settlement rolls back card state and failure count together", async t => {
  const f = await setup(t);
  const original = f.store.update.bind(f.store);
  f.store.update = mutate => original(draft => {
    const before = draft.jobs[0]?.previewCollapseFailures;
    mutate(draft);
    if (draft.jobs[0]?.previewCollapseFailures !== before) throw new Error("disk full");
  });
  f.fake.put.push(...Array.from({ length: 10 }, () => ({ kind: "rate_limited" as const, retryAfterMs: 5000 })));
  await f.add(job({ card: { ...openCard, closed: true } }));
  await f.run();
  assert.equal(f.saved()?.card?.nextAt, NOW, "the failed transaction must also roll back the card cooldown");
  assert.equal(f.saved()?.previewCollapseFailures, undefined);
});

test("W3 repeated restarts after 429 settlement failures cannot refill the wire budget", async t => {
  const f = await setup(t);
  const original = f.store.update.bind(f.store);
  f.store.update = mutate => original(draft => {
    const before = draft.jobs[0]?.previewCollapseFailures;
    mutate(draft);
    if (draft.jobs[0]?.previewCollapseFailures !== before) throw new Error("disk full");
  });
  f.fake.put.push(...Array.from({ length: 10 }, () => ({ kind: "rate_limited" as const, retryAfterMs: 5000 })));
  await f.add(job({ card: { ...openCard, closed: true } }));
  await f.run();
  for (let restart = 0; restart < 3; restart++) {
    await f.restartLane();
    await f.store.load();
    f.lane.kick("job");
    await f.run();
  }
  assert.equal(f.updates(), 3, "a missing settlement must not refund a reserved request");
  assert.equal(f.saved()?.previewCollapseState, "abandoned");
  assert.notEqual(f.saved()?.previewCollapsed, true);
});

test("V4 uncertain collapse is actually replayed for open and closed cards", async t => {
  for (const closed of [false, true]) {
    const f = await setup(t);
    await f.add(job({ previewCollapseState: "attempting", card: { ...openCard, closed } }));
    await f.advanceUntil(() => f.saved()?.previewCollapsed === true);
    assert.equal(f.updates(), 1, `replay for closed=${closed}`);
    assert.equal(f.saved()?.previewCollapsed, true);
  }
});

for (const terminal of ["sent", "stopped"] as const) {
  test(`V5 ordinary patch waits for image then routes ${terminal} terminal state`, async t => {
    const f = await setup(t);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    f.fake.channel.uploadImage = async () => { entered.resolve(); await release.promise; return "img"; };
    await f.add(job({ reply: null, card: { ...openCard, shown: { kind: "thinking", endedAt: null } } }));
    await f.flush();
    await entered.promise;
    await f.store.update(draft => {
      if (terminal === "sent") draft.jobs[0].reply = sentReply;
      else draft.jobs[0].stoppedAt = NOW;
    });
    release.resolve();
    await f.run();
    assert.equal(f.updates(), terminal === "sent" ? 1 : 0);
    if (terminal === "stopped") assert.equal(f.streamed().filter(call => call.args[1] === "st").length, 1);
    else assert.equal(f.saved()?.previewCollapsed, true);
  });
}
