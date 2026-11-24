import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import type { TurnReaderPort } from "../../server/cards/preview-reader.ts";
import { previewBody } from "../../server/core/preview.ts";
import type { TurnCursor, TurnItem, TurnRead } from "../../server/core/types.ts";
import { FakeClock } from "../fakes/fake-clock.ts";

const job = { id: "j1", agentId: "ag", after: { epoch: "e", seq: 7 } };
const initialCursor = { epoch: "e", seq: 7, turnId: null };
const nextCursor = { epoch: "e", seq: 9, turnId: "t" };
const a = (text: string): TurnItem => ({ kind: "assistant", messageId: "m1", text });

function items(entries: TurnItem[], more = false): TurnRead {
  return { kind: "items", cursor: nextCursor, items: entries, more };
}

async function setup(
  responses: Array<TurnRead | Promise<TurnRead> | Error>,
  notify?: () => void,
) {
  const { createPreviewReader } = await import("../../server/cards/preview-reader.ts");
  const clock = new FakeClock();
  const calls: Array<[string, TurnCursor, string, AbortSignal | undefined]> = [];
  const changes: string[] = [];
  let active = true;
  const port: TurnReaderPort = {
    async readTurn(agentId, cursor, requestKey, signal) {
      calls.push([agentId, { ...cursor }, requestKey, signal]);
      const response = responses.shift();
      assert.ok(response, "unexpected read");
      if (response instanceof Error) throw response;
      return response;
    },
  };
  const reader = createPreviewReader({
    port,
    clock,
    isActive: () => active,
    onChange(jobId) {
      changes.push(jobId);
      notify?.();
    },
  });
  return {
    reader, clock, calls, changes,
    activate() { active = true; },
    deactivate() { active = false; },
    async advance(ms: number) {
      clock.advance(ms);
      await tick();
    },
  };
}

test("F4b3-01 watch schedules the first read with its initial cursor and signal", async () => {
  const f = await setup([items([])]);
  f.reader.watch(job);
  assert.equal(f.calls.length, 0);
  await f.advance(0);
  assert.equal(f.calls.length, 1);
  const [agentId, cursor, key, signal] = f.calls[0];
  assert.deepEqual([agentId, cursor, key], ["ag", initialCursor, "j1"]);
  assert.ok(signal instanceof AbortSignal);
  assert.equal(signal.aborted, false);
});

test("F4b3-02 items update the body and advance the cursor at 1000 ms", async () => {
  const f = await setup([items([a("Hel")]), items([a("lo")])]);
  f.reader.watch(job);
  await f.advance(0);
  assert.equal(f.reader.previewOf("j1"), "Hel");
  assert.deepEqual(f.changes, ["j1"]);
  await f.advance(999);
  assert.equal(f.calls.length, 1);
  await f.advance(1);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.calls[1][1], { epoch: "e", seq: 9, turnId: "t" });
  assert.equal(f.reader.previewOf("j1"), "Hello");
});

test("F4b3-03 empty items leave the body and notifications unchanged", async () => {
  const f = await setup([items([a("Hel")]), items([])]);
  f.reader.watch(job);
  await f.advance(0);
  await f.advance(1000);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.changes, ["j1"]);
  assert.equal(f.reader.previewOf("j1"), "Hel");
});

test("F4b3-04 more items schedule another read at zero delay", async () => {
  const f = await setup([items([a("Hel")], true), items([a("lo")])]);
  f.reader.watch(job);
  await f.advance(0);
  assert.equal(f.calls.length, 1);
  await f.advance(0);
  assert.equal(f.calls.length, 2);
  assert.equal(f.reader.previewOf("j1"), "Hello");
});

test("F4b3-05 reset keeps the displayed body and restarts accumulation", async () => {
  const f = await setup([items([a("Hel")]), { kind: "reset" }, items([a("Hello")])]);
  f.reader.watch(job);
  await f.advance(0);
  await f.advance(1000);
  assert.equal(f.calls.length, 2);
  assert.equal(f.reader.previewOf("j1"), "Hel");
  assert.deepEqual(f.changes, ["j1"]);
  await f.advance(999);
  assert.equal(f.calls.length, 2);
  await f.advance(1);
  assert.equal(f.calls.length, 3);
  assert.deepEqual(f.calls[2][1], { epoch: "e", seq: 7, turnId: null });
  assert.equal(f.reader.previewOf("j1"), "Hello");
  assert.deepEqual(f.changes, ["j1", "j1"]);
});

