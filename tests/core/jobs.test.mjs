import test from "node:test";
import assert from "node:assert/strict";
import { JobSchema, emptyState } from "../../shared/state.ts";
import { createJob, markSending, markSent, markDispatchFailed, queueReply,
  applySendResult, dueReplies, resumable } from "../../server/core/jobs.ts";

function freeze(value) {
  if (value && typeof value === "object") {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

const now = "2026-01-01T00:00:00.000Z";
const later = "2026-01-01T00:00:01.000Z";
const message = freeze({ messageId: "m", text: "in", mentions: [], chatId: "c",
  senderType: "user", senderOpenId: "u", chatType: "group", createdAt: later });
const after = freeze({ epoch: "e", seq: 5 });
const job = () => freeze(createJob(message, "a", now));
const sending = () => freeze(markSending(job(), after));
const sent = () => freeze(markSent(sending()));
const queued = () => freeze(queueReply(sent(), "out", now));
const receive = (j, r, time = now) => freeze(applySendResult(freeze(j), freeze(r), time));
const state = (...jobs) => freeze({ ...emptyState(), jobs });

test("B5-create-dispatch-transitions", () => {
  const initial = job();
  assert.deepEqual(initial, { id: "m", agentId: "a", chatId: "c", createdAt: now,
    text: "in", dispatch: "pending", reply: null, after: null });
  assert.deepEqual(sending(), { ...initial, dispatch: "sending", after });
  assert.deepEqual(sent(), { ...sending(), dispatch: "sent" });
  assert.deepEqual(markDispatchFailed(sending()), { ...sending(), dispatch: "failed" });
});

test("B5-queue-send-reject", () => {
  const j = queued();
  assert.deepEqual(j, { ...sent(), reply: { text: "out", state: "pending", attempts: 0,
    nextAt: now, code: null, messageId: null } });
  const delivered = receive(j, { kind: "sent", messageId: "remote" });
  assert.deepEqual(delivered.reply, { ...j.reply, state: "sent", messageId: "remote" });
  const rejected = receive(j, { kind: "rejected", code: "FEISHU_42" });
  assert.deepEqual(rejected.reply, { ...j.reply, state: "failed", code: "FEISHU_42" });
  assert.deepEqual(dueReplies(state(sent(), delivered, rejected), later), []);
});

test("B5-rate-limited-and-due", () => {
  for (const [wait, expected] of [[null, 1000], [200, 1000], [2400, 2400]]) {
    const j = receive(queued(), { kind: "rate_limited", retryAfterMs: wait });
    assert.equal(j.reply.state, "pending");
    assert.equal(j.reply.attempts, 1);
    assert.equal(Date.parse(j.reply.nextAt) - Date.parse(now), expected);
    assert.deepEqual(dueReplies(state(j), now), []);
    assert.deepEqual(dueReplies(state(j), j.reply.nextAt), [j]);
  }
});

test("B5-third-unknown-after-reload", () => {
  let j = queued();
  for (const [i, kind] of ["rate_limited", "unknown", "rate_limited", "unknown", "unknown"].entries()) {
    j = receive(JobSchema.parse(JSON.parse(JSON.stringify(j))),
      kind === "unknown" ? { kind } : { kind, retryAfterMs: null });
    assert.equal(j.reply.attempts, i + 1);
    assert.equal(j.reply.state, i === 4 ? "failed" : "pending");
    if (i < 4) assert.equal(Date.parse(j.reply.nextAt) - Date.parse(now), [1000, 3000, 5000, 10000][i]);
  }
  assert.equal(j.reply.code, "SEND_UNCERTAIN");
  assert.deepEqual(dueReplies(state(j), "2030-01-01T00:00:00Z"), []);
});

test("B5-resumable-three-sources", () => {
  const jobs = [job(), sending(), queued(), sent(), markDispatchFailed(sending()),
    receive(queued(), { kind: "sent", messageId: "remote" })].map((j, i) => ({ ...j, id: String(i) }));
  assert.deepEqual(resumable(state(...jobs)), jobs.slice(0, 3));
});

test("B5-three-consecutive-unknown", () => {
  let j = queued();
  for (let count = 1; count <= 3; count++) {
    j = receive(j, { kind: "unknown" }, j.reply.nextAt);
    assert.equal(j.reply.attempts, count);
    assert.equal(j.reply.state, count < 3 ? "pending" : "failed");
  }
  assert.equal(j.reply.code, "SEND_UNCERTAIN");
  assert.deepEqual(dueReplies(state(j), later), []);
  assert.deepEqual(resumable(state(j)), []);
});
