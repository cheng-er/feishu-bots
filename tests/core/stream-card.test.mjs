import test from "node:test";
import assert from "node:assert/strict";
import { cardSequence, newStreamMemory, nextBodyOp, statusOpFor, applyStreamOp, SEQUENCE_MAX,
  BODY_GAP_MS, STREAM_RATE_LIMIT_MIN_MS, STREAM_MAX_UNKNOWN, SEQUENCE_BUMP, STREAM_OFF_MS } from "../../server/core/stream-card.ts";
import { renderStatusLine } from "../../server/core/status-card.ts";
import { en } from "../../shared/i18n/en.ts";

const NOW = "2026-11-23T06:05:00.000Z";
const T0 = "2026-11-23T05:00:00.000Z";
const plus = ms => new Date(Date.parse(NOW) + ms).toISOString();
const mem = patch => ({ ...newStreamMemory(true), ...patch });
const v = kind => ({ kind, endedAt: ["done", "stopped", "failed"].includes(kind) ? NOW : null });
const ok = { kind: "ok" };
const call = (m, op, result = ok, now = NOW, seq = 1) => applyStreamOp(m, op, result, { now, seq });

function deepFreeze(value) {
  if (value && typeof value === "object") {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

test("F4-A4-01 sequence follows elapsed time and the last value", () => {
  assert.equal(SEQUENCE_MAX, 2147483647);
  assert.equal(cardSequence(NOW, plus(1500), 0, 0), 1501);
  assert.equal(cardSequence(NOW, plus(1500), 5000, 0), 5001);
  assert.equal(cardSequence(NOW, plus(1500), 0, 1000), 2501);
});

test("F4-A4-02 sequence never drops below one", () => {
  assert.equal(cardSequence(NOW, plus(-10000), 0, 0), 1);
  assert.equal(cardSequence(NOW, plus(-10000), 7, 0), 8);
});

test("F4-A4-03 sequence above the maximum is refused", () => {
  assert.equal(cardSequence(NOW, plus(2147483646), 0, 0), 2147483647);
  assert.equal(cardSequence(NOW, plus(2147483647), 0, 0), null);
  assert.equal(cardSequence(NOW, NOW, 2147483647, 0), null);
});

test("F4-A4-04 bad times throw INVALID_TIME", () => {
  assert.throws(() => cardSequence("bad", NOW, 0, 0), { message: "INVALID_TIME" });
  assert.throws(() => cardSequence(NOW, "bad", 0, 0), { message: "INVALID_TIME" });
});

test("F4-A5-01 a new memory starts fresh or unknown", () => {
  assert.deepEqual(newStreamMemory(true), { mode: "off", hasBody: false, body: null, bodyAt: null,
    mutedUntil: null, broken: false, unknowns: 0, seq: 0, bump: 0 });
  assert.deepEqual(newStreamMemory(false), { mode: "unknown", hasBody: false, body: null, bodyAt: null,
    mutedUntil: null, broken: false, unknowns: 0, seq: 0, bump: 0 });
  assert.equal(BODY_GAP_MS, 1000);
  assert.equal(STREAM_RATE_LIMIT_MIN_MS, 5000);
  assert.equal(STREAM_MAX_UNKNOWN, 3);
  assert.equal(SEQUENCE_BUMP, 1000);
  assert.equal(STREAM_OFF_MS, 3600000);
});

test("F4-A5-02 broken cards, inactive views, and missing bodies do nothing", () => {
  const broken = mem({ broken: true, mode: "off" });
  assert.deepEqual(nextBodyOp(broken, { body: "A", view: v("thinking"), now: NOW }), { kind: "none" });
  for (const kind of ["queued", "done", "stopped", "failed"]) {
    assert.deepEqual(nextBodyOp(mem({}), { body: "A", view: v(kind), now: NOW }), { kind: "none" });
  }
  assert.deepEqual(nextBodyOp(mem({}), { body: null, view: v("thinking"), now: NOW }), { kind: "none" });
});

test("F4-A5-03 an unchanged body is never pushed", () => {
  assert.deepEqual(nextBodyOp(mem({ hasBody: true, body: "A" }), { body: "A", view: v("thinking"), now: NOW }),
    { kind: "none" });
  assert.deepEqual(nextBodyOp(mem({ mode: "off", hasBody: true, body: "A" }), { body: "A", view: v("thinking"), now: NOW }),
    { kind: "none" });
  assert.deepEqual(nextBodyOp(mem({ hasBody: true, body: "A", mutedUntil: plus(5000) }),
    { body: "A", view: v("thinking"), now: NOW }), { kind: "none" });
});

test("F4-A5-04 a mute window waits until it ends", () => {
  const muted = mem({ mode: "off", mutedUntil: plus(5000) });
  assert.deepEqual(nextBodyOp(muted, { body: "A", view: v("thinking"), now: NOW }), { kind: "wait", at: plus(5000) });
  assert.deepEqual(nextBodyOp(muted, { body: "A", view: v("thinking"), now: plus(5000) }), { kind: "put", body: "A" });
});

test("F4-A5-05 body writes keep a one second gap", () => {
  const recent = mem({ mode: "off", bodyAt: NOW });
  assert.deepEqual(nextBodyOp(recent, { body: "A", view: v("thinking"), now: plus(999) }),
    { kind: "wait", at: plus(1000) });
  assert.deepEqual(nextBodyOp(recent, { body: "A", view: v("thinking"), now: plus(1000) }), { kind: "put", body: "A" });
});

test("F4-A5-06 the first body needs streaming to be off", () => {
  assert.deepEqual(nextBodyOp(newStreamMemory(true), { body: "A", view: v("thinking"), now: NOW }),
    { kind: "put", body: "A" });
  assert.deepEqual(nextBodyOp(mem({ mode: "unknown" }), { body: "A", view: v("thinking"), now: NOW }),
    { kind: "settings_off" });
  assert.deepEqual(nextBodyOp(mem({ mode: "on" }), { body: "A", view: v("thinking"), now: NOW }),
    { kind: "settings_off" });
});

test("F4-A5-07 later bodies turn streaming on or update the element", () => {
  const base = mem({ hasBody: true, body: "A" });
  assert.deepEqual(nextBodyOp({ ...base, mode: "off" }, { body: "AB", view: v("thinking"), now: NOW }),
    { kind: "settings_on" });
  assert.deepEqual(nextBodyOp({ ...base, mode: "on" }, { body: "AB", view: v("thinking"), now: NOW }),
    { kind: "content", element: "body", content: "AB" });
});

test("F4-A5-08 one full streaming round", () => {
  let m = newStreamMemory(false);
  let offset = 0;
  const now = () => new Date(Date.parse(NOW) + offset).toISOString();
  const ops = [];
  const step = body => {
    const op = nextBodyOp(m, { body, view: v("thinking"), now: now() });
    ops.push(op);
    if (op.kind !== "none" && op.kind !== "wait") m = applyStreamOp(m, op, ok, { now: now(), seq: ops.length });
    offset += 1100;
    return op;
  };
  step("A");
  step("A");
  const before = step("AB");
  const content = step("AB");
  const last = step("AB");
  assert.deepEqual(ops, [
    { kind: "settings_off" },
    { kind: "put", body: "A" },
    { kind: "settings_on" },
    { kind: "content", element: "body", content: "AB" },
    { kind: "none" },
  ]);
  assert.equal(before.kind, "settings_on");
  assert.equal(content.kind, "content");
  assert.equal(last.kind, "none");
  assert.equal(m.mode, "on");
  assert.equal(m.hasBody, true);
  assert.equal(m.body, "AB");
});

test("F4-A5-09 status changes choose content or a full put", () => {
  const tool = renderStatusLine(v("tool"), en);
  assert.deepEqual(statusOpFor(mem({ mode: "on" }), v("tool"), en),
    { kind: "content", element: "st", content: tool });
  assert.deepEqual(statusOpFor(mem({ mode: "on", broken: true }), v("tool"), en), { kind: "settings_off" });
  assert.deepEqual(statusOpFor(mem({ mode: "unknown" }), v("done"), en), { kind: "settings_off" });
  assert.deepEqual(statusOpFor(mem({ mode: "off" }), v("done"), en), { kind: "put", body: null });
  assert.deepEqual(statusOpFor(mem({ mode: "off", hasBody: true, body: "P" }), v("failed"), en), { kind: "put", body: null });
  assert.deepEqual(statusOpFor(mem({ mode: "off", hasBody: true, body: "P" }), v("stopped"), en), { kind: "put", body: "P" });
  assert.deepEqual(statusOpFor(mem({ mode: "off" }), v("thinking"), en), { kind: "put", body: null });
  assert.deepEqual(statusOpFor(mem({ mode: "off", hasBody: true, body: "Q" }), v("queued"), en), { kind: "put", body: "Q" });
  assert.deepEqual(statusOpFor(mem({ mode: "on" }), v("waiting"), en),
    { kind: "content", element: "st", content: renderStatusLine(v("waiting"), en) });
  assert.deepEqual(statusOpFor(mem({ mode: "on" }), v("stopped"), en), { kind: "settings_off" });
});

test("F4-A5-10 an unchanged body wins over the body gap", () => {
  const m = mem({ hasBody: true, body: "A", bodyAt: NOW });
  assert.deepEqual(nextBodyOp(m, { body: "A", view: v("thinking"), now: plus(500) }), { kind: "none" });
});

test("F4-A5-11 a mute deadline wins over the body gap", () => {
  const m = mem({ mutedUntil: plus(5000), bodyAt: NOW });
  assert.deepEqual(nextBodyOp(m, { body: "AB", view: v("thinking"), now: plus(500) }),
    { kind: "wait", at: plus(5000) });
});

test("F4-A6-01 ok results apply the operation", () => {
  assert.equal(call(mem({ mode: "on" }), { kind: "settings_off" }).mode, "off");
  assert.equal(call(mem({ mode: "off" }), { kind: "settings_on" }).mode, "on");
  const putX = call(mem({}), { kind: "put", body: "X" });
  assert.equal(putX.hasBody, true);
  assert.equal(putX.body, "X");
  assert.equal(putX.bodyAt, NOW);
  const putNull = call(mem({ hasBody: true, body: "X", bodyAt: T0 }), { kind: "put", body: null });
  assert.equal(putNull.hasBody, false);
  assert.equal(putNull.body, null);
  assert.equal(putNull.bodyAt, T0);
  const contentY = call(mem({ hasBody: true, body: "X", bodyAt: T0 }), { kind: "content", element: "body", content: "Y" });
  assert.equal(contentY.body, "Y");
  assert.equal(contentY.bodyAt, NOW);
  const stBase = mem({ mode: "on", hasBody: true, body: "X", bodyAt: T0, seq: 4 });
  assert.deepEqual(call(stBase, { kind: "content", element: "st", content: "line" }, ok, NOW, 9), { ...stBase, seq: 9 });
  assert.equal(call(mem({ unknowns: 2 }), { kind: "settings_on" }).unknowns, 0);
});

test("F4-A6-02 sequence keeps the larger value on every result", () => {
  assert.equal(call(mem({ seq: 10 }), { kind: "settings_off" }, ok, NOW, 20).seq, 20);
  assert.equal(call(mem({ seq: 10 }), { kind: "settings_off" }, ok, NOW, 5).seq, 10);
  const failures = [{ kind: "unknown" }, { kind: "rejected", code: "FEISHU_99991672" },
    { kind: "rate_limited", retryAfterMs: 1000 }];
  for (const result of failures) {
    const op = { kind: "content", element: "st", content: "x" };
    assert.equal(call(mem({ seq: 10, mode: "on" }), op, result, NOW, 20).seq, 20);
    assert.equal(call(mem({ seq: 10, mode: "on" }), op, result, NOW, 5).seq, 10);
  }
});

test("F4-A6-03 rate limits mute body pushes within bounds", () => {
  const cases = [[null, 5000], [1000, 5000], [12000, 12000], [99999999, 3600000],
    [NaN, 5000], [-3, 5000], [Infinity, 3600000]];
  for (const [hint, wait] of cases) {
    const base = mem({ mode: "on", hasBody: true, body: "A", unknowns: 1 });
    const result = call(base, { kind: "content", element: "body", content: "B" },
      { kind: "rate_limited", retryAfterMs: hint }, NOW, 2);
    assert.equal(result.mutedUntil, plus(wait));
    assert.equal(result.broken, false);
    assert.equal(result.unknowns, 1);
    assert.equal(result.mode, "on");
    assert.equal(result.body, "A");
    assert.equal(result.bodyAt, null);
  }
});

test("F4-A6-04 a sequence rejection grows the bump", () => {
  const op = { kind: "content", element: "st", content: "x" };
  const result = { kind: "rejected", code: "FEISHU_300317" };
  const first = call(mem({ mode: "on" }), op, result, NOW, 1);
  assert.equal(first.bump, 1000);
  assert.equal(first.broken, false);
  assert.equal(first.unknowns, 0);
  const second = call(first, op, result, NOW, 2);
  assert.equal(second.bump, 2000);
});

test("F4-A6-05 a streaming-mode rejection only turns content pushes off", () => {
  for (const code of ["FEISHU_300309", "FEISHU_200850"]) {
    for (const element of ["body", "st"]) {
      const result = call(mem({ mode: "on", hasBody: true, body: "A" }),
        { kind: "content", element, content: "B" }, { kind: "rejected", code }, NOW, 1);
      assert.equal(result.mode, "off");
      assert.equal(result.broken, false);
    }
    const settings = call(mem({ mode: "off" }), { kind: "settings_on" }, { kind: "rejected", code }, NOW, 1);
    assert.equal(settings.broken, true);
  }
});

test("F4-A6-06 other rejections break the card", () => {
  const result = { kind: "rejected", code: "FEISHU_99991672" };
  const content = call(mem({ mode: "on" }), { kind: "content", element: "st", content: "x" }, result, NOW, 1);
  assert.equal(content.broken, true);
  assert.equal(content.mode, "on");
  const settings = call(mem({ mode: "on" }), { kind: "settings_off" }, result, NOW, 1);
  assert.equal(settings.broken, true);
  assert.equal(settings.mode, "off");
  const put = call(mem({ mode: "off" }), { kind: "put", body: "X" }, result, NOW, 1);
  assert.equal(put.broken, true);
});

test("F4-A6-07 three unknowns in a row break the card", () => {
  const op = { kind: "content", element: "st", content: "x" };
  const first = call(mem({}), op, { kind: "unknown" }, NOW, 1);
  assert.equal(first.unknowns, 1);
  assert.equal(first.broken, false);
  const second = call(first, op, { kind: "unknown" }, NOW, 2);
  assert.equal(second.unknowns, 2);
  assert.equal(second.broken, false);
  const third = call(second, op, { kind: "unknown" }, NOW, 3);
  assert.equal(third.broken, true);
  const off = call(mem({ mode: "on", unknowns: 2 }), { kind: "settings_off" }, { kind: "unknown" }, NOW, 4);
  assert.equal(off.broken, true);
  assert.equal(off.mode, "off");
  let recovered = call(mem({}), op, { kind: "unknown" }, NOW, 1);
  recovered = call(recovered, { kind: "settings_on" }, ok, NOW, 2);
  recovered = call(recovered, op, { kind: "unknown" }, NOW, 3);
  recovered = call(recovered, op, { kind: "unknown" }, NOW, 4);
  assert.equal(recovered.broken, false);
});

test("F4-A6-08 illegal ops, frozen inputs, and bad times", () => {
  assert.throws(() => call(mem({}), { kind: "none" }), { message: "ILLEGAL_OP" });
  assert.throws(() => call(mem({}), { kind: "wait", at: plus(1000) }), { message: "ILLEGAL_OP" });
  const frozenMem = deepFreeze(mem({ mode: "on", hasBody: true, body: "A", bodyAt: T0, seq: 3 }));
  const frozenOp = deepFreeze({ kind: "content", element: "body", content: "B" });
  const frozenResult = deepFreeze({ kind: "ok" });
  const frozenInput = deepFreeze({ now: NOW, seq: 7 });
  let result;
  assert.doesNotThrow(() => { result = applyStreamOp(frozenMem, frozenOp, frozenResult, frozenInput); });
  assert.equal(result.body, "B");
  assert.notEqual(result, frozenMem);
  assert.throws(() => call(mem({}), { kind: "settings_off" }, ok, "bad"), { message: "INVALID_TIME" });
});
