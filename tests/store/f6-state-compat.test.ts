import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { StateStore } from "../../server/store/state-store.ts";
import { errorCodes } from "../../shared/errors.ts";
import { en } from "../../shared/i18n/en.ts";
import { zhCN } from "../../shared/i18n/zh-CN.ts";
import * as state from "../../shared/state.ts";

const now = "2026-11-24T00:00:00.000Z";
const expiresAt = "2026-11-24T00:10:00Z";
const legacy = {
  version: 1,
  bindings: [{ chatId: "legacy-chat", ownerOpenId: "legacy-owner", agentId: "legacy-agent", boundAt: now }],
  seen: ["event"],
  jobs: [],
  pairings: [{ agentId: "pair-agent", codeHash: "a".repeat(64), createdAt: now, expiresAt }],
  pairLocks: [{ chatId: "other-chat", failures: [now], lockedUntil: null }],
  approvals: [],
};
const operation = {
  id: "10000000-0000-4000-8000-000000000001",
  appId: "cli_test",
  agentId: "agent",
  openId: "recipient",
  name: "Group name",
  uuid: "10000000-0000-4000-8000-000000000001",
  chatId: null,
  external: null,
  state: "creating",
  code: null,
  createdAt: now,
  updatedAt: now,
  revision: 1,
  createAttempts: 1,
  retryNotBefore: null,
};
const second = {
  ...operation,
  id: "10000000-0000-4000-8000-000000000002",
  uuid: "10000000-0000-4000-8000-000000000002",
  appId: "cli_other",
  agentId: "other-agent",
};

test("F6s-01 F5 state loads with defaults and survives a write and reload", async t => {
  const root = await mkdtemp(join(tmpdir(), "feishu-f6-compat-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "state.json");
  const contents = JSON.stringify(legacy);
  await writeFile(path, contents);
  const store = new StateStore({ root });
  await store.load();
  const expected = {
    ...legacy,
    f6AppId: null,
    verifiedFeishuIdentity: null,
    feishuIdentityChallenge: null,
    groupCreations: [],
  };
  assert.deepEqual(store.get(), expected);
  assert.equal(await readFile(path, "utf8"), contents);
  await store.update(draft => { draft.seen.push("next"); });
  const saved = { ...expected, seen: ["event", "next"] };
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), saved);
  const reopened = new StateStore({ root });
  await reopened.load();
  assert.deepEqual(reopened.get(), saved);
});

test("F6s-02 group creation records enforce their exact shape and field constraints", () => {
  const schema = state.GroupCreationSchema;
  assert.ok(schema, "GroupCreationSchema is exported");
  for (const [field, value] of [
    ["unexpected", true],
    ["uuid", second.id],
    ["id", "10000000-0000-1000-8000-000000000001"],
    ["name", ""],
    ["name", "🙂".repeat(61)],
    ["revision", 0],
    ["revision", 9007199254740992],
    ["createAttempts", -1],
    ["createdAt", "today"],
    ["updatedAt", "2026-02-30T00:00:00Z"],
    ["retryNotBefore", "2026-11-24T01:00:00+01:00"],
  ] as const) {
    assert.equal(schema.safeParse({ ...operation, [field]: value }).success, false, field);
  }
  const maxName = { ...operation, name: "🙂".repeat(60) };
  assert.deepEqual(schema.parse(maxName), maxName);
});

test("F6s-03 group creation states constrain chat ID and failure code", () => {
  const schema = state.GroupCreationSchema;
  assert.ok(schema, "GroupCreationSchema is exported");
  for (const patch of [
    { state: "creating", chatId: "chat" },
    { state: "checking_member" },
    { state: "bound" },
    { state: "failed", chatId: "chat", code: "FEISHU_REJECTED" },
    { state: "failed", code: "FEISHU_REJECTED", createAttempts: 2 },
    { state: "bound", chatId: "chat", code: "F6_BINDING_CONFLICT" },
  ]) {
    assert.equal(schema.safeParse({ ...operation, ...patch }).success, false, JSON.stringify(patch));
  }
  for (const patch of [
    { state: "creating" },
    { state: "checking_member", chatId: "chat" },
    { state: "needs_reconciliation", code: "F6_CREATE_UNCERTAIN" },
    { state: "needs_reconciliation", chatId: "chat", code: "F6_MEMBER_UNCONFIRMED" },
    { state: "bound", chatId: "chat" },
    { state: "failed", code: "FEISHU_REJECTED" },
    { state: "abandoned", chatId: "chat" },
  ]) {
    const record = { ...operation, ...patch };
    assert.deepEqual(schema.parse(record), record);
  }
});

