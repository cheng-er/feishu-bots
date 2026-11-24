import assert from "node:assert/strict";
import test from "node:test";
import { createAgentPort } from "../../server/paseo/agents.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";

type Row = Parameters<FakePaseo["append"]>[2];
type Placed = { turnId: string | undefined; item: Row };

const u = (key: string, turn: string | undefined): Placed =>
  ({ turnId: turn, item: { type: "user_message", text: "q", clientMessageId: key } });
const A = (text: string, turn: string | undefined, mid?: string): Placed =>
  ({ turnId: turn, item: { type: "assistant_message", text, ...(mid === undefined ? {} : { messageId: mid }) } });
const T = (turn: string | undefined): Placed =>
  ({ turnId: turn, item: { type: "tool_call", callId: "tc-1", name: "search",
    detail: { type: "search", query: "q" }, error: null, status: "completed" } });
const R = (text: string, turn: string | undefined): Placed =>
  ({ turnId: turn, item: { type: "reasoning", text } });

function write(fake: FakePaseo, ...rows: Placed[]) {
  for (const row of rows) fake.append("ag", row.turnId, row.item);
}

type RefetchOptions = { direction: string; projection: string; limit: number; cursor?: { epoch?: string; seq: number } };

function overrideRefetch(fake: FakePaseo, refetch: (options: RefetchOptions) => Promise<unknown>) {
  const original = fake.api.agents.ref;
  fake.api.agents.ref = ((id: string) => ({ ...original(id), timeline: { refetch } })) as typeof fake.api.agents.ref;
  return () => { fake.api.agents.ref = original; };
}

const hangingPage = {
  epoch: "e", entries: [], window: { maxSeq: 10 }, hasNewer: true,
  endCursor: { epoch: "e", seq: 1 }, reset: false, staleCursor: false, gap: false,
};

const start = { epoch: "e", seq: 0, turnId: null };

test("F4b2-01 reads assistant rows of the request turn after the cursor", async () => {
  const fake = new FakePaseo();
  write(fake, u("other", "t0"), A("old", "t0"), u("k", "t1"), A("Hel", "t1", "m1"), A("lo", "t1", "m1"));

  assert.deepEqual(await fake.readTurn("ag", { epoch: "e", seq: 2, turnId: null }, "k"), {
    kind: "items",
    cursor: { epoch: "e", seq: 5, turnId: "t1" },
    items: [
      { kind: "assistant", messageId: "m1", text: "Hel" },
      { kind: "assistant", messageId: "m1", text: "lo" },
    ],
    more: false,
  });
});

test("F4b2-02 continues from the returned cursor and stops at the end", async () => {
  const fake = new FakePaseo();
  write(fake, u("other", "t0"), A("old", "t0"), u("k", "t1"), A("Hel", "t1", "m1"), A("lo", "t1", "m1"));
  const first = await fake.readTurn("ag", { epoch: "e", seq: 2, turnId: null }, "k");
  if (first.kind !== "items") throw new Error("expected items");

  write(fake, A("!", "t1", "m1"));
  assert.deepEqual(await fake.readTurn("ag", first.cursor, "k"), {
    kind: "items",
    cursor: { epoch: "e", seq: 6, turnId: "t1" },
    items: [{ kind: "assistant", messageId: "m1", text: "!" }],
    more: false,
  });
  assert.deepEqual(await fake.readTurn("ag", { epoch: "e", seq: 6, turnId: "t1" }, "k"), {
    kind: "items",
    cursor: { epoch: "e", seq: 6, turnId: "t1" },
    items: [],
    more: false,
  });
});

test("F4b2-03 skips rows that belong to other turns", async () => {
  const fake = new FakePaseo();
  write(fake, u("k", "t1"), A("a", "t1"), u("x", "t2"), A("b", "t2"), A("c", "t1"));

  assert.deepEqual(await fake.readTurn("ag", start, "k"), {
    kind: "items",
    cursor: { epoch: "e", seq: 5, turnId: "t1" },
    items: [
      { kind: "assistant", messageId: null, text: "a" },
      { kind: "assistant", messageId: null, text: "c" },
    ],
    more: false,
  });
});

test("F4b2-04 emits break for tools and skips reasoning", async () => {
  const fake = new FakePaseo();
  write(fake, u("k", "t1"), A("a", "t1"), T("t1"), R("r", "t1"), A("b", "t1"));

  assert.deepEqual(await fake.readTurn("ag", start, "k"), {
    kind: "items",
    cursor: { epoch: "e", seq: 5, turnId: "t1" },
    items: [
      { kind: "assistant", messageId: null, text: "a" },
      { kind: "break" },
      { kind: "assistant", messageId: null, text: "b" },
    ],
    more: false,
  });
});