test("F4b3-06 rejection keeps the displayed body and retries after 5000 ms", async () => {
  const f = await setup([items([a("Hel")]), new Error("read failed"), items([])]);
  f.reader.watch(job);
  await f.advance(0);
  await f.advance(1000);
  assert.equal(f.calls.length, 2);
  assert.equal(f.reader.previewOf("j1"), "Hel");
  assert.deepEqual(f.changes, ["j1"]);
  await f.advance(4999);
  assert.equal(f.calls.length, 2);
  await f.advance(1);
  assert.equal(f.calls.length, 3);
  assert.equal(f.reader.previewOf("j1"), "Hel");
  assert.deepEqual(f.changes, ["j1"]);
});

test("F4b3-07 a pending read prevents another read for the same job", async () => {
  const pending = Promise.withResolvers<TurnRead>();
  const f = await setup([pending.promise]);
  f.reader.watch(job);
  await f.advance(0);
  await f.advance(10000);
  assert.equal(f.calls.length, 1);
  pending.resolve(items([]));
  await tick();
});

test("F4b3-08 unwatch discards a pending result and leaves no timer", async () => {
  const pending = Promise.withResolvers<TurnRead>();
  const f = await setup([pending.promise]);
  f.reader.watch(job);
  await f.advance(0);
  f.reader.unwatch("j1");
  pending.resolve(items([a("x")]));
  await f.advance(10000);
  assert.deepEqual(f.changes, []);
  assert.equal(f.reader.previewOf("j1"), null);
  assert.equal(f.calls.length, 1);
  assert.equal(f.clock.pending, 0);
});

test("F4b3-09 rewatch discards the old result and starts with the new initial cursor", async () => {
  const pending = Promise.withResolvers<TurnRead>();
  const f = await setup([pending.promise, items([a("new")])]);
  f.reader.watch(job);
  await f.advance(0);
  f.reader.unwatch("j1");
  f.reader.watch({ ...job, after: { epoch: "new-epoch", seq: 42 } });
  await f.advance(0);
  assert.equal(f.calls.length, 1);
  assert.equal(f.reader.previewOf("j1"), null);

  pending.resolve(items([a("old")], true));
  await f.advance(0);
  await f.advance(0);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.calls[1][1], { epoch: "new-epoch", seq: 42, turnId: null });
  assert.equal(f.reader.previewOf("j1"), "new");
  assert.deepEqual(f.changes, ["j1"]);
});

test("F4b3-10 stop aborts and waits for pending reads and disables future watches", async () => {
  const pending = Promise.withResolvers<TurnRead>();
  const f = await setup([pending.promise, items([a("visible")])]);
  f.reader.watch(job);
  f.reader.watch({ ...job, id: "j2" });
  await f.advance(0);
  assert.equal(f.reader.previewOf("j2"), "visible");
  assert.equal(f.clock.pending, 1);

  let stopped = false;
  const stopping = f.reader.stop().then(() => { stopped = true; });
  assert.equal(f.calls[0][3]?.aborted, true);
  assert.equal(f.clock.pending, 0);
  assert.equal(f.reader.previewOf("j2"), null);
  await tick();
  assert.equal(stopped, false);
  pending.resolve(items([a("late")]));
  await stopping;
  assert.equal(stopped, true);
  assert.deepEqual(f.changes, ["j2"]);

  f.reader.watch(job);
  await f.advance(10000);
  assert.equal(f.reader.previewOf("j1"), null);
  assert.equal(f.calls.length, 2);
  assert.equal(f.clock.pending, 0);
});

test("F4b3-11 the body omits a leading reply divider", async () => {
  const f = await setup([items([a("\n\n---\n\nHi")])]);
  f.reader.watch(job);
  await f.advance(0);
  assert.equal(f.reader.previewOf("j1"), "Hi");
});

test("F4b3-12 the body uses the core preview limit for long text", async () => {
  const text = "x".repeat(13000);
  const f = await setup([items([a(text)])]);
  f.reader.watch(job);
  await f.advance(0);
  const body = f.reader.previewOf("j1");
  assert.equal(body, "…\n\n" + "x".repeat(8000));
  assert.equal(body, previewBody(text));
});

