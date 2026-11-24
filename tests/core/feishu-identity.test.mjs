import test from "node:test";
import assert from "node:assert/strict";
import {
  attemptIdentityChallenge, identityChallengeView, issueIdentityChallenge, parseIdentityCommand,
  recordVerifiedIdentity, syncIdentityApp,
} from "../../server/core/feishu-identity.ts";
import { pairCandidate } from "../../server/core/pairing.ts";
import { emptyState, PluginStateSchema } from "../../shared/state.ts";

const appId = "cli_current";
const otherAppId = "cli_other";
const now = "2026-01-01T00:00:00.000Z";
const expiresAt = "2026-01-01T00:10:00.000Z";
const lowerHex = "0123456789abcdef01234567";
const codeText = "F6-ID 0123456789abcdef01234567";
const codeHash = "f25903b1e8b7e7412002a497c1d07774fc87f7180d9ed0e07285c7a69c3ae8bc";
const replacementHash = "7422135551d8a48b0ec1729798654e14f6180604c62e77fe1f7b5a098537e623";
const challenge = Object.freeze({
  id: "00000000-0000-4000-8000-000000000001", appId, codeHash, createdAt: now, expiresAt,
});
const oldIdentity = Object.freeze({ appId, openId: "old-owner", verifiedAt: "2025-12-31T23:00:00.000Z" });
const message = Object.freeze({ text: codeText, chatType: "p2p", senderType: "user", senderOpenId: "dm-owner" });
const state = (overrides = {}) => Object.freeze({
  ...emptyState(), f6AppId: appId, feishuIdentityChallenge: challenge, ...overrides,
});
const hashCode = (scope, suffix) => {
  assert.equal(scope, "cli_current");
  if (suffix === "0123456789abcdef01234567") return codeHash;
  if (suffix === "89abcdef0123456789abcdef") return replacementHash;
  assert.equal(suffix, "ffffffffffffffffffffffff");
  return "6473b61cc90b8f054962c68c2f63b782d529faa7a49f426f9dcf2472985cffdd";
};
const forbidHash = () => assert.fail("Ineligible messages and challenges must not be hashed");
const attempt = (before, input = message, time = now, hash = hashCode) =>
  attemptIdentityChallenge(before, appId, input, time, hash);

test("F6c-01 recognizes the reserved prefix and parses only a 24-digit hex suffix", () => {
  for (const text of [codeText, " \tf6-iD\t0123456789ABCDEF01234567\n"]) {
    assert.deepEqual(parseIdentityCommand(text), { kind: "consume", lowerHex });
  }
  for (const text of ["F6-ID", "f6-id   ", "F6-ID ABCD-2345", "F6-ID 0123456789abcdef0123456g",
    "F6-ID 0123456789abcdef0123456", "F6-ID 0123456789abcdef012345678",
    codeText + " extra", "F6-ID ０123456789abcdef01234567"]) {
    assert.deepEqual(parseIdentityCommand(text), { kind: "consume", lowerHex: null }, text);
  }
  for (const text of ["F6-IDfoo", "F6-ID: 0123456789abcdef01234567", "hello " + codeText,
    "@_user_1 " + codeText, "Ｆ６－ＩＤ 0123456789abcdef01234567", "ABCD-2345"]) {
    assert.deepEqual(parseIdentityCommand(text), { kind: "pass" }, text);
  }
});

test("F6c-04 consumes commands without matching a different app's challenge", () => {
  const other = state({ f6AppId: otherAppId, feishuIdentityChallenge: {
    ...challenge, appId: otherAppId, codeHash: "35dae20e7e2862a361a9fb3832db3da596002f56bb00efd82edba223408eb802",
  } });
  assert.deepEqual(attempt(other, message, now, forbidHash), { state: other, consumed: true });
  assert.equal(identityChallengeView(other, appId, now), null);
  assert.equal(issueIdentityChallenge(other, appId, challenge, now), other);

  const inconsistent = state({ feishuIdentityChallenge: other.feishuIdentityChallenge });
  assert.deepEqual(attempt(inconsistent, message, now, forbidHash), { state: inconsistent, consumed: true });
  assert.equal(identityChallengeView(inconsistent, appId, now), null);
});

test("F6c-05 expires at ten minutes and reissuing invalidates the previous code", () => {
  const before = state({ verifiedFeishuIdentity: oldIdentity });
  assert.deepEqual(identityChallengeView(before, appId, "2026-01-01T00:09:59.999Z"), {
    id: "00000000-0000-4000-8000-000000000001", expiresAt: "2026-01-01T00:10:00.000Z",
  });
  assert.equal(identityChallengeView(before, appId, expiresAt), null);
  assert.deepEqual(attempt(before, message, expiresAt, forbidHash), { state: before, consumed: true });

  const at = "2026-01-01T00:02:00.000Z";
  const next = issueIdentityChallenge(before, appId, {
    id: "00000000-0000-4000-8000-000000000002", codeHash: replacementHash,
    codeText: "F6-ID 89abcdef0123456789abcdef",
  }, at);
  assert.deepEqual(next.feishuIdentityChallenge, {
    id: "00000000-0000-4000-8000-000000000002", appId: "cli_current",
    codeHash: "7422135551d8a48b0ec1729798654e14f6180604c62e77fe1f7b5a098537e623",
    createdAt: "2026-01-01T00:02:00.000Z", expiresAt: "2026-01-01T00:12:00.000Z",
  });
  assert.equal(next.verifiedFeishuIdentity, oldIdentity);
  assert.deepEqual(attempt(next, message, at), { state: next, consumed: true });
  const replacement = attempt(next, { ...message, text: "F6-ID 89abcdef0123456789abcdef" }, at);
  assert.equal(replacement.state.feishuIdentityChallenge, null);
  assert.deepEqual(replacement.state.verifiedFeishuIdentity, {
    appId: "cli_current", openId: "dm-owner", verifiedAt: "2026-01-01T00:02:00.000Z",
  });
});

