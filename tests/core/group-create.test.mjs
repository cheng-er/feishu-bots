import test from "node:test";
import assert from "node:assert/strict";
import * as core from "../../server/core/index.ts";
import { emptyState, PluginStateSchema } from "../../shared/state.ts";

const at = ms => new Date(Date.parse("2026-01-01T00:00:00Z") + ms).toISOString();
const id = n => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const appId = "cli_current";
const oldApp = "cli_previous";
const openId = "ou_recipient";
const identity = { appId, openId, verifiedAt: at(0) };
const before = (fields = {}) => PluginStateSchema.parse({
  ...emptyState(), f6AppId: appId, verifiedFeishuIdentity: identity, ...fields,
});
const input = (fields = {}) => ({
  appId, agentId: "agent", title: "  A title  ", operationId: id(100), previousOperationId: null, ...fields,
});
const op = (fields = {}) => ({
  id: id(100), uuid: id(100), appId, agentId: "agent", openId, name: "A title",
  chatId: null, external: null, state: "creating", code: null,
  createdAt: at(0), updatedAt: at(0), revision: 1, createAttempts: 1, retryNotBefore: null, ...fields,
});
const action = (operationId = id(100), revision = 1) => ({ operationId, revision });
const rejected = (state, code, retryNotBefore = null) => ({ state, kind: "rejected", code, retryNotBefore });
const binding = (agentId, chatId) => ({ agentId, chatId, ownerOpenId: "ou_other", boundAt: at(0) });
const created = { kind: "created", chatId: "oc_new", external: null };
const unknown = { kind: "unknown", code: "F6_CREATE_UNCERTAIN" };
const reconciliation = op({ state: "needs_reconciliation", revision: 2, code: "F6_CREATE_UNCERTAIN" });

function verify(result, kind, operation) {
  assert.equal(result.kind, kind);
  assert.deepEqual(result.operation, operation);
  assert.deepEqual(result.state.groupCreations.find(entry => entry.id === operation.id), operation);
  assert.deepEqual(PluginStateSchema.parse(result.state), result.state);
}

test("F6a-01 derives the default name and truncates by Unicode code point", () => {
  assert.deepEqual([
    core.F6_GROUP_NAME_MAX, core.F6_HINT_SUPPRESSION_MS, core.F6_DEDUP_WINDOW_MS,
    core.F6_REPLAY_MARGIN_MS, core.F6_OPERATION_LIMIT, core.F6_RATE_LIMIT_DEFAULT_MS,
  ], [60, 60000, 36000000, 60000, 50, 5000]);
  assert.equal(core.groupCreationName(" \t \n"), "Paseo agent");
  assert.equal(core.groupCreationName("  Alpha  "), "Alpha");
  assert.equal(core.groupCreationName("a".repeat(60)), "a".repeat(60));
  assert.equal(core.groupCreationName("a".repeat(59) + "😀!"), "a".repeat(59) + "😀");
  assert.equal(core.groupCreationName("a".repeat(58) + "e\u0301!"), "a".repeat(58) + "e\u0301");
  assert.equal(core.groupCreationName("a".repeat(59) + " Z"), "a".repeat(59));
});

test("F6a-02 creates independent operations for agents with the same name", () => {
  const old = op({ appId: oldApp, agentId: "other", id: id(1), uuid: id(1) });
  const state = before({ groupCreations: [old] });
  const result = core.startGroupCreation(state, input(), at(0));
  verify(result, "started", op());
  assert.deepEqual(result.state.groupCreations, [old, op()]);
  assert.deepEqual(state.groupCreations, [old]);
});

test("F6a-03 rejects a new request when the agent is already bound", () => {
  const state = before({ verifiedFeishuIdentity: null, bindings: [binding("agent", "oc_existing")] });
  assert.deepEqual(core.startGroupCreation(state, input(), at(0)), rejected(state, "F6_AGENT_BOUND"));
});

test("F6a-04 requires the active application and its verified recipient", () => {
  const state = before({ verifiedFeishuIdentity: null });
  assert.deepEqual(core.startGroupCreation(state, input(), at(0)), rejected(state, "F6_IDENTITY_REQUIRED"));
  const valid = before();
  assert.deepEqual(core.startGroupCreation(valid, input({ appId: oldApp }), at(0)), rejected(valid, "F6_APP_CHANGED"));
  const mismatched = { ...valid, verifiedFeishuIdentity: { ...identity, appId: oldApp } };
  assert.deepEqual(core.startGroupCreation(mismatched, input(), at(0)), rejected(mismatched, "F6_IDENTITY_REQUIRED"));
});