test("F6s-04 in-flight reservations enforce uniqueness and both capacity limits", () => {
  const parse = (groupCreations: unknown[], bindings = legacy.bindings) =>
    state.PluginStateSchema.safeParse({ ...legacy, bindings, groupCreations });
  const knownChat = { ...operation, state: "checking_member", chatId: "chat" };
  assert.equal(parse([knownChat]).success, true);
  assert.equal(parse([operation, { ...second, appId: operation.appId }]).success, false);
  assert.equal(parse([operation, { ...second, agentId: operation.agentId }]).success, false);
  assert.equal(parse([knownChat, { ...second, state: "needs_reconciliation", chatId: "chat" }]).success, true);
  const duplicateChat = parse([knownChat, { ...second, appId: operation.appId, state: "needs_reconciliation", chatId: "chat" }]);
  assert.equal(duplicateChat.success, false);
  assert.equal(duplicateChat.error?.issues.filter(issue => issue.path[0] === "groupCreations").length, 2);
  assert.equal(parse([operation, { ...operation, state: "abandoned" }]).success, false);
  assert.equal(parse([operation, { ...second, appId: operation.appId, agentId: operation.agentId, state: "abandoned" }]).success, true);

  const history = Array.from({ length: 51 }, (_, i) => {
    const id = "20000000-0000-4000-8000-" + String(i).padStart(12, "0");
    return { ...operation, id, uuid: id, state: "abandoned" };
  });
  assert.equal(parse(history.slice(0, 50)).success, true);
  assert.equal(parse(history).success, false);

  const bindings = Array.from({ length: 500 }, (_, i) => ({
    chatId: "chat-" + i, ownerOpenId: "owner", agentId: "agent-" + i, boundAt: now,
  }));
  assert.equal(parse([operation], bindings.slice(0, 499)).success, true);
  assert.equal(parse([operation], bindings).success, false);
  assert.equal(parse([{ ...operation, state: "abandoned" }], bindings).success, true);
});

test("F6s-05 verified identities and challenges are strict and scoped to the current app", () => {
  const verifiedFeishuIdentity = { appId: "cli_test", openId: "recipient", verifiedAt: now };
  const feishuIdentityChallenge = {
    id: "30000000-0000-4000-8000-000000000001", appId: "cli_test",
    codeHash: "ab".repeat(32), createdAt: now, expiresAt,
  };
  const current = { ...legacy, f6AppId: "cli_test", verifiedFeishuIdentity, feishuIdentityChallenge };
  const schema = state.PluginStateSchema;
  assert.equal(schema.safeParse(current).success, true);
  for (const patch of [
    { f6AppId: null },
    { f6AppId: "invalid-app-id" },
    { verifiedFeishuIdentity: { ...verifiedFeishuIdentity, appId: "cli_other" } },
    { verifiedFeishuIdentity: { ...verifiedFeishuIdentity, unexpected: true } },
    { feishuIdentityChallenge: { ...feishuIdentityChallenge, appId: "cli_other" } },
    { feishuIdentityChallenge: { ...feishuIdentityChallenge, unexpected: true } },
    ...["a".repeat(63), "A".repeat(64), "g".repeat(64)].map(codeHash => ({
      feishuIdentityChallenge: { ...feishuIdentityChallenge, codeHash },
    })),
  ]) {
    assert.equal(schema.safeParse({ ...current, ...patch }).success, false);
  }
});