test("F6c-06 verifies the sender of a private human message and clears the challenge", () => {
  const before = state({ verifiedFeishuIdentity: oldIdentity });
  const input = { ...message, text: " f6-id \t0123456789ABCDEF01234567 " };
  const result = attempt(before, input, "2026-01-01T00:09:59.999Z");
  assert.deepEqual(result, {
    consumed: true,
    state: {
      ...before,
      verifiedFeishuIdentity: { openId: "dm-owner", appId: "cli_current", verifiedAt: "2026-01-01T00:09:59.999Z" },
      feishuIdentityChallenge: null,
    },
  });
  PluginStateSchema.parse(result.state);
});

test("F6c-07 consumes group and non-human commands without verifying their senders", () => {
  const before = state();
  for (const patch of [{ chatType: "group" }, { senderType: "app" }, { senderType: "unknown" }]) {
    const result = attempt(before, { ...message, ...patch }, now, forbidHash);
    assert.deepEqual(result, { state: before, consumed: true });
  }
});

test("F6c-08 consumes incorrect and malformed commands silently", () => {
  const before = state({ verifiedFeishuIdentity: oldIdentity });
  assert.deepEqual(attempt(before, { ...message, text: "F6-ID ffffffffffffffffffffffff" }),
    { state: before, consumed: true });
  assert.deepEqual(attempt(before, { ...message, text: "F6-ID nope" }, now, forbidHash),
    { state: before, consumed: true });
});

test("F6c-09 the consume result short-circuits F1 before pairCandidate", t => {
  const before = state();
  const candidate = t.mock.fn(pairCandidate);
  const dispatch = text => {
    if (attempt(before, { ...message, text }).consumed) return;
    return candidate(text);
  };
  for (const text of [codeText, "F6-ID ABCD", "f6-id"]) assert.equal(dispatch(text), undefined);
  assert.equal(candidate.mock.callCount(), 0);
  assert.equal(dispatch("ABCD-2345"), "ABCD2345");
  assert.equal(candidate.mock.callCount(), 1);
});

test("F6c-10 a used challenge cannot verify a second sender", () => {
  const first = attempt(state());
  assert.equal(first.state.feishuIdentityChallenge, null);
  const second = attempt(first.state, { ...message, senderOpenId: "second" }, now, forbidHash);
  assert.deepEqual(second, { state: first.state, consumed: true });
  assert.deepEqual(second.state.verifiedFeishuIdentity, {
    appId: "cli_current", openId: "dm-owner", verifiedAt: "2026-01-01T00:00:00.000Z",
  });
});

test("F6c-11 a successful current-app F1 pair replaces the identity and consumes the challenge", () => {
  const before = state({ verifiedFeishuIdentity: oldIdentity });
  assert.equal(recordVerifiedIdentity(before, otherAppId, "stale-owner", now), before);
  const after = recordVerifiedIdentity(before, appId, "f1-owner", now);
  assert.deepEqual(after, {
    ...before,
    verifiedFeishuIdentity: { appId: "cli_current", openId: "f1-owner", verifiedAt: "2026-01-01T00:00:00.000Z" },
    feishuIdentityChallenge: null,
  });
  PluginStateSchema.parse(after);
});

test("F6c-12 changing or clearing the App ID invalidates identity and challenge", () => {
  const before = state({ verifiedFeishuIdentity: oldIdentity });
  assert.equal(syncIdentityApp(before, appId), before);
  const changed = syncIdentityApp(before, otherAppId);
  const cleared = syncIdentityApp(before, null);
  const back = syncIdentityApp(changed, appId);
  assert.deepEqual(changed, {
    ...before, f6AppId: "cli_other", verifiedFeishuIdentity: null, feishuIdentityChallenge: null,
  });
  assert.deepEqual(cleared, {
    ...before, f6AppId: null, verifiedFeishuIdentity: null, feishuIdentityChallenge: null,
  });
  assert.deepEqual(back, {
    ...before, f6AppId: "cli_current", verifiedFeishuIdentity: null, feishuIdentityChallenge: null,
  });
  for (const next of [changed, cleared, back]) {
    PluginStateSchema.parse(next);
    assert.deepEqual(attempt(next, message, now, forbidHash), { state: next, consumed: true });
  }
});
