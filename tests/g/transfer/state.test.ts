import assert from "node:assert/strict";
import test from "node:test";
import { emptyState, PluginStateSchema } from "../../../shared/state.ts";
import { GRequestRecordSchema } from "../../../shared/g-common.ts";
import { GTransferRecordSchema } from "../../../shared/g-transfer.ts";

const scope = {
  agentId: "agent-question", chatId: "oc_question", boundAt: "2026-01-01T00:00:00.000Z",
  appId: "cli_transfer1", operation: "transfer", requestId: "20000000-0000-4000-8000-000000000001",
};
const fingerprint = "b".repeat(64);
const legacy = { version: 1 as const, bindings: [], seen: [], jobs: [] };
const states = [
  { status: "started" as const },
  { status: "queued" as const },
  { status: "confirmed" as const },
  { status: "rejected" as const, code: "AGENT_GONE" as const, retryAfterMs: null },
  { status: "rejected" as const, code: "FEISHU_RATE_LIMIT" as const, retryAfterMs: 1000 },
  { status: "uncertain" as const, code: "SEND_UNCERTAIN" as const, retryAfterMs: null },
];

test("G3-03h legacy state loads without transfer records and a persisted request round-trips", () => {
  const parsed = PluginStateSchema.parse(legacy);
  assert.deepEqual(parsed, {
    ...legacy, pairings: [], pairLocks: [], approvals: [], f6AppId: null,
    verifiedFeishuIdentity: null, feishuIdentityChallenge: null, groupCreations: [],
  });
  assert.equal(parsed.gTransferRequests, undefined);
  assert.deepEqual(emptyState().gTransferRequests, []);
  const record = { scope, fingerprint, state: states[3] };
  const targeted = { ...record, target: { agentId: "agent-assistant", label: "助理" } };
  const state = PluginStateSchema.parse({ ...legacy, gTransferRequests: [record, targeted] });
  assert.deepEqual(state.gTransferRequests, [record, targeted]);
  for (const invalid of [
    { ...record, extra: true },
    { ...record, fingerprint: "正文" },
    { ...record, scope: { ...scope, operation: "notify" } },
    { ...record, scope: { ...scope, appId: "another-app" } },
    { ...record, state: { status: "rejected", code: "SEND_UNCERTAIN", retryAfterMs: null } },
    { ...record, state: { status: "started", text: "正文" } },
    { ...record, target: { agentId: "agent-assistant" } },
    { ...record, target: { agentId: "agent-assistant", label: " " } },
    { ...record, target: { agentId: "agent-assistant", label: "助理", extra: true } },
    { ...record, target: { agentId: "a\nb", label: "助理" } },
  ]) {
    assert.equal(PluginStateSchema.safeParse({ ...legacy, gTransferRequests: [invalid] }).success, false);
  }
});

test("G3-03i the transfer record schema agrees with the Gs request contract", () => {
  for (const state of states) {
    const record = { scope, fingerprint, state };
    assert.deepEqual(GTransferRecordSchema.parse(record), record);
    assert.deepEqual(GRequestRecordSchema.parse(record), record);
  }
  // G3 extends the persisted record with the frozen target; the Gs schema stays strict.
  const targeted = { scope, fingerprint, state: states[2], target: { agentId: "agent-assistant", label: "助理" } };
  assert.deepEqual(GTransferRecordSchema.parse(targeted), targeted);
  assert.equal(GRequestRecordSchema.safeParse(targeted).success, false);
  for (const invalid of [
    { scope: { ...scope, agentId: " " }, fingerprint, state: states[0] },
    { scope: { ...scope, boundAt: "a\nb" }, fingerprint, state: states[0] },
    { scope: { ...scope, requestId: "" }, fingerprint, state: states[0] },
    { scope: { ...scope, appId: "cli_other-app" }, fingerprint, state: states[0] },
    { scope, fingerprint: "b".repeat(63), state: states[0] },
    { scope, fingerprint, state: { status: "rejected", code: "G_INVENTED", retryAfterMs: null } },
    { scope, fingerprint, state: { status: "uncertain", code: "SEND_UNCERTAIN", retryAfterMs: 0 } },
    { scope, fingerprint, state: { status: "started" }, extra: true },
  ]) {
    assert.equal(GTransferRecordSchema.safeParse(invalid).success, false);
    assert.equal(GRequestRecordSchema.safeParse(invalid).success, false);
  }
});
