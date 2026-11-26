import test from "node:test";
import assert from "node:assert/strict";
import * as identity from "../../server/core/feishu-identity.ts";
import { hashProvisionIdentity } from "../../server/pairing/identity-code.ts";
import { emptyState } from "../../shared/state.ts";

const appId = "cli_0000000000000002";
const op = { id: "00000000-0000-4000-8000-000000000001", appId, phase: "verifying_owner", managerAppId: "cli_0000000000000001", managerOwnerOpenId: "manager", managerVerifiedAt: "2026-01-01T00:00:00.000Z", creatorOpenId: "creator" };
const manager = { appId: op.managerAppId, openId: op.managerOwnerOpenId, verifiedAt: op.managerVerifiedAt };
const code = "0123456789abcdef01234567";
const now = "2026-01-01T00:01:00.000Z";
const msg = { text: `F6-ID ${code}`, chatType: "p2p", senderType: "user", senderOpenId: "creator" };

test("B5-01 operation-bound challenge verifies new-app sender once and survives serialization", () => {
  assert.equal(typeof identity.issueProvisionIdentity, "function");
  const state = identity.issueProvisionIdentity(emptyState(), op, manager, code, now, hashProvisionIdentity);
  const recovered = JSON.parse(JSON.stringify(state));
  const result = identity.attemptProvisionIdentity(recovered, op, manager, appId, msg, now, hashProvisionIdentity);
  assert.equal(result.verifiedFeishuIdentity.openId, "creator");
  assert.equal(result.feishuIdentityChallenge, null);
  assert.deepEqual(identity.attemptProvisionIdentity(result, op, manager, appId, msg, now, hashProvisionIdentity), result);
});

test("B5-02 rejects wrong app, expiry, group, candidate, operation and manager identity", () => {
  assert.equal(typeof identity.issueProvisionIdentity, "function");
  const state = identity.issueProvisionIdentity(emptyState(), op, manager, code, now, hashProvisionIdentity);
  for (const [operation, source, app, message, time] of [
    [op, manager, "cli_0000000000000003", msg, now],
    [op, manager, appId, msg, "2026-01-01T00:11:00.000Z"],
    [op, manager, appId, { ...msg, chatType: "group" }, now],
    [op, manager, appId, { ...msg, senderOpenId: "other" }, now],
    [{ ...op, id: "00000000-0000-4000-8000-000000000002" }, manager, appId, msg, now],
    [op, { ...manager, verifiedAt: "2026-01-01T00:00:01.000Z" }, appId, msg, now],
  ]) assert.deepEqual(identity.attemptProvisionIdentity(state, operation, source, app, message, time, hashProvisionIdentity), state);
});
