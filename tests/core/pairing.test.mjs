import test from "node:test";
import assert from "node:assert/strict";
import * as core from "../../server/core/index.ts";
import { PluginStateSchema, emptyState } from "../../shared/state.ts";
import { UserFacingError } from "../../server/core/errors.ts";

test("P1-pairing-constants", () => {
  assert.equal(core.PAIR_CODE_ALPHABET, "23456789ABCDEFGHJKLMNPQRSTUVWXYZ");
  assert.deepEqual([core.PAIR_TTL_MS, core.PAIR_WINDOW_MS, core.PAIR_LOCK_MS,
    core.PAIR_MAX_FAILURES, core.HINT_INTERVAL_MS], [600000, 600000, 600000, 5, 600000]);
});

function freeze(value) {
  if (value && typeof value === "object") {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

const at = ms => new Date(Date.parse("2026-01-01T00:00:00Z") + ms).toISOString();
const now = at(0);
const hash = id => id.toString(16).padStart(64, "0");
const pairing = (id = 1, expiresAt = at(600000)) => ({
  agentId: "agent-" + id, codeHash: hash(id), createdAt: now, expiresAt,
});
const binding = (chatId = "chat", agentId = "agent-1") => ({ chatId, agentId, ownerOpenId: "owner", boundAt: at(-1000) });
const lock = (chatId, failures, lockedUntil = null) => ({ chatId, failures, lockedUntil });
const state = (overrides = {}) => freeze({ ...emptyState(), ...overrides });
const attempt = (before, input = {}, time = now) => {
  const result = core.attemptPairing(freeze(before), freeze({
    chatId: "chat", senderOpenId: "sender", senderType: "user", candidateHash: hash(1), ...input,
  }), time);
  PluginStateSchema.parse(result.state);
  return result;
};
const rejected = reason => ({ kind: "rejected", reason });
const pass = { kind: "pass" };
const job = { id: "job", chatId: "old", agentId: "agent-1", text: "message", createdAt: now,
  dispatch: "pending", after: null, reply: null };

test("P2-raw-code-alphabet-and-mix", () => {
  for (const char of core.PAIR_CODE_ALPHABET) assert.ok(core.isPairCode("ABCD234" + char));
  for (const raw of ["ABCDEFGH", "23456789", "abcd2345", "ABCD234", "ABCD23456", "ABCD-2345",
    "ABCD23I5", "ABCD23O5", "ABCD2305", "ABCD2315"]) assert.equal(core.isPairCode(raw), false, raw);
});

test("P3-format-valid-only", () => {
  assert.equal(core.formatPairCode("ABCD2345"), "ABCD-2345");
  for (const raw of ["PASSWORD", "abcd2345", "ABCD-2345"]) {
    assert.throws(() => core.formatPairCode(raw), { message: "INVALID_PAIR_CODE" });
  }
});

test("P4-normalize-candidates", () => {
  for (const text of [" abcd-2345 ", "ＡＢＣＤ－２３４５", "ABCD 2345", "ＡＢＣＤ　２３４５",
    "\nABCD-2345\r\n", "abcd2345"]) assert.equal(core.pairCandidate(text), "ABCD2345", text);
  for (const text of ["PASSWORD", "ABCD-23O5", "AB-CD2345", "ABC-D2345", "ABC2345", "ABCDE23456",
    "23456789", "ABCD-23I5", "ABCD-2305", "ABCD-2315"]) assert.equal(core.pairCandidate(text), null, text);
});

test("P5-prune-inclusive-boundaries", () => {
  const before = state({ pairings: [pairing(1, at(-1)), pairing(2, now), pairing(3, at(1))],
    pairLocks: [lock("expired", [at(-600000)], now), lock("live", [at(-600001), at(-599999)], at(-1)),
      lock("locked", [], at(1))] });
  assert.deepEqual(core.prunePairing(before, now), { ...before, pairings: [pairing(3, at(1))],
    pairLocks: [lock("live", [at(-599999)]), lock("locked", [], at(1))] });
});

const add = (before, id, code = id) => core.addPairing(before, freeze({ agentId: "agent-" + id, codeHash: hash(code) }), now);
test("P6-replace-collide-and-limit", () => {
  const codes = Array.from({ length: 50 }, (_, index) => pairing(index));
  const full = state({ pairings: codes });
  assert.deepEqual(add(full, 0, 99).pairings, [...codes.slice(1), { ...pairing(0), codeHash: hash(99) }]);
  assert.deepEqual(add(full, 0).pairings.at(-1), pairing(0));
  assert.throws(() => add(full, 50, 1), { message: "DUPLICATE_CODE" });
  assert.throws(() => add(full, 50), error => error instanceof UserFacingError && error.code === "PAIRING_LIMIT");
  const expired = state({ pairings: [pairing(0, now), ...codes.slice(1)] });
  assert.deepEqual(add(expired, 50, 0).pairings, [...codes.slice(1), { ...pairing(50), codeHash: hash(0) }]);
});

test("P7-cancel-after-pruning", () => {
  const before = state({ pairings: [pairing(1, now), pairing(2), pairing(3)] });
  for (const [id, removed, kept] of [[1, false, [2, 3]], [2, true, [3]], [4, false, [2, 3]]]) {
    assert.deepEqual(core.cancelPairing(before, "agent-" + id, now),
      { state: { ...before, pairings: kept.map(i => pairing(i)) }, removed });
  }
});

test("P8-remove-only-chat-binding", () => {
  const before = state({ bindings: [binding("old"), binding("other", "other-agent")], jobs: [job], pairings: [pairing()] });
  assert.deepEqual(core.removeBinding(before, "old"), { state: { ...before, bindings: before.bindings.slice(1) },
    removed: binding("old") });
  assert.deepEqual(core.removeBinding(before, "absent"), { state: before, removed: null });
});

test("P9-non-user-and-null-candidate-pass-without-pruning", () => {
  const before = state({ pairings: [pairing(1, now)] });
  for (const input of [{ senderType: "app" }, { senderType: "unknown" }, { candidateHash: null }]) {
    const result = attempt(before, input);
    assert.equal(result.state, before);
    assert.deepEqual(result.outcome, pass);
  }
});

test("P9-locked-owner-pass-and-non-owner-locked", () => {
  const before = state({ bindings: [binding()], pairings: [pairing()], pairLocks: [lock("chat", [], at(1))] });
  assert.deepEqual(attempt(before, { senderOpenId: "owner" }), { state: before, outcome: pass });
  assert.deepEqual(attempt(before), { state: before, outcome: rejected("LOCKED") });
  assert.equal(attempt(before, {}, at(1)).outcome.kind, "paired");
});

test("P9-owner-unmatched-pass", () => {
  const before = state({ bindings: [binding()], pairLocks: [lock("chat", [now])] });
  assert.deepEqual(attempt(before, { senderOpenId: "owner" }), { state: before, outcome: pass });
});

test("P9-chat-taken-keeps-code", () => {
  const before = state({ bindings: [binding("chat", "other")], pairings: [pairing()], pairLocks: [lock("chat", [now])] });
  assert.deepEqual(attempt(before), { state: before, outcome: rejected("CHAT_TAKEN") });
});

for (const [label, previous] of [["none", null], ["same-chat", binding()], ["other-chat", binding("old")]]) {
  test("P9-paired-previous-" + label, () => {
    const other = binding("unrelated", "agent-2");
    const before = state({ bindings: previous ? [previous, other] : [other], pairings: [pairing(), pairing(2)],
      pairLocks: [lock("chat", [now]), lock("unrelated", [now])], jobs: [job] });
    const result = attempt(before);
    assert.deepEqual(result, {
      state: { ...before, pairings: [pairing(2)], bindings: [other, { chatId: "chat", agentId: "agent-1",
        ownerOpenId: "sender", boundAt: now }], pairLocks: [lock("unrelated", [now])] },
      outcome: { kind: "paired", agentId: "agent-1", chatId: "chat", previous },
    });
  });
}

test("P9-invalid-at-expiry-and-lock-on-fifth-in-window", () => {
  let before = state({ pairings: [pairing(1, now)], pairLocks: [lock("chat", [at(-600001), at(-600000)])] });
  const failures = [];
  for (let i = 0; i < 5; i++) {
    const result = attempt(before, {}, at(i));
    failures.push(at(i));
    assert.deepEqual(result.outcome, rejected(i === 4 ? "LOCKED_NOW" : "INVALID"));
    assert.deepEqual(result.state.pairLocks, [i === 4 ? lock("chat", [], at(600004)) : lock("chat", failures)]);
    assert.deepEqual(result.state.pairings, []);
    before = result.state;
  }
});

for (const allLocked of [false, true]) {
  test("P9-evict-" + (allLocked ? "earliest-lock" : "oldest-last-failure"), () => {
    const entries = Array.from({ length: 500 }, (_, i) => lock("c" + i, [], at(1000 + i)));
    if (allLocked) entries[200] = lock("c200", [], at(1));
    else {
      entries[199] = lock("c199", [at(-2000), at(-10)]);
      entries[200] = lock("c200", [at(-100)]);
    }
    const result = attempt(state({ pairLocks: entries }));
    assert.deepEqual(result.outcome, rejected("INVALID"));
    assert.deepEqual(result.state.pairLocks, [...entries.filter(l => l.chatId !== "c200"), lock("chat", [now])]);
  });
}

const mention = (openId, mentionedType) => ({ key: "@key", name: null, openId, mentionedType });
test("P10-mentions-by-id-or-fallback-type", () => {
  const mentions = freeze([mention(null, "unknown"), mention("id", "user"), mention("other", "bot")]);
  assert.equal(core.mentionsBot(mentions, "id"), true);
  assert.equal(core.mentionsBot(mentions, "missing"), false);
  assert.equal(core.mentionsBot(mentions, null), true);
  assert.equal(core.mentionsBot(freeze([mention(null, "unknown")]), null), false);
});

test("P11-unbound-hint-user-p2p-or-mention", () => {
  for (const senderType of ["user", "app", "unknown"]) {
    for (const chatType of ["p2p", "group"]) {
      for (const mentioned of [false, true]) {
        const message = freeze({ senderType, chatType, senderOpenId: "sender", chatId: "chat",
          messageId: "msg", text: "hello", createdAt: now, mentions: mentioned ? [mention("bot", "bot")] : [] });
        assert.equal(core.wantsUnboundHint(message, "bot"), senderType === "user" && (chatType === "p2p" || mentioned));
      }
    }
  }
});

test("P12-live-public-fields-in-expiry-order", () => {
  const before = state({ pairings: [pairing(1, at(2)), pairing(2, now), pairing(3, at(1))] });
  assert.deepEqual(core.pairingsView(before, now), [{ agentId: "agent-3", expiresAt: at(1) },
    { agentId: "agent-1", expiresAt: at(2) }]);
});

test("P5-P6-P7-P9-P12-invalid-time", () => {
  const before = state();
  for (const call of [() => core.prunePairing(before, "bad"),
    () => core.addPairing(before, freeze({ agentId: "agent-1", codeHash: hash(1) }), "bad"),
    () => core.cancelPairing(before, "agent-1", "bad"), () => attempt(before, {}, "bad"),
    () => core.pairingsView(before, "bad")]) assert.throws(call, { message: "INVALID_TIME" });
});

test("P3-P4-P6-P9-P12-code-to-binding-and-replay", () => {
  const code = core.formatPairCode("ABCD2345");
  const issued = add(state(), 1);
  assert.equal(core.pairCandidate(code.toLowerCase()), "ABCD2345");
  // Both adapter hash operations are represented by the same synthetic digest.
  const result = attempt(issued, { candidateHash: hash(1) });
  assert.equal(result.outcome.kind, "paired");
  assert.deepEqual(result.state.bindings, [{ agentId: "agent-1", chatId: "chat", ownerOpenId: "sender", boundAt: now }]);
  assert.deepEqual(core.pairingsView(freeze(result.state), now), []);
  assert.deepEqual(attempt(result.state, { chatId: "elsewhere" }).outcome, rejected("INVALID"));
});

const fullBindings = Array.from({ length: 500 }, (_, i) => binding("chat-" + i, "agent-" + i));

test("P9-binding-limit-keeps-code", () => {
  const activeCode = pairing(500);
  const before = state({ bindings: fullBindings, pairings: [activeCode, pairing(501, now)],
    pairLocks: [lock("chat", [at(-600000), at(-1)])] });
  const result = attempt(before, { candidateHash: activeCode.codeHash });
  assert.deepEqual(result.outcome, rejected("BINDING_LIMIT"));
  assert.deepEqual(result.state, { ...before, pairings: [activeCode], pairLocks: [lock("chat", [at(-1)])] });
});

for (const [label, chatId] of [["move-chat", "new-chat"], ["change-owner", "chat-1"]]) {
  test("P9-binding-limit-allows-" + label, () => {
    const before = state({ bindings: fullBindings, pairings: [pairing()] });
    const previous = fullBindings[1];
    const result = attempt(before, { chatId });
    assert.deepEqual(result.outcome, { kind: "paired", agentId: "agent-1", chatId, previous });
    assert.deepEqual(result.state, { ...before, pairings: [], bindings: [
      ...fullBindings.filter(b => b !== previous), { agentId: "agent-1", chatId, ownerOpenId: "sender", boundAt: now },
    ] });
  });
}

// Before U1, embedded zero-width characters (except BOM) and non-ASCII dashes
// surviving NFKC returned null. BOM and the compatibility small hyphen already worked.
for (const point of [0x200b, 0x200c, 0x200d, 0x2060, 0xfeff]) {
  test("U1-P4-zero-width-" + point.toString(16), () => {
    assert.equal(core.pairCandidate("ABC" + String.fromCodePoint(point) + "D2345"), "ABCD2345");
  });
}
for (const point of [0x2010, 0x2011, 0x2012, 0x2013, 0x2014, 0x2015, 0x2212, 0x30fc, 0xfe58, 0xfe63, 0xff0d]) {
  test("U1-P4-hyphen-" + point.toString(16), () => {
    assert.equal(core.pairCandidate("ABCD" + String.fromCodePoint(point) + "2345"), "ABCD2345");
  });
}