test("F6a-05 returns the same active operation and blocks another agent on the app", () => {
  const state = before({ groupCreations: [op()] });
  assert.deepEqual(core.startGroupCreation(state, input(), at(1)), { state, kind: "existing", operation: op() });
  assert.deepEqual(core.startGroupCreation(state, input({ previousOperationId: id(100) }), at(1)),
    { state, kind: "existing", operation: op() });
  assert.deepEqual(core.startGroupCreation(state, input({ agentId: "other" }), at(1)), rejected(state, "F6_ACTIVE"));
});

test("F6a-06 reserves an agent across applications", () => {
  const state = before({ groupCreations: [op({ appId: oldApp })] });
  assert.deepEqual(core.startGroupCreation(state, input(), at(0)), rejected(state, "F6_ACTIVE"));
});

test("F6a-07 rejects a live F1 code and admits an expired one", () => {
  const pair = { agentId: "agent", codeHash: "a".repeat(64), createdAt: at(0), expiresAt: at(1000) };
  const state = before({ pairings: [pair] });
  assert.deepEqual(core.startGroupCreation(state, input(), at(999)), rejected(state, "F6_PAIRING_ACTIVE"));
  verify(core.startGroupCreation(state, input(), at(1000)), "started", op({ createdAt: at(1000), updatedAt: at(1000) }));
});

test("F6a-08 counts every app reservation against the 500 binding slots", () => {
  const bindings = Array.from({ length: 499 }, (_, i) => binding("agent-" + i, "oc_" + i));
  const available = before({ bindings });
  verify(core.startGroupCreation(available, input(), at(0)), "started", op());
  const reserved = before({ bindings, groupCreations: [op({ appId: oldApp, agentId: "other", id: id(1), uuid: id(1) })] });
  assert.deepEqual(core.startGroupCreation(reserved, input(), at(0)), rejected(reserved, "F6_BINDING_LIMIT"));
});

test("F6a-09 evicts the oldest settled record and preserves every active record", () => {
  const history = Array.from({ length: 50 }, (_, i) => op({
    id: id(i), uuid: id(i), appId: "cli_app" + i, agentId: "past-" + i,
    updatedAt: at(i === 1 || i === 3 ? 2 : 3), state: "abandoned",
  }));
  history[0] = { ...history[0], state: "needs_reconciliation", updatedAt: at(0) };
  const state = before({ groupCreations: history });
  const result = core.startGroupCreation(state, input(), at(4));
  const operation = op({ createdAt: at(4), updatedAt: at(4) });
  verify(result, "started", operation);
  assert.deepEqual(result.state.groupCreations, [history[0], ...history.slice(2), operation]);
  const full = before({ groupCreations: history.map(entry => ({ ...entry, state: "needs_reconciliation" })) });
  assert.deepEqual(core.startGroupCreation(full, input(), at(4)), rejected(full, "F6_OPERATION_LIMIT"));
});

test("F6a-10 fails a definitive first refusal and retains an uncertain POST for review", () => {
  const state = before({ groupCreations: [op()] });
  verify(core.applyGroupCreateResult(state, action(), { kind: "rejected", code: "F6_NAME_REJECTED" }, at(1)),
    "updated", op({ state: "failed", code: "F6_NAME_REJECTED", revision: 2, updatedAt: at(1) }));
  verify(core.applyGroupCreateResult(state, action(), unknown, at(2)),
    "updated", { ...reconciliation, updatedAt: at(2) });
  verify(core.markGroupCreationForReview(state, action(), "F6_CREATE_UNCERTAIN", at(3)),
    "updated", { ...reconciliation, updatedAt: at(3) });
});

test("F6a-11 gates a new operation on the initial rate-limit deadline", () => {
  const state = before({ groupCreations: [op()] });
  const limited = core.applyGroupCreateResult(state, action(), { kind: "rate_limited", retryAfterMs: null }, at(100));
  verify(limited, "updated", op({ state: "failed", code: "FEISHU_RATE_LIMIT", revision: 2,
    updatedAt: at(100), retryNotBefore: at(5100) }));
  const request = input({ previousOperationId: id(100), operationId: id(101) });
  assert.deepEqual(core.startGroupCreation(limited.state, request, at(5099)),
    rejected(limited.state, "FEISHU_RATE_LIMIT", at(5100)));
  verify(core.startGroupCreation(limited.state, request, at(5100)), "started",
    op({ id: id(101), uuid: id(101), createdAt: at(5100), updatedAt: at(5100) }));
});

