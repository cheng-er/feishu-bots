import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createBotCoordinator } from "../../server/bots/coordinator.ts";
import { recordVerifiedIdentity } from "../../server/core/feishu-identity.ts";
import { createRuntime } from "../../server/runtime.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { emptyState } from "../../shared/state.ts";
import { PluginStateSchema as Legacy5b6fe20StateSchema } from "../fixtures/m6b-5b6fe20-state.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLark, wireEvent } from "../fakes/fake-lark.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { systemClock } from "../../server/paseo/deadline.ts";

const managerId = "cli_0000000000b62001";
const roleId = "cli_0000000000b62002";
const now = "2026-11-26T00:00:00.000Z";
const later = "2026-11-26T01:00:00.000Z";

function dmEvent(appId: string, messageId: string, senderOpenId: string, unionId?: string, text = messageId, chatId = `${appId}-dm`) {
  const raw = wireEvent({
    sender: { sender_type: "user", sender_id: { open_id: senderOpenId, ...(unionId ? { union_id: unionId } : {}) } },
    message: {
      message_id: messageId, chat_id: chatId, chat_type: "p2p", message_type: "text",
      content: JSON.stringify({ text }), create_time: "1767225600000",
    },
  });
  return { ...raw, header: { ...raw.header, app_id: appId } };
}

async function until(check: () => Promise<boolean> | boolean, message: string) {
  for (let i = 0; i < 150; i++) {
    if (await check()) return;
    await delay(15);
  }
  assert.fail(message);
}

async function seedLegacyRoot(root: string, identity: { appId: string; openId: string; verifiedAt: string; unionId?: string } | null) {
  const seed = assembleStorage(root);
  await seed.secrets.write({ appId: managerId, appSecret: "fixture" });
  await seed.state.update(draft => {
    draft.f6AppId = managerId;
    draft.verifiedFeishuIdentity = identity;
    draft.bindings.push({ chatId: "oc_dm_owner", agentId: "agent-dm", ownerOpenId: "manager-owner", boundAt: now });
  });
  await seed.close();
}

function makeDeps(root: string, legacy: FakeLark, role?: FakeLark, sends: Array<{ id: string; text: string }> = []) {
  return {
    root, home: root, feishu: legacy.deps,
    feishuForApp: async () => (role ?? new FakeLark()).deps,
    claimApplication: async () => async () => {},
    connect: async () => new FakePaseo({ ...systemClock, now: () => now }),
    statusCards: false,
    connectRole: async () => ({
      connected: () => true, close: async () => {},
      agent: {
        receiptsSupported: async () => true,
        agentInfo: async () => ({ archived: false, cwd: root }),
        snapshot: async () => ({ archived: false, busy: false }),
        tail: async () => ({ epoch: "fixture", seq: 0 }),
        submitted: async () => "absent" as const,
        send: async (id: string, text: string) => { sends.push({ id, text }); return "accepted" as const; },
        finalReply: async () => ({ kind: "reply" as const, text: "fixture reply" }),
      },
    }),
    importExternal: {
      confirmExternalStopped: async () => {},
      collectForwardUnconfirmed: async () => [],
      restoreExternal: async () => {},
    },
  };
}