test("F4b3-13 a notification exception does not stop subsequent reads", async () => {
  let first = true;
  const f = await setup([items([a("Hel")]), items([a("lo")])], () => {
    if (first) {
      first = false;
      throw new Error("notification failed");
    }
  });
  f.reader.watch(job);
  await f.advance(0);
  assert.equal(f.reader.previewOf("j1"), "Hel");
  await f.advance(1000);
  assert.equal(f.calls.length, 2);
  assert.equal(f.reader.previewOf("j1"), "Hello");
  assert.deepEqual(f.changes, ["j1", "j1"]);
});

test("F4b3-14 a pending read does not block another job's polling", async () => {
  const pending = Promise.withResolvers<TurnRead>();
  const f = await setup([pending.promise, items([a("Hel")]), items([a("lo")])]);
  f.reader.watch(job);
  f.reader.watch({ ...job, id: "j2", agentId: "ag2" });
  await f.advance(0);
  assert.deepEqual(f.calls.map(call => call[2]), ["j1", "j2"]);
  await f.advance(1000);
  assert.deepEqual(f.calls.map(call => call[2]), ["j1", "j2", "j2"]);
  assert.equal(f.reader.previewOf("j1"), null);
  assert.equal(f.reader.previewOf("j2"), "Hello");
  pending.resolve(items([]));
  await tick();
});

test("F4b3-15 duplicate watch keeps a single polling loop", async () => {
  const f = await setup([items([]), items([])]);
  f.reader.watch(job);
  f.reader.watch(job);
  assert.equal(f.clock.pending, 1);
  await f.advance(0);
  assert.equal(f.calls.length, 1);
  await f.advance(1000);
  assert.equal(f.calls.length, 2);
  assert.equal(f.clock.pending, 1);
});

test("F4b3-16 a result arriving while inactive is discarded without retry", async () => {
  const pending = Promise.withResolvers<TurnRead>();
  const f = await setup([pending.promise]);
  f.reader.watch(job);
  await f.advance(0);
  f.deactivate();
  pending.resolve(items([a("late")], true));
  await f.advance(0);
  await f.advance(10000);
  assert.equal(f.reader.previewOf("j1"), null);
  assert.deepEqual(f.changes, []);
  assert.equal(f.calls.length, 1);
  assert.equal(f.clock.pending, 0);

  f.reader.watch({ ...job, id: "j2" });
  assert.equal(f.clock.pending, 0);
});

test("F4b3-20 a malformed result retries from the initial cursor without an unhandled rejection", async t => {
  const unhandled: unknown[] = [];
  const recordRejection = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", recordRejection);
  t.after(() => {
    process.off("unhandledRejection", recordRejection);
    assert.equal(unhandled.length, 0);
  });

  const malformed = { kind: "items", cursor: nextCursor, more: false } as TurnRead;
  const f = await setup([malformed, items([a("Hello")])]);
  f.reader.watch(job);
  await f.advance(0);
  assert.equal(f.calls.length, 1);
  assert.equal(f.reader.previewOf("j1"), null);
  assert.deepEqual(f.changes, []);

  await f.advance(4999);
  assert.equal(f.calls.length, 1);
  await f.advance(1);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.calls[1][1], initialCursor);
  assert.equal(f.reader.previewOf("j1"), "Hello");
  assert.deepEqual(f.changes, ["j1"]);
});

test("F4b3-21 an inactive watch leaves the job available to watch when active", async () => {
  const f = await setup([items([a("Hello")])]);
  f.deactivate();
  f.reader.watch(job);
  await f.advance(0);
  assert.equal(f.calls.length, 0);

  f.activate();
  f.reader.watch(job);
  await f.advance(0);
  assert.equal(f.calls.length, 1);
  assert.equal(f.reader.previewOf("j1"), "Hello");
});

test("F4b3-22 a read rejected after unwatch leaves no retry timer", async () => {
  const pending = Promise.withResolvers<TurnRead>();
  const f = await setup([pending.promise]);
  f.reader.watch(job);
  await f.advance(0);
  assert.equal(f.calls.length, 1);

  f.reader.unwatch("j1");
  pending.reject(new Error("late failure"));
  await f.advance(0);
  assert.equal(f.clock.pending, 0);
  await f.advance(5000);
  assert.equal(f.calls.length, 1);
});
