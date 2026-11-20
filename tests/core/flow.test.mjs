import test from "node:test";
import assert from "node:assert/strict";
import * as core from "../../server/core/index.ts";
import { emptyState, PluginStateSchema } from "../../shared/state.ts";

const now = "2026-01-01T00:00:00Z";
const owner = { chatId: "c", ownerOpenId: "u", agentId: "a", boundAt: now };
const msg = { chatId: "c", senderOpenId: "u", senderType: "user", text: "hello",
  chatType: "group", messageId: "m", mentions: [], createdAt: now };

test("B3-route-precedence", () => {
  for (const [overrides, reason] of [
    [{ senderType: "app", chatId: "-", senderOpenId: "-", text: "" }, "NOT_USER"],
    [{ senderType: "unknown" }, "NOT_USER"],
    [{ chatId: "-", senderOpenId: "-", text: "" }, "UNBOUND_CHAT"],
    [{ senderOpenId: "-", text: "" }, "NOT_OWNER"],
    [{ text: " \t\n" }, "EMPTY"],
  ]) assert.deepEqual(core.route({ ...msg, ...overrides }, [owner]), { kind: "ignore", reason });
  assert.deepEqual(core.route(msg, [owner]), { kind: "dispatch", agentId: "a" });
});

test("B4-remember-bounded-history", () => {
  const seen = Object.freeze(Array.from({ length: 1000 }, (_, i) => String(i)));
  const next = core.remember(seen, "new");
  assert.deepEqual(next, [...seen.slice(1), "new"]);
  assert.ok(core.isSeen(next, "new"));
  assert.equal(core.isSeen(next, "0"), false);
  assert.deepEqual(core.remember(next, "last", 2), ["new", "last"]);
  assert.deepEqual(core.remember([], "x", 0), []);
});

test("B6-backoff-table", () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 100].map(core.backoff), [1000, 3000, 5000, 10000, 30000, 30000, 30000]);
});

test("B3-N6-invisible-only", () => {
  assert.deepEqual(core.route({ ...msg, text: "\u200B\u200C\u200D\u2060\uFEFF \n" }, [owner]),
    { kind: "ignore", reason: "EMPTY" });
});

test("B4-N8-empty-id-copy", () => {
  const input = Object.freeze(["kept"]);
  const output = core.remember(input, "", 0);
  assert.deepEqual(output, input);
  assert.notEqual(output, input);
});

test("B6-N3-backoff-index", () => {
  assert.deepEqual([NaN, -Infinity, -1, 0.5, 1.9, Infinity].map(core.backoff),
    [1000, 1000, 1000, 1000, 3000, 30000]);
});

test("B5-core-message-to-delivery", () => {
  const state = emptyState();
  state.bindings.push(owner);
  const mention = { key: "@bot", openId: "b", mentionedType: "bot", name: null };
  const message = { ...msg, text: core.stripMentions("@bot hello", [mention], "b") };
  assert.equal(core.isSeen(state.seen, message.messageId), false);
  const decision = core.route(message, state.bindings);
  assert.equal(decision.kind, "dispatch");
  state.seen = core.remember(state.seen, message.messageId);
  const job = core.createJob(message, decision.agentId, now);
  assert.equal(job.text, "hello");
  const receipt = core.markSending(job, { epoch: "e", seq: 0 });
  state.jobs = [core.queueReply(core.markSent(receipt), "reply", now)];
  const [pending] = core.dueReplies(state, now);
  const [card] = core.renderReply(pending.reply.text);
  assert.equal(card.body.elements[0].content, "reply");
  state.jobs = [core.applySendResult(pending, { kind: "sent", messageId: "out" }, now)];
  assert.equal(PluginStateSchema.parse(state).jobs[0].reply.messageId, "out");
  assert.deepEqual(core.resumable(state), []);
});