test("F6s-06 five RPCs have strict inputs and safe discriminated outputs", async () => {
  const rpc = await import("../../shared/contracts.ts");
  const view = {
    id: "10000000-0000-4000-8000-000000000001", agentId: "agent", name: "Group name",
    chatId: null, currentApp: true, state: "needs_reconciliation", code: "F6_CREATE_UNCERTAIN",
    revision: 1, updatedAt: now, retryMode: "same_request", retryNotBefore: null, bindingPresent: false,
  };
  const action = { operationId: view.id, revision: 1 };
  const challenge = { id: "30000000-0000-4000-8000-000000000001", expiresAt };
  const cases = [
    [rpc.f6Get, "f6.get", {}, { ok: true, identity: { verifiedAt: now }, challenge, operations: [view] }],
    [rpc.f6StartIdentity, "f6.identity.start", {}, {
      ok: true, challengeId: challenge.id, codeText: "F6-ID 0123456789abcdef01234567", expiresAt,
    }],
    [rpc.f6CreateChat, "f6.create", { agentId: "agent", previousOperationId: null }, { ok: true, operation: view }],
    [rpc.f6Retry, "f6.retry", action, { ok: true, operation: view }],
    [rpc.f6Abandon, "f6.abandon", action, { ok: true, operation: view }],
  ] as const;
  const failure = { ok: false, code: "F6_OPERATION_STALE" };
  for (const [contract, name, input, success] of cases) {
    assert.ok(contract, name + " is exported");
    assert.equal(contract.name, name);
    assert.deepEqual(contract.input.parse(input), input);
    assert.equal(contract.input.safeParse({ ...input, unexpected: true }).success, false);
    assert.deepEqual(contract.output.parse(success), success);
    assert.equal(contract.output.safeParse({ ...success, unexpected: true }).success, false);
    assert.deepEqual(contract.output.parse(failure), failure);
    assert.equal(contract.output.safeParse({ ...failure, unexpected: true }).success, false);
  }
  assert.deepEqual(rpc.f6Get.output.parse({ ok: true, identity: null, challenge: null, operations: [] }),
    { ok: true, identity: null, challenge: null, operations: [] });
  const read = { ok: true, identity: { verifiedAt: now }, challenge, operations: [view] };
  for (const patch of [{ openId: "recipient" }, { appId: "cli_test" }]) {
    const privateView = { ...view, ...patch };
    assert.equal(rpc.f6Get.output.safeParse({ ...read, operations: [privateView] }).success, false);
    assert.equal(rpc.f6CreateChat.output.safeParse({ ok: true, operation: privateView }).success, false);
  }
  assert.equal(rpc.f6Get.output.safeParse({ ...read, challenge: { ...challenge, codeHash: "a".repeat(64) } }).success, false);
  assert.equal(rpc.f6Get.output.safeParse({ ...read, operations: Array(51).fill(view) }).success, false);
  assert.equal(rpc.f6Retry.input.safeParse({ ...action, revision: 0 }).success, false);
  assert.equal(rpc.f6Abandon.input.safeParse({ ...action, operationId: "not-a-uuid" }).success, false);
  assert.equal(rpc.f6CreateChat.input.safeParse({ agentId: "agent", previousOperationId: "" }).success, false);
  assert.equal(rpc.f6StartIdentity.output.safeParse({
    ok: true, challengeId: challenge.id, codeText: "F6-ID 0123456789abcdef0123456x", expiresAt,
  }).success, false);
});

test("F6s-07 all sixteen errors and all F6 UI messages have bilingual keys", () => {
  const codes = [
    "F6_IDENTITY_REQUIRED", "F6_AGENT_BOUND", "F6_ACTIVE", "F6_PAIRING_ACTIVE",
    "F6_BINDING_LIMIT", "F6_OPERATION_LIMIT", "F6_OPERATION_STALE", "F6_CREATE_UNCERTAIN",
    "F6_RECIPIENT_UNAVAILABLE", "F6_MEMBER_UNCONFIRMED", "F6_RETRY_EXPIRED", "F6_APP_CHANGED",
    "F6_EXTERNAL_CHAT", "F6_FEISHU_SCOPE", "F6_NAME_REJECTED", "F6_BINDING_CONFLICT",
  ];
  assert.deepEqual(errorCodes.filter(code => code.startsWith("F6_")).sort(), [...codes].sort());
  const keys = [
    ...codes.map(code => "err" + code),
    "f6VerifyRequired", "f6IdentityGenerate", "f6IdentitySendDm", "f6IdentityExpired",
    "f6IdentityVerified", "f6IdentityVerifyAgain", "f6CreateChat", "f6Creating", "f6CheckingMember",
    "f6Bound", "f6Reconciliation", "f6CheckAgain", "f6RetrySame", "f6Abandon", "f6AbandonBody",
    "f6Failed", "f6RetryAfter", "f6PreviousApp",
  ];
  for (const dictionary of [en, zhCN]) {
    for (const key of keys) {
      assert.ok(Object.hasOwn(dictionary, key), key);
      assert.ok((dictionary as Readonly<Record<string, string>>)[key].trim(), key);
    }
    assert.match(dictionary.f6RetryAfter, /\{\{time\}\}/);
  }
});
