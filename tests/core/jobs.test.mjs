import test from "node:test";
import assert from "node:assert/strict";
import { JobSchema, ReplySchema, emptyState } from "../../shared/state.ts";
import * as core from "../../server/core/index.ts";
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
    text: "in", dispatch: "pending", reply: null, after: null, card: null });
  assert.deepEqual(sending(), { ...initial, dispatch: "sending", after });
  assert.deepEqual(sent(), { ...sending(), dispatch: "sent" });
  assert.deepEqual(markDispatchFailed(sending()), { ...sending(), dispatch: "failed", after: null });
});

test("B5-queue-send-reject", () => {
  const j = queued();
  assert.deepEqual(j, { ...sent(), reply: { text: "out", state: "pending", attempts: 0,
    nextAt: now, code: null, messageId: null, cardsSent: 0, outcome: "reply" } });
  const delivered = receive(j, { kind: "sent", messageId: "remote" });
  assert.deepEqual(delivered.reply, { ...j.reply, state: "sent", messageId: "remote", cardsSent: 1 });
  const rejected = receive(j, { kind: "rejected", code: "FEISHU_42" });
  assert.deepEqual(rejected.reply, { ...j.reply, state: "failed", code: "FEISHU_42" });
  assert.deepEqual(dueReplies(state(sent(), delivered, rejected), later), []);
});

