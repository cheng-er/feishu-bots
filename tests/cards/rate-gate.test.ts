import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { createRateLimiter } from "../../server/cards/rate-gate.ts";
import { createStatusLane } from "../../server/cards/status-lane.ts";
import { createJob } from "../../server/core/jobs.ts";
import type { StateStore } from "../../server/store/state-store.ts";
import { en } from "../../shared/i18n/en.ts";
import type { PluginState } from "../../shared/state.ts";
import { FakeClock } from "../fakes/fake-clock.ts";

test("F5d1-01 sixth call waits until the 1000ms boundary", async () => {
  const clock = new FakeClock();
  const limiter = createRateLimiter(clock);
  const signal = new AbortController().signal;
  for (let call = 0; call < 5; call++) {
    await limiter.waitForSlot(signal);
    limiter.record();
  }

  let released = false;
  const sixth = limiter.waitForSlot(signal).then(() => { released = true; });
  clock.advance(999);
  await tick();
  assert.equal(released, false);
  clock.advance(1);
  await sixth;
  assert.equal(released, true);
});

test("F5d1-02 waiting alone leaves all slots available", async () => {
  const clock = new FakeClock();
  const limiter = createRateLimiter(clock);
  const signal = new AbortController().signal;
  for (let call = 0; call < 10; call++) {
    await limiter.waitForSlot(signal);
  }
  assert.equal(clock.pending, 0);
});

test("F5d1-03 an inactive lane returns even when the window is full", async () => {
  const clock = new FakeClock();
  const limiter = createRateLimiter(clock);
  const signal = new AbortController().signal;
  for (let call = 0; call < 5; call++) limiter.record();

  await limiter.waitForSlot(signal, () => false);
  assert.equal(clock.pending, 0);
});

test("F5d1-04 a full window preserves deadline cancellation behavior", async () => {
  const clock = new FakeClock();
  const limiter = createRateLimiter(clock);
  for (let call = 0; call < 5; call++) limiter.record();

  const controller = new AbortController();
  const waiting = limiter.waitForSlot(controller.signal);
  assert.equal(clock.pending, 1);
  controller.abort();
  await assert.rejects(waiting, { code: "STOPPED" });
  assert.equal(clock.pending, 0);

  const reason = new Error("already aborted");
  await assert.rejects(limiter.waitForSlot(AbortSignal.abort(reason)), error => error === reason);
  assert.equal(clock.pending, 0);
});

test("F5d1-05 gate waits consume slots from the limiter", async () => {
  const clock = new FakeClock();
  const limiter = createRateLimiter(clock);
  const gate = limiter.gate();
  const signal = new AbortController().signal;
  for (let call = 0; call < 5; call++) await gate.wait(signal);

  const sixth = limiter.waitForSlot(signal);
  assert.equal(clock.pending, 1);
  clock.advance(1000);
  await sixth;
});

test("F5d1-06 status card waits for slots used by the shared gate", async t => {
  const clock = new FakeClock();
  const limiter = createRateLimiter(clock);
  const gate = limiter.gate();
  const signal = new AbortController().signal;
  for (let call = 0; call < 5; call++) await gate.wait(signal);

  const job = createJob({ messageId: "status", chatId: "chat", text: "x" }, "agent", clock.now());
  const state: PluginState = { version: 1, pairings: [], bindings: [], seen: [], jobs: [job] };
  const store = {
    get: () => structuredClone(state),
    update: async (fn: (draft: PluginState) => void | Promise<void>) => {
      await fn(state);
      return structuredClone(state);
    },
  } as unknown as StateStore;
  const sends: number[] = [];
  const start = Date.parse(clock.now());
  const lane = createStatusLane({
    store,
    clock,
    limiter,
    texts: () => en,
    isActive: () => true,
    progressOf: () => null,
    channel: {
      uploadImage: async () => "img",
      patchCard: async () => ({ kind: "sent", messageId: "card" }),
      sendCard: async () => {
        sends.push(Date.parse(clock.now()) - start);
        return { kind: "sent", messageId: "card" };
      },
    },
  });
  t.after(() => lane.stop());

  lane.kick(job.id);
  clock.advance(0);
  await tick();
  clock.advance(999);
  await tick();
  assert.deepEqual(sends, []);

  clock.advance(1);
  await tick();
  assert.deepEqual(sends, [1000]);
});