test("F4b2-05 keeps cursor turnId null until the request turn appears", async () => {
  const fake = new FakePaseo();
  write(fake, A("old", "t0"), A("old2", "t0"));

  const first = await fake.readTurn("ag", start, "k");
  assert.deepEqual(first, {
    kind: "items",
    cursor: { epoch: "e", seq: 2, turnId: null },
    items: [],
    more: false,
  });
  if (first.kind !== "items") throw new Error("expected items");

  write(fake, u("k", "t1"), A("x", "t1"));
  assert.deepEqual(await fake.readTurn("ag", first.cursor, "k"), {
    kind: "items",
    cursor: { epoch: "e", seq: 4, turnId: "t1" },
    items: [{ kind: "assistant", messageId: null, text: "x" }],
    more: false,
  });
});

test("F4b2-06 pages through the turn and reads all rows", async () => {
  const fake = new FakePaseo();
  fake.pageSize = 2;
  write(fake, u("k", "t1"), ...Array.from({ length: 7 }, (_, i) => A("a" + i, "t1")));

  const result = await fake.readTurn("ag", start, "k");
  assert.deepEqual(result, {
    kind: "items",
    cursor: { epoch: "e", seq: 8, turnId: "t1" },
    items: Array.from({ length: 7 }, (_, i) => ({ kind: "assistant", messageId: null, text: "a" + i })),
    more: false,
  });
  assert.equal(fake.refetches.length, 4);
  for (const refetch of fake.refetches) {
    assert.equal(refetch.direction, "after");
    assert.equal(refetch.projection, "canonical");
    assert.equal(refetch.limit, 100);
  }
  assert.deepEqual(fake.refetches.map(r => r.cursor?.seq), [0, 2, 4, 6]);
});

test("F4b2-07 stops after five pages and reports more", async () => {
  const fake = new FakePaseo();
  fake.pageSize = 1;
  write(fake, u("k", "t1"), ...Array.from({ length: 9 }, (_, i) => A("a" + i, "t1")));

  const first = await fake.readTurn("ag", start, "k");
  assert.deepEqual(first, {
    kind: "items",
    cursor: { epoch: "e", seq: 5, turnId: "t1" },
    items: Array.from({ length: 4 }, (_, i) => ({ kind: "assistant", messageId: null, text: "a" + i })),
    more: true,
  });
  if (first.kind !== "items") throw new Error("expected items");

  const second = await fake.readTurn("ag", first.cursor, "k");
  assert.deepEqual(second, {
    kind: "items",
    cursor: { epoch: "e", seq: 10, turnId: "t1" },
    items: Array.from({ length: 5 }, (_, i) => ({ kind: "assistant", messageId: null, text: "a" + (i + 4) })),
    more: false,
  });
  const texts = [...first.items, ...(second.kind === "items" ? second.items : [])]
    .map(item => item.kind === "assistant" ? item.text : "break");
  assert.deepEqual(texts, Array.from({ length: 9 }, (_, i) => "a" + i));
});

test("F4b2-08 returns reset when the timeline epoch changes", async () => {
  const fake = new FakePaseo();
  write(fake, u("k", "t1"), A("a", "t1"));
  const first = await fake.readTurn("ag", start, "k");
  if (first.kind !== "items") throw new Error("expected items");

  fake.epoch = "e2";
  assert.deepEqual(await fake.readTurn("ag", first.cursor, "k"), { kind: "reset" });
});

test("F4b2-09 returns reset for gap, reset and staleCursor flags", async () => {
  const fake = new FakePaseo();
  write(fake, u("k", "t1"), A("a", "t1"));

  for (const flag of ["gap", "reset", "staleCursor"] as const) {
    fake.timelineFlags[flag] = true;
    assert.deepEqual(await fake.readTurn("ag", start, "k"), { kind: "reset" });
    fake.timelineFlags[flag] = false;
  }
});

test("F4b2-10 returns reset for conflicting or missing turn ids", async () => {
  const twice = new FakePaseo();
  write(twice, u("k", "t1"), u("k", "t2"));
  assert.deepEqual(await twice.readTurn("ag", start, "k"), { kind: "reset" });

  const missing = new FakePaseo();
  missing.append("ag", undefined, { type: "user_message", text: "q", clientMessageId: "k" });
  assert.deepEqual(await missing.readTurn("ag", start, "k"), { kind: "reset" });
});

test("F4b2-11 stops after one page when the cursor does not advance", async () => {
  const fake = new FakePaseo();
  fake.pageSize = 1;
  fake.timelineFlags.freezeCursor = true;
  write(fake, u("k", "t1"), A("a", "t1"), A("b", "t1"));

  assert.deepEqual(await fake.readTurn("ag", start, "k"), {
    kind: "items",
    cursor: { epoch: "e", seq: 0, turnId: "t1" },
    items: [],
    more: false,
  });
  assert.equal(fake.refetches.length, 1);
});

test("F4b2-12 skips a span whose seqStart is at or before the cursor", async () => {
  const fake = new FakePaseo();
  write(fake, u("k", "t1"));
  fake.appendSpan("ag", "t1", T("t1").item, 2);
  write(fake, A("z", "t1"));

  assert.deepEqual(await fake.readTurn("ag", start, "k"), {
    kind: "items",
    cursor: { epoch: "e", seq: 4, turnId: "t1" },
    items: [{ kind: "break" }, { kind: "assistant", messageId: null, text: "z" }],
    more: false,
  });
  assert.deepEqual(await fake.readTurn("ag", { epoch: "e", seq: 2, turnId: "t1" }, "k"), {
    kind: "items",
    cursor: { epoch: "e", seq: 4, turnId: "t1" },
    items: [{ kind: "assistant", messageId: null, text: "z" }],
    more: false,
  });
});