test("F6a-12 replays the original request inside the safe window and keeps a refused replay unresolved", () => {
  const state = before({ groupCreations: [reconciliation] });
  const revision = action(id(100), 2);
  assert.equal(core.groupCreationRetryMode(state, reconciliation, at(35940000)), "same_request");
  assert.equal(core.groupCreationRetryMode(state, reconciliation, at(35940001)), null);
  assert.deepEqual(core.retryGroupCreation(state, revision, at(35940001)), rejected(state, "F6_RETRY_EXPIRED"));
  assert.deepEqual(core.retryGroupCreation(state, revision, at(-1)), rejected(state, "F6_RETRY_EXPIRED"));
  const retry = core.retryGroupCreation(state, revision, at(35940000));
  const replay = op({ revision: 3, createAttempts: 2, updatedAt: at(35940000) });
  verify(retry, "started", replay);
  verify(core.applyGroupCreateResult(retry.state, action(id(100), 3),
    { kind: "rejected", code: "FEISHU_REJECTED" }, at(35940001)),
    "updated", { ...replay, state: "needs_reconciliation", code: "FEISHU_REJECTED", revision: 4, updatedAt: at(35940001) });
  verify(core.applyGroupCreateResult(retry.state, action(id(100), 3),
    { kind: "rate_limited", retryAfterMs: 1000 }, at(35940001)),
    "updated", { ...replay, state: "needs_reconciliation", code: "FEISHU_RATE_LIMIT", revision: 4,
      updatedAt: at(35940001), retryNotBefore: at(35941001) });
});

test("F6a-13 saves the chat before checking membership and puts exceptions into review", () => {
  const state = before({ groupCreations: [op()] });
  const saved = core.applyGroupCreateResult(state, action(), created, at(1));
  const checking = op({ state: "checking_member", chatId: "oc_new", revision: 2, updatedAt: at(1) });
  verify(saved, "updated", checking);
  assert.deepEqual(saved.state.bindings, []);
  verify(core.applyGroupMemberResult(saved.state, action(id(100), 2), { kind: "absent" }, at(2)),
    "updated", { ...checking, state: "needs_reconciliation", code: "F6_MEMBER_UNCONFIRMED", revision: 3, updatedAt: at(2) });
  verify(core.applyGroupMemberResult(saved.state, action(id(100), 2), { kind: "rate_limited", retryAfterMs: 12000 }, at(2)),
    "updated", { ...checking, state: "needs_reconciliation", code: "FEISHU_RATE_LIMIT", revision: 3, updatedAt: at(2),
      retryNotBefore: at(12002) });
  const external = core.applyGroupCreateResult(state, action(), { ...created, external: true }, at(1));
  verify(external, "updated", { ...checking, external: true, state: "needs_reconciliation", code: "F6_EXTERNAL_CHAT" });
  assert.equal(core.groupCreationRetryMode(external.state, external.operation, at(2)), null);
  assert.deepEqual(core.retryGroupCreation(external.state, action(id(100), 2), at(2)),
    rejected(external.state, "F6_EXTERNAL_CHAT"));
});

test("F6a-14 rechecks current app, revision, and both binding keys before atomic commit", () => {
  const checking = op({ state: "checking_member", chatId: "oc_new", revision: 2 });
  const state = before({ groupCreations: [checking] });
  Object.freeze(state.bindings);
  Object.freeze(state.groupCreations[0]);
  Object.freeze(state.groupCreations);
  Object.freeze(state);
  const present = { kind: "present" };
  assert.deepEqual(core.applyGroupMemberResult(state, action(), present, at(1)),
    { state, kind: "existing", operation: checking });
  const switched = before({ f6AppId: oldApp, verifiedFeishuIdentity: null, groupCreations: [checking] });
  assert.deepEqual(core.applyGroupMemberResult(switched, action(id(100), 2), present, at(1)),
    rejected(switched, "F6_APP_CHANGED"));
  for (const conflict of [binding("agent", "oc_elsewhere"), binding("other", "oc_new")]) {
    const blocked = before({ bindings: [conflict], groupCreations: [checking] });
    const result = core.applyGroupMemberResult(blocked, action(id(100), 2), present, at(1));
    verify(result, "updated", { ...checking, state: "needs_reconciliation", code: "F6_BINDING_CONFLICT", revision: 3, updatedAt: at(1) });
    assert.deepEqual(result.state.bindings, [conflict]);
  }
  const result = core.applyGroupMemberResult(state, action(id(100), 2), present, at(1));
  verify(result, "updated", { ...checking, state: "bound", revision: 3, updatedAt: at(1) });
  assert.deepEqual(result.state.bindings, [{ agentId: "agent", chatId: "oc_new", ownerOpenId: openId, boundAt: at(1) }]);
  const unbound = core.removeBinding(result.state, "oc_new").state;
  assert.deepEqual(core.applyGroupMemberResult(unbound, action(id(100), 2), present, at(2)),
    { state: unbound, kind: "existing", operation: result.operation });
  assert.deepEqual(unbound.bindings, []);
});