test("M6b-2-01 owner DM writes unionId to owner-union.v1.json while root state.json stays strictly 5b6fe20-parseable", async t => {
  const root = await mkdtemp(join(tmpdir(), "m6b2-s1-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await seedLegacyRoot(root, { appId: managerId, openId: "manager-owner", verifiedAt: now });

  const legacy = new FakeLark();
  const bots = createBotCoordinator(makeDeps(root, legacy), createRuntime);
  t.after(() => bots.dispose());
  await bots.start();
  await until(() => bots.status(managerId)?.connection === "ready", "manager ready");

  await legacy.emit(dmEvent(managerId, "owner-dm-1", "manager-owner", "u-common"));

  const unionFile = JSON.parse(await readFile(join(root, "owner-union.v1.json"), "utf8"));
  assert.deepEqual(unionFile, {
    appId: managerId,
    openId: "manager-owner",
    verifiedAt: now,
    unionId: "u-common",
  });

  const rootStateRaw = JSON.parse(await readFile(join(root, "state.json"), "utf8"));
  assert.equal("unionId" in (rootStateRaw.verifiedFeishuIdentity ?? {}), false);
  const parsedOld = Legacy5b6fe20StateSchema.parse(rootStateRaw);
  assert.deepEqual(parsedOld.verifiedFeishuIdentity, {
    appId: managerId,
    openId: "manager-owner",
    verifiedAt: now,
  });

  // recordVerifiedIdentity must never re-introduce unionId into state.json.
  const reVerified = recordVerifiedIdentity(
    { ...emptyState(), f6AppId: managerId, verifiedFeishuIdentity: { appId: managerId, openId: "manager-owner", verifiedAt: now, unionId: "u-common" } },
    managerId,
    "manager-owner",
    later,
  );
  assert.equal("unionId" in (reVerified.verifiedFeishuIdentity ?? {}), false);
});

test("M6b-2-02 migration writes owner-union.v1.json before stripping root unionId and recovers cleanly from mid-migration crashes", async t => {
  const root = await mkdtemp(join(tmpdir(), "m6b2-s2-crash1-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await seedLegacyRoot(root, { appId: managerId, openId: "manager-owner", verifiedAt: now, unionId: "u-migrated" });

  // Simulate crash right AFTER owner-union.v1.json write completes, BEFORE StateStore strips unionId.
  const origUpdate = StateStore.prototype.update;
  let crashOnce = true;
  t.mock.method(StateStore.prototype, "update", async function (this: StateStore, ...args: unknown[]) {
    if (crashOnce) {
      const unionOnDisk = JSON.parse(await readFile(join(root, "owner-union.v1.json"), "utf8"));
      assert.equal(unionOnDisk.unionId, "u-migrated", "owner-union.v1.json must already be written BEFORE stripping root state.json");
      crashOnce = false;
      throw new Error("simulated crash before root cleanup");
    }
    return origUpdate.apply(this, args as never);
  });

  const legacy1 = new FakeLark();
  const bots1 = createBotCoordinator(makeDeps(root, legacy1), createRuntime);
  await assert.rejects(bots1.start(), /simulated crash/);
  await bots1.dispose();

  // After simulated crash, root state.json still retains unionId and owner-union.v1.json already exists.
  assert.equal(JSON.parse(await readFile(join(root, "state.json"), "utf8")).verifiedFeishuIdentity.unionId, "u-migrated");
  assert.equal(JSON.parse(await readFile(join(root, "owner-union.v1.json"), "utf8")).unionId, "u-migrated");

  // Restart finishes cleanup without losing unionId.
  const legacy2 = new FakeLark();
  const bots2 = createBotCoordinator(makeDeps(root, legacy2), createRuntime);
  t.after(() => bots2.dispose());
  await bots2.start();
  await until(() => bots2.status(managerId)?.connection === "ready", "manager ready after recovery");

  const rootAfter = JSON.parse(await readFile(join(root, "state.json"), "utf8"));
  assert.equal("unionId" in rootAfter.verifiedFeishuIdentity, false);
  Legacy5b6fe20StateSchema.parse(rootAfter);
  assert.deepEqual(JSON.parse(await readFile(join(root, "owner-union.v1.json"), "utf8")), {
    appId: managerId,
    openId: "manager-owner",
    verifiedAt: now,
    unionId: "u-migrated",
  });
});

test("M6b-2-03 read rejects mismatched appId, openId, or verifiedAt in owner-union.v1.json until owner DMs again", async t => {
  for (const field of ["appId", "openId", "verifiedAt"] as const) {
    const root = await mkdtemp(join(tmpdir(), `m6b2-s3-${field}-`));
    try {
      await seedLegacyRoot(root, { appId: managerId, openId: "manager-owner", verifiedAt: later });
      await writeFile(join(root, "owner-union.v1.json"), JSON.stringify({
        appId: field === "appId" ? "cli_0000000000other" : managerId,
        openId: field === "openId" ? "previous-owner" : "manager-owner",
        verifiedAt: field === "verifiedAt" ? now : later,
        unionId: "stale-union",
      }));

      const legacy = new FakeLark();
      const role = new FakeLark();
      const bots = createBotCoordinator(makeDeps(root, legacy, role), createRuntime);
      try {
        await bots.start();
        await until(() => bots.status(managerId)?.connection === "ready", "manager ready");
        await bots.imports.createDraft({
          credentials: { appId: roleId, appSecret: "fixture" },
          name: "Role", description: "",
          managedBy: { appId: managerId, openId: "manager-owner" },
          agent: { agentId: "fixed-agent", cwd: root },
        });
        await bots.imports.beginHandoff(roleId);

        // Role owner sends DM carrying stale-union, but stale owner-union.v1.json must NOT satisfy managerIdentity().
        await role.emit(dmEvent(roleId, "role-verify-early", "role-owner", "stale-union"));
        await until(async () => (await readFile(join(root, "imports.v1.json"), "utf8")).includes("needsReview"), "review recorded");
        const journalBefore = JSON.parse(await readFile(join(root, "imports.v1.json"), "utf8")).entries[roleId];
        assert.equal(journalBefore.phase, "verifying", `mismatched ${field} must not authorize import`);

        // Current owner DMs manager bot -> refreshes owner-union.v1.json -> role verification succeeds.
        await legacy.emit(dmEvent(managerId, "owner-refresh", "manager-owner", "fresh-union"));
        assert.deepEqual(JSON.parse(await readFile(join(root, "owner-union.v1.json"), "utf8")), {
          appId: managerId,
          openId: "manager-owner",
          verifiedAt: later,
          unionId: "fresh-union",
        });

        await role.emit(dmEvent(roleId, "role-verify-ok", "role-owner", "fresh-union"));
        await until(() => JSON.parse(JSON.stringify(bots.status(roleId))).mode === "verified", "role verified with fresh unionId");
      } finally {
        await bots.dispose();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("M6b-2-04 owner-union.v1.json write aborts without publishing when connection stops or root identity changes", async t => {
  const root = await mkdtemp(join(tmpdir(), "m6b2-s4-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const legacy = new FakeLark();
  const seed = assembleStorage(root);
  await seed.secrets.write({ appId: managerId, appSecret: "fixture" });
  await seed.state.update(draft => {
    draft.f6AppId = managerId;
    draft.verifiedFeishuIdentity = { appId: managerId, openId: "manager-owner", verifiedAt: now };
  });
  await seed.close();

  const bots = createBotCoordinator(makeDeps(root, legacy), createRuntime);
  t.after(() => bots.dispose());
  await bots.start();
  await until(() => bots.status(managerId)?.connection === "ready", "manager ready");

  // Mutate root identity out-of-band right after state.json update inside receiveUpdate, before owner-union publish.
  const origUpdate = StateStore.prototype.update;
  let injectedIdentitySwap = false;
  t.mock.method(StateStore.prototype, "update", async function (this: StateStore, ...args: unknown[]) {
    const res = await origUpdate.apply(this, args as never);
    if (!injectedIdentitySwap) {
      injectedIdentitySwap = true;
      await origUpdate.call(this, draft => {
        draft.verifiedFeishuIdentity = { appId: managerId, openId: "new-owner", verifiedAt: later };
      });
    }
    return res;
  });

  await assert.rejects(
    legacy.invoke(dmEvent(managerId, "dm-before-swap", "manager-owner", "stale-union")),
    { code: "STOPPED" },
  );
  await assert.rejects(readFile(join(root, "owner-union.v1.json"), "utf8"), { code: "ENOENT" });

  // Also test connection stop / generation change mid-write on a fresh coordinator.
  const root2 = await mkdtemp(join(tmpdir(), "m6b2-s4-gen-"));
  t.after(() => rm(root2, { recursive: true, force: true }));
  await seedLegacyRoot(root2, { appId: managerId, openId: "manager-owner", verifiedAt: now });
  const legacyGen = new FakeLark();
  const botsGen = createBotCoordinator(makeDeps(root2, legacyGen), createRuntime);
  t.after(() => botsGen.dispose());
  await botsGen.start();
  await until(() => botsGen.status(managerId)?.connection === "ready", "manager2 ready");

  const { OwnerUnionStore } = await import("../../server/store/owner-union.ts");
  const origUnionWrite = OwnerUnionStore.prototype.write;
  let stoppedOnce = false;
  t.mock.method(OwnerUnionStore.prototype, "write", async function (this: InstanceType<typeof OwnerUnionStore>, record: any, guard?: () => void) {
    if (!stoppedOnce) {
      stoppedOnce = true;
      await botsGen.legacy.stop();
    }
    return origUnionWrite.call(this, record, guard);
  });
  await assert.rejects(
    legacyGen.invoke(dmEvent(managerId, "dm-during-stop", "manager-owner", "stale-union")),
    { code: "STOPPED" },
  );
  await assert.rejects(readFile(join(root2, "owner-union.v1.json"), "utf8"), { code: "ENOENT" });
});

test("M6b-2-05 full upgrade -> 5b6fe20-compatible rollback -> re-upgrade preserves DM, unionId recovery, and role state.json unionId", async t => {
  const root = await mkdtemp(join(tmpdir(), "m6b2-s5-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await seedLegacyRoot(root, { appId: managerId, openId: "manager-owner", verifiedAt: now });

  // Phase 1: New version receives owner DM -> writes owner-union.v1.json, keeps root state.json 5b6fe20-clean.
  const sends1: Array<{ id: string; text: string }> = [];
  const legacy1 = new FakeLark();
  const bots1 = createBotCoordinator(makeDeps(root, legacy1, undefined, sends1), createRuntime);
  await bots1.start();
  await until(() => bots1.status(managerId)?.connection === "ready", "v2 ready");
  await legacy1.emit(dmEvent(managerId, "dm-v2-1", "manager-owner", "u-roundtrip", "hello v2", "oc_dm_owner"));
  await until(async () => JSON.parse(await readFile(join(root, "state.json"), "utf8")).jobs.some((j: any) => j.id === "dm-v2-1" && j.reply?.state === "sent"), "v2 dm replied");
  await bots1.dispose();

  // Phase 2: Simulated 5b6fe20 rollback - root state.json parses strictly under 5b6fe20 schema, DM works without touching owner-union.v1.json.
  const rootBeforeRollback = JSON.parse(await readFile(join(root, "state.json"), "utf8"));
  Legacy5b6fe20StateSchema.parse(rootBeforeRollback);
  const legacyOld = new FakeLark();
  const runtimeOld = createRuntime({
    root, home: root, feishu: legacyOld.deps,
    claimApplication: async () => async () => {},
    connect: async () => new FakePaseo({ ...systemClock, now: () => now }),
    statusCards: false,
  });
  await runtimeOld.start();
  await until(() => runtimeOld.status().state === "running", "rolled back legacy running");
  await legacyOld.emit(dmEvent(managerId, "dm-rollback-1", "manager-owner", "u-roundtrip", "hello rollback", "oc_dm_owner"));
  await until(async () => JSON.parse(await readFile(join(root, "state.json"), "utf8")).jobs.some((j: any) => j.id === "dm-rollback-1" && j.reply?.state === "sent"), "rollback dm replied");
  await runtimeOld.dispose();

  // Phase 3: Re-upgrade to new version -> unionId automatically recovered from owner-union.v1.json without a new manager DM;
  // role apps/<appId>/state.json continues storing unionId normally.
  const legacy2 = new FakeLark();
  const role2 = new FakeLark();
  const bots2 = createBotCoordinator(makeDeps(root, legacy2, role2), createRuntime);
  t.after(() => bots2.dispose());
  await bots2.start();
  await until(() => bots2.status(managerId)?.connection === "ready", "re-upgraded ready");
  await bots2.imports.createDraft({
    credentials: { appId: roleId, appSecret: "fixture" },
    name: "Role", description: "",
    managedBy: { appId: managerId, openId: "manager-owner" },
    agent: { agentId: "fixed-agent-2", cwd: root },
  });
  await bots2.imports.beginHandoff(roleId);
  await role2.emit(dmEvent(roleId, "role-verify-after-reupgrade", "role-owner", "u-roundtrip"));
  await until(async () => (await readFile(join(root, "imports.v1.json"), "utf8")).includes("\"active\""), "import activated via recovered unionId");

  const roleState = JSON.parse(await readFile(join(root, "apps", roleId, "state.json"), "utf8"));
  assert.equal(roleState.verifiedFeishuIdentity.unionId, "u-roundtrip");
  assert.equal("unionId" in JSON.parse(await readFile(join(root, "state.json"), "utf8")).verifiedFeishuIdentity, false);
});
