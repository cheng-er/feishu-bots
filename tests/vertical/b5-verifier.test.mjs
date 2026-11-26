import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";
import { StateStore } from "../../server/store/state-store.ts";
import * as provision from "../../server/bots/provision.ts";
const appId = "cli_0000000000000002", managerAppId = "cli_0000000000000001";
const id = "00000000-0000-4000-8000-000000000001";
const manager = { appId: managerAppId, openId: "manager", verifiedAt: "2026-01-01T00:00:00.000Z" };
const op = { id, appId, phase: "verifying_owner", managerAppId, managerOwnerOpenId: "manager", managerVerifiedAt: manager.verifiedAt, creatorOpenId: "creator", formMessageId: "form", name: "test", description: "", profileId: "p", profileFingerprint: "fp", cwd: "test" };
const now = "2026-01-01T00:01:00.000Z";
const message = { text: "F6-ID 0123456789abcdef01234567", chatType: "p2p", senderType: "user", senderOpenId: "creator" };

test("B5-03 persists and delivers a challenge to the authenticated manager, serializes consumption and recovers", async () => {
  assert.equal(typeof provision.createProvisionVerifier, "function");
  const root = await mkdtemp(join(tmpdir(), "b5-"));
  let ops = new BotOperationsStore({ root }), state = new StateStore({ root: join(root, "app") });
  try {
    await ops.load(); await state.load(); await ops.update(d => { d.operations[id] = op; });
    const deliveries = [];
    let verifier = provision.createProvisionVerifier({ operations: ops, state, identity: () => manager, now: () => now,
      code: () => "0123456789abcdef01234567", send: async (to, text) => deliveries.push([to, text]) });
    await verifier.issue(id);
    assert.deepEqual(deliveries, [["manager", message.text]]);
    await state.close(); state = new StateStore({ root: join(root, "app") }); await state.load();
    verifier = provision.createProvisionVerifier({ operations: ops, state, identity: () => manager, now: () => now,
      code: () => "fedcba9876543210fedcba98", send: async () => {} });
    const result = await Promise.all([verifier.receive(id, appId, message), verifier.receive(id, appId, message)]);
    assert.deepEqual(result.sort(), [false, true]);
    assert.equal(state.get().verifiedFeishuIdentity.openId, "creator");
    assert.equal(ops.get().operations[id].agentOwnerOpenId, "creator");
    assert.equal(state.get().feishuIdentityChallenge, null);
    await state.close(); state = new StateStore({ root: join(root, "app") }); await state.load();
    assert.equal(state.get().verifiedFeishuIdentity.openId, "creator");
  } finally { await ops.close(); await state.close(); await rm(root, { recursive: true, force: true }); }
});

test("B5-05 recovers an identity committed to the operation before the role state write", async () => {
  assert.equal(typeof provision.createProvisionVerifier, "function");
  const root = await mkdtemp(join(tmpdir(), "b5-recovery-"));
  const ops = new BotOperationsStore({ root });
  const state = new StateStore({ root: join(root, "app") });
  let failStateWrite = false;
  try {
    await ops.load(); await state.load(); await ops.update(d => { d.operations[id] = op; });
    const injected = { get: () => state.get(), update: mutate => failStateWrite ? Promise.reject(new Error("injected state write failure")) : state.update(mutate) };
    const verifier = provision.createProvisionVerifier({ operations: ops, state: injected, identity: () => manager, now: () => now,
      code: () => "0123456789abcdef01234567", send: async () => {} });
    await verifier.issue(id);
    failStateWrite = true;
    await assert.rejects(verifier.receive(id, appId, message), /injected state write failure/);
    assert.equal(ops.get().operations[id].agentOwnerOpenId, "creator");
    assert.equal(state.get().verifiedFeishuIdentity, null);
    failStateWrite = false;
    await assert.rejects(verifier.issue(id), /already committed/);
    assert.equal(await verifier.recover(id), true);
    assert.equal(state.get().verifiedFeishuIdentity.openId, "creator");
    assert.equal(state.get().feishuIdentityChallenge, null);
  } finally { await ops.close(); await state.close(); await rm(root, { recursive: true, force: true }); }
});

test("B5-06 reissuing after restart invalidates the previously delivered challenge", async () => {
  const root = await mkdtemp(join(tmpdir(), "b5-reissue-"));
  const ops = new BotOperationsStore({ root });
  let state = new StateStore({ root: join(root, "app") });
  try {
    await ops.load(); await state.load(); await ops.update(d => { d.operations[id] = op; });
    let verifier = provision.createProvisionVerifier({ operations: ops, state, identity: () => manager, now: () => now,
      code: () => "0123456789abcdef01234567", send: async () => {} });
    await verifier.issue(id);
    await state.close(); state = new StateStore({ root: join(root, "app") }); await state.load();
    verifier = provision.createProvisionVerifier({ operations: ops, state, identity: () => manager, now: () => now,
      code: () => "fedcba9876543210fedcba98", send: async () => {} });
    await verifier.issue(id);
    assert.equal(await verifier.receive(id, appId, message), false);
    assert.equal(await verifier.receive(id, appId, { ...message, text: "F6-ID fedcba9876543210fedcba98" }), true);
    assert.equal(state.get().verifiedFeishuIdentity.openId, "creator");
  } finally { await ops.close(); await state.close(); await rm(root, { recursive: true, force: true }); }
});

test("B5-07 changed manager identity cannot receive or consume a challenge", async () => {
  const root = await mkdtemp(join(tmpdir(), "b5-owner-"));
  const ops = new BotOperationsStore({ root });
  const state = new StateStore({ root: join(root, "app") });
  let identity = manager, sent = 0;
  try {
    await ops.load(); await state.load(); await ops.update(d => { d.operations[id] = op; });
    const verifier = provision.createProvisionVerifier({ operations: ops, state, identity: () => identity, now: () => now,
      code: () => "0123456789abcdef01234567", send: async () => { sent++; } });
    await verifier.issue(id);
    identity = { ...manager, verifiedAt: "2026-01-01T00:00:01.000Z" };
    assert.equal(await verifier.receive(id, appId, message), false);
    await assert.rejects(verifier.issue(id), /source unavailable/);
    assert.equal(sent, 1);
    assert.equal(state.get().verifiedFeishuIdentity, null);
    assert.equal(ops.get().operations[id].agentOwnerOpenId, undefined);
  } finally { await ops.close(); await state.close(); await rm(root, { recursive: true, force: true }); }
});