test("F6a-15 resolves old create clicks by append order and rejects evicted IDs", () => {
  const past = op({ id: id(1), uuid: id(1), state: "failed", updatedAt: at(2) });
  const latest = op({ state: "abandoned", updatedAt: at(1) });
  const state = before({ groupCreations: [past, latest] });
  for (const previousOperationId of [id(1), null]) {
    assert.deepEqual(core.startGroupCreation(state, input({ previousOperationId }), at(3)),
      { state, kind: "existing", operation: latest });
  }
  assert.deepEqual(core.startGroupCreation(state, input({ previousOperationId: id(2) }), at(3)),
    rejected(state, "F6_OPERATION_STALE"));
  const request = input({ previousOperationId: id(100), operationId: id(101) });
  verify(core.startGroupCreation(state, request, at(3)), "started",
    op({ id: id(101), uuid: id(101), createdAt: at(3), updatedAt: at(3) }));
});

test("F6a-16 retries known groups by membership only and abandons old app reservations", () => {
  const known = { ...reconciliation, chatId: "oc_new", retryNotBefore: at(10000) };
  const state = before({ groupCreations: [known] });
  assert.deepEqual(core.abandonGroupCreation(state, action(), at(1)), { state, kind: "existing", operation: known });
  assert.equal(core.groupCreationRetryMode(state, known, at(9999)), null);
  assert.deepEqual(core.retryGroupCreation(state, action(id(100), 2), at(9999)), rejected(state, "FEISHU_RATE_LIMIT", at(10000)));
  assert.equal(core.groupCreationRetryMode(state, known, at(36000001)), "check_member");
  verify(core.retryGroupCreation(state, action(id(100), 2), at(36000001)), "started",
    { ...known, state: "checking_member", code: null, revision: 3, retryNotBefore: null, updatedAt: at(36000001) });
  const replacedIdentity = before({ verifiedFeishuIdentity: { ...identity, openId: "ou_new" }, groupCreations: [known] });
  assert.deepEqual(core.retryGroupCreation(replacedIdentity, action(id(100), 2), at(10000)),
    rejected(replacedIdentity, "F6_IDENTITY_REQUIRED"));
  const old = { ...known, appId: oldApp };
  const switched = before({ groupCreations: [old] });
  assert.deepEqual(core.retryGroupCreation(switched, action(id(100), 2), at(10000)), rejected(switched, "F6_APP_CHANGED"));
  const abandoned = core.abandonGroupCreation(switched, action(id(100), 2), at(10000));
  verify(abandoned, "updated", { ...old, state: "abandoned", revision: 3, updatedAt: at(10000) });
  assert.deepEqual(abandoned.state.bindings, []);
  assert.equal(core.startGroupCreation(abandoned.state, input({ operationId: id(101) }), at(10000)).kind, "started");
});

test("F6a-17 suppresses known groups and unknown operations only during the original 60 seconds", () => {
  const known = before({ groupCreations: [op({ state: "checking_member", chatId: "oc_new" })] });
  assert.equal(core.suppressUnboundHint(known, appId, "oc_new", at(120000)), true);
  assert.equal(core.suppressUnboundHint(known, appId, "oc_other", at(1000)), false);
  assert.equal(core.suppressUnboundHint(known, oldApp, "oc_new", at(1000)), false);
  const replayed = before({ groupCreations: [{ ...reconciliation, updatedAt: at(50000), createAttempts: 2 }] });
  assert.equal(core.suppressUnboundHint(replayed, appId, "oc_other", at(59999)), true);
  assert.equal(core.suppressUnboundHint(replayed, appId, "oc_other", at(60000)), false);
  assert.equal(core.suppressUnboundHint(replayed, appId, "oc_other", at(60001)), false);
  const terminal = before({ groupCreations: [op({ state: "abandoned" })] });
  assert.equal(core.suppressUnboundHint(terminal, appId, "oc_other", at(1)), false);
});
