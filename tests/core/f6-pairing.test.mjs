import test from "node:test";
import assert from "node:assert/strict";
import * as core from "../../server/core/index.ts";
import { emptyState, PluginStateSchema } from "../../shared/state.ts";

const now = "2026-01-01T00:00:00.000Z";
const earlier = "2025-12-31T23:59:59.000Z";
const expiresAt = "2026-01-01T00:10:00.000Z";
const codeHash = "a".repeat(64);
const appId = "cli_current";
const oldApp = "cli_previous";
const id = "00000000-0000-4000-8000-000000000001";
const reserved = {
  id, uuid: id, appId: oldApp, agentId: "reserved", openId: "ou_recipient", name: "A group",
  chatId: null, external: null, state: "creating", code: null, revision: 1, createAttempts: 1,
  createdAt: earlier, updatedAt: earlier, retryNotBefore: null,
};
const before = (fields = {}) => PluginStateSchema.parse({
  ...emptyState(), f6AppId: appId, groupCreations: [reserved], ...fields,
});
const message = { chatId: "oc_group", senderOpenId: "ou_member", senderType: "user", candidateHash: codeHash };
const attempt = state => core.attemptPairing(state, message, now);
const blocked = state => ({ state, outcome: { kind: "rejected", reason: "F6_ACTIVE" } });

test("F6a-18 guards F1 issuance for a globally reserved agent", () => {
  const state = before();
  assert.throws(() => core.addPairing(state, { agentId: "reserved", codeHash }, now), { code: "F6_ACTIVE" });
  assert.equal(core.hasGroupCreationReservation(state, "reserved"), true);
  assert.deepEqual(state.pairings, []);
  assert.equal(core.hasGroupCreationReservation(state, "available"), false);
  assert.deepEqual(core.addPairing(state, { agentId: "available", codeHash }, now).pairings,
    [{ agentId: "available", codeHash, createdAt: now, expiresAt }]);
});

test("F6a-19 rejects a reserved agent's live code without consuming it or changing failures", () => {
  const state = before({
    pairings: [{ agentId: "reserved", codeHash, createdAt: earlier, expiresAt }],
    pairLocks: [{ chatId: "oc_group", failures: [earlier], lockedUntil: null }],
  });
  const result = attempt(state);
  assert.deepEqual(result, blocked(state));
  assert.strictEqual(result.state, state);
  const locked = before({ ...state, pairLocks: [{ chatId: "oc_group", failures: [], lockedUntil: expiresAt }] });
  assert.deepEqual(attempt(locked), blocked(locked));
});

test("F6a-20 skips pairing-shaped messages in the current app's known group", () => {
  const known = { ...reserved, chatId: "oc_group", state: "checking_member" };
  const pairing = { agentId: "available", codeHash, createdAt: earlier, expiresAt };
  const state = before({ groupCreations: [{ ...known, appId }], pairings: [pairing] });
  assert.deepEqual(attempt(state), blocked(state));
  assert.deepEqual(core.attemptPairing(state, { ...message, candidateHash: "b".repeat(64) }, now), blocked(state));
  const binding = { agentId: "already-linked", chatId: "oc_group", ownerOpenId: "ou_member", boundAt: earlier };
  const bound = before({ ...state, bindings: [binding] });
  assert.deepEqual(core.attemptPairing(bound, { ...message, candidateHash: null }, now), { state: bound, outcome: { kind: "pass" } });
  for (const groupCreations of [[known], [{ ...reserved, appId }]]) {
    const available = before({ groupCreations, pairings: [pairing] });
    assert.deepEqual(attempt(available).outcome, { kind: "paired", agentId: "available", chatId: "oc_group", previous: null });
  }
});

test("F6a-21 charges F1 net-new bindings for capacity and permits a move at the limit", () => {
  const bindings = Array.from({ length: 499 }, (_, i) => ({
    agentId: "agent-" + i, chatId: "oc_" + i, ownerOpenId: "ou_existing", boundAt: earlier,
  }));
  const pairing = { agentId: "available", codeHash, createdAt: earlier, expiresAt };
  const state = before({ bindings, pairings: [pairing] });
  const result = attempt(state);
  assert.deepEqual(result.outcome, { kind: "rejected", reason: "BINDING_LIMIT" });
  assert.deepEqual(result.state, state);
  const moving = before({ bindings, pairings: [{ ...pairing, agentId: "agent-0" }] });
  const moved = attempt(moving);
  assert.deepEqual(moved.outcome, { kind: "paired", agentId: "agent-0", chatId: "oc_group", previous: bindings[0] });
  assert.deepEqual(moved.state.bindings, [...bindings.slice(1),
    { agentId: "agent-0", chatId: "oc_group", ownerOpenId: "ou_member", boundAt: now }]);
  assert.deepEqual(PluginStateSchema.parse(moved.state), moved.state);
});