test("F4b2-13 uses a null messageId when the assistant row has none", async () => {
  const fake = new FakePaseo();
  write(fake, u("k", "t1"), A("z", "t1"));

  assert.deepEqual(await fake.readTurn("ag", start, "k"), {
    kind: "items",
    cursor: { epoch: "e", seq: 2, turnId: "t1" },
    items: [{ kind: "assistant", messageId: null, text: "z" }],
    more: false,
  });
});

test("F4b2-14 propagates refetch failures", async () => {
  const fake = new FakePaseo();
  write(fake, u("k", "t1"), A("a", "t1"));
  const restore = overrideRefetch(fake, () => Promise.reject(new Error("timeline boom")));
  try {
    await assert.rejects(fake.readTurn("ag", start, "k"), /timeline boom/);
  } finally {
    restore();
  }
});

test("F4b2-16 keeps tail working while offline", async () => {
  const fake = new FakePaseo();
  write(fake, u("k", "t1"));
  fake.online = false;

  assert.deepEqual(await fake.tail("ag"), { epoch: "e", seq: 1 });
});

test("F4b2-17 keeps the old hasNewer rule when the cursor is frozen", async () => {
  const fake = new FakePaseo();
  write(fake, u("k", "t1"));
  fake.timelineFlags.freezeCursor = true;

  const page = await fake.api.agents.ref("ag").timeline.refetch({
    direction: "after", projection: "canonical", limit: 100, cursor: { epoch: "e", seq: 0 },
  });
  assert.equal(page.hasNewer, true);
  assert.equal(page.window.maxSeq, 1);
  assert.equal(page.endCursor?.seq, 0);
});

test("F4b2-18 skips an injected row whose seqStart equals the input cursor", async () => {
  const fake = new FakePaseo();
  const page = {
    epoch: "e",
    entries: [
      { seqStart: 2, seqEnd: 3, turnId: "t1", item: T("t1").item },
      { seqStart: 4, seqEnd: 4, turnId: "t1", item: { type: "assistant_message", text: "z" } },
    ],
    window: { maxSeq: 4 },
    hasNewer: false,
    endCursor: { epoch: "e", seq: 4 },
    reset: false,
    staleCursor: false,
    gap: false,
  };
  const restore = overrideRefetch(fake, () => Promise.resolve(page));
  try {
    assert.deepEqual(await fake.readTurn("ag", { epoch: "e", seq: 2, turnId: "t1" }, "k"), {
      kind: "items",
      cursor: { epoch: "e", seq: 4, turnId: "t1" },
      items: [{ kind: "assistant", messageId: null, text: "z" }],
      more: false,
    });
  } finally {
    restore();
  }
});

test("F4b2-19a rejects with a timeout when the second page hangs", async () => {
  const fake = new FakePaseo();
  let calls = 0;
  const restore = overrideRefetch(fake, () => {
    calls += 1;
    return calls === 1 ? Promise.resolve(hangingPage) : new Promise(() => {});
  });
  const port = createAgentPort({ api: fake.api, receiptsSupported: () => true }, { callTimeoutMs: 20 });
  let guard: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = port.readTurn("ag", { epoch: "e", seq: 0, turnId: "t1" }, "k");
    const watchdog = new Promise<string>(resolve => { guard = setTimeout(() => resolve("still pending"), 500); });
    const outcome = await Promise.race([
      result.then(() => "resolved", error => (error as { code?: string }).code),
      watchdog,
    ]);
    assert.equal(outcome, "PASEO_UNAVAILABLE");
    assert.equal(calls, 2);
  } finally {
    if (guard) clearTimeout(guard);
    restore();
  }
});

test("F4b2-19b rejects on abort when the second page hangs", async () => {
  const fake = new FakePaseo();
  const controller = new AbortController();
  let calls = 0;
  const restore = overrideRefetch(fake, () => {
    calls += 1;
    if (calls === 1) return Promise.resolve(hangingPage);
    queueMicrotask(() => controller.abort());
    return new Promise(() => {});
  });
  const port = createAgentPort({ api: fake.api, receiptsSupported: () => true }, { callTimeoutMs: 100 });
  let guard: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = port.readTurn("ag", { epoch: "e", seq: 0, turnId: "t1" }, "k", controller.signal);
    const watchdog = new Promise<string>(resolve => { guard = setTimeout(() => resolve("still pending"), 500); });
    const outcome = await Promise.race([
      result.then(() => "resolved", error => (error as { code?: string }).code),
      watchdog,
    ]);
    assert.equal(outcome, "STOPPED");
    assert.equal(calls, 2);
  } finally {
    if (guard) clearTimeout(guard);
    restore();
  }
});