test("B5-U1-backoff-before-increment-and-due", () => {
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

test("B5-resumable-dispatch-and-reply-states", () => {
  const jobs = [job(), sending(), queued(), sent(), markDispatchFailed(sending()),
    receive(queued(), { kind: "sent", messageId: "remote" })].map((j, i) => ({ ...j, id: String(i) }));
  assert.deepEqual(resumable(state(...jobs)), jobs.slice(0, 4));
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

const limited = { kind: "rate_limited", retryAfterMs: 60000 };
const results = [limited, { kind: "unknown" }, { kind: "sent", messageId: "out" },
  { kind: "rejected", code: "FEISHU_42" }];

test("B5-rate-limit-cap", () => {
  let j = queued();
  for (let i = 1; i < 50; i++) {
    j = receive(j, limited, j.reply.nextAt);
    assert.equal(j.reply.state, "pending");
    assert.equal(j.reply.attempts, i);
  }
  const last = receive(j, limited, j.reply.nextAt);
  assert.equal(last.reply.state, "failed");
  assert.equal(last.reply.code, "FEISHU_RATE_LIMIT");
  assert.equal(core.MAX_REPLY_ATTEMPTS, 50);
  assert.equal(last.reply.attempts, core.MAX_REPLY_ATTEMPTS);
  assert.equal(last.reply.nextAt, j.reply.nextAt);
  assert.deepEqual(ReplySchema.parse(last.reply), last.reply);
  assert.deepEqual(dueReplies(state(last), "2030-01-01T00:00:00Z"), []);
});

test("B5-U2-third-unknown-at-total-cap-is-uncertain", () => {
  const j = queued();
  for (const [code, expected] of [[null, "FEISHU_RATE_LIMIT"], ["UNKNOWN_1", "FEISHU_RATE_LIMIT"],
    ["UNKNOWN_2", "SEND_UNCERTAIN"]]) {
    const next = receive({ ...j, reply: { ...j.reply, attempts: 49, code } }, { kind: "unknown" });
    assert.equal(next.reply.attempts, 50);
    assert.equal(next.reply.state, "failed");
    assert.equal(next.reply.code, expected);
    assert.equal(next.reply.nextAt, j.reply.nextAt);
  }
});

test("B5-terminal-reply-unchanged", () => {
  for (const outcome of [{ kind: "sent", messageId: "original" }, { kind: "rejected", code: "FEISHU_1" }]) {
    const terminal = receive(receive(queued(), limited), outcome);
    for (const result of results) assert.equal(receive(terminal, result), terminal);
  }
});

test("B5-transitions-preserve-job-schema", () => {
  for (const j of [job(), sending(), sent(), markDispatchFailed(sending()), queued()]) JobSchema.parse(j);
  const base = queued();
  // Include pending snapshots written before the retry ceiling was introduced.
  for (let attempts = 0; attempts <= 1000; attempts++) {
    for (const code of [null, "UNKNOWN_1", "UNKNOWN_2"]) {
      const pending = JobSchema.parse({ ...base, reply: { ...base.reply, attempts, code } });
      for (const result of results) {
        const next = JobSchema.parse(receive(pending, result));
        if (attempts >= core.MAX_REPLY_ATTEMPTS && (result.kind === "rate_limited" || result.kind === "unknown")) {
          assert.equal(next.reply.attempts, attempts);
          assert.equal(next.reply.state, "failed");
          assert.equal(next.reply.code, "FEISHU_RATE_LIMIT");
        }
      }
    }
  }
});

test("B5-U3-multicard-resume", () => {
  const cards = core.renderReply("x".repeat(40000));
  assert.equal(cards.length, 3);
  let j = freeze(queueReply(sent(), "x".repeat(40000), now));
  const indices = [];
  const send = (result, time) => {
    const index = j.reply.cardsSent;
    indices.push(index);
    j = freeze(JobSchema.parse(core.applyCardResult(j, index, cards.length, freeze(result), time)));
  };
  send({ kind: "sent", messageId: "first" }, later);
  assert.equal(j.reply.nextAt, later);
  assert.equal(j.reply.state, "pending");
  send(limited, later);
  assert.equal(j.reply.cardsSent, 1);
  assert.deepEqual(dueReplies(state(j), later), []);
  const retry = j.reply.nextAt;
  [j] = dueReplies(state(JobSchema.parse(JSON.parse(JSON.stringify(j)))), retry);
  assert.throws(() => core.applyCardResult(j, 0, 3, limited, retry), { message: "ILLEGAL_TRANSITION" });
  send({ kind: "sent", messageId: "second" }, retry);
  assert.equal(j.reply.attempts, 1);
  send({ kind: "sent", messageId: "third" }, retry);
  assert.deepEqual(indices, [0, 1, 1, 2]);
  assert.equal(j.reply.messageId, "first");
  assert.equal(j.reply.cardsSent, 3);
  assert.equal(j.reply.state, "sent");
  assert.deepEqual(dueReplies(state(j), retry), []);
  assert.throws(() => core.applyCardResult(j, 2, 3, limited, retry), { message: "ILLEGAL_TRANSITION" });
});

test("B5-U3-card-uuid", () => {
  assert.equal(core.cardUuid("message", 2), "message:2");
  assert.equal(core.cardUuid("a".repeat(48), 0), "a".repeat(48) + ":0");
  const id = "long".repeat(32);
  const keys = [core.cardUuid(id, 0), core.cardUuid(id, 1), core.cardUuid(id + "b", 0)];
  assert.equal(keys[0], core.cardUuid(id, 0));
  assert.equal(new Set(keys).size, 3);
  assert.ok(keys.every(key => key.length <= 50));
});

test("B5-U4-utf16-truncation", () => {
  for (const [limit, build] of [[12000, text => createJob({ ...message, text }, "a", now)],
    [60000, text => queueReply(sent(), text, now)]]) {
    for (const [input, expected] of [["a".repeat(limit - 1) + "😀", "a".repeat(limit - 1)],
      ["a".repeat(limit - 2) + "😀b", "a".repeat(limit - 2) + "😀"]]) {
      const j = JobSchema.parse(build(input));
      assert.equal((j.reply ?? j).text, expected);
    }
  }
});

test("B5-U5-U6-illegal-transitions", () => {
  const failed = markDispatchFailed(sending());
  const invalid = { message: "ILLEGAL_TRANSITION" };
  for (const j of [sending(), sent(), failed]) assert.throws(() => markSending(j, after), invalid);
  for (const j of [job(), sent(), failed]) {
    assert.throws(() => markSent(j), invalid);
    if (j.dispatch !== "pending") assert.throws(() => markDispatchFailed(j), invalid);
  }
  for (const j of [job(), sending(), queued(), receive(queued(), results[2]), receive(queued(), results[3])]) {
    assert.throws(() => queueReply(j, "replacement", now), invalid);
  }
  assert.throws(() => applySendResult(sent(), limited, now), invalid);
});

test("B5-W1-empty-reply", () => {
  for (const text of ["", " \t\n ", "\u200B\u2060", " ".repeat(60000) + "x"]) {
    assert.throws(() => queueReply(sent(), text, now), { message: "EMPTY_REPLY" });
  }
});

test("B5-N2-retry-duration-and-invalid-time", () => {
  for (const [wait, expected] of [[NaN, 1000], [Infinity, 1000], [-1, 1000], [1e20, 3600000]]) {
    const next = receive(queued(), { kind: "rate_limited", retryAfterMs: wait });
    assert.equal(Date.parse(next.reply.nextAt) - Date.parse(now), expected);
  }
  const bad = "invalid";
  for (const call of [() => createJob(message, "a", bad), () => queueReply(sent(), "out", bad),
    () => dueReplies(state(), bad), () => receive(queued(), results[2], bad)]) {
    assert.throws(call, { message: "INVALID_TIME" });
  }
});

test("B5-K1d-resumable-sent-without-reply", () => {
  assert.deepEqual(resumable(state(sent())), [sent()]);
});

test("B5-K1d-failed-dispatch-reply", () => {
  for (const source of [job(), sending()]) {
    const failed = markDispatchFailed(source);
    assert.equal(failed.after, null);
    const errorCard = queueReply(failed, "Unavailable", now);
    assert.deepEqual(dueReplies(state(errorCard), now), [errorCard]);
    assert.equal(receive(errorCard, limited).reply.attempts, 1);
  }
});

test("F3-S-old-job-loads-with-card-and-outcome-defaults", () => {
  const old = { id: "m", chatId: "c", agentId: "a", text: "in", createdAt: "2026-01-01T00:00:00.000Z",
    dispatch: "sent", after: { epoch: "e", seq: 1 },
    reply: { text: "out", state: "sent", attempts: 0, cardsSent: 1, nextAt: "2026-01-01T00:00:00.000Z", code: null, messageId: "x" } };
  const job = JobSchema.parse(old);
  assert.equal(job.card, null);
  assert.equal(job.reply.outcome, "reply");
  assert.equal(queueReply({ ...job, reply: null }, "t", "2026-01-01T00:00:00.000Z", "interrupted").reply.outcome, "interrupted");
});
