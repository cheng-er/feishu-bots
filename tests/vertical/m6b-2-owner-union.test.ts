import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createBotCoordinator } from "../../server/bots/coordinator.ts";
import { recordVerifiedIdentity } from "../../server/core/feishu-identity.ts";
import { createRuntime } from "../../server/runtime.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { emptyState } from "../../shared/state.ts";
import { stopCommand } from "../../shared/i18n/zh-CN.ts";
import { PluginStateSchema as Legacy5b6fe20StateSchema } from "../fixtures/m6b-5b6fe20-state.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLark, wireCardAction, wireEvent } from "../fakes/fake-lark.ts";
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

// Deadline-based so a loaded full run does not stretch a fixed pass count into a false timeout.
async function until(check: () => Promise<boolean> | boolean, message: string) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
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
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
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
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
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
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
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
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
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

  // Phase 2: Real 5b6fe20 rollback - root state.json parses strictly under 5b6fe20 schema, real 5b6fe20 runtime + FakeLark DM works without touching owner-union.v1.json.
  const rootBeforeRollback = JSON.parse(await readFile(join(root, "state.json"), "utf8"));
  Legacy5b6fe20StateSchema.parse(rootBeforeRollback);
  const feishuRootFs = fileURLToPath(new URL("../../", import.meta.url)).replace(/\\/g, "/").replace(/\/$/, "");
  const oldTag = "v=5b6fe20-m6b2";
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.includes(oldTag) || (context.parentURL?.includes(oldTag) && specifier.startsWith("."))) {
        const parentUrl = (context.parentURL ?? new URL("../../server/runtime.ts", import.meta.url).href).split("?")[0];
        const base = specifier.split("?")[0];
        const resolved = new URL(base, parentUrl);
        resolved.search = oldTag;
        return { url: resolved.href, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url.includes(oldTag)) {
        const cleanPath = fileURLToPath(new URL(url.split("?")[0])).replace(/\\/g, "/");
        const rel = cleanPath.slice(feishuRootFs.length + 1);
        const source = execFileSync("git", ["show", `5b6fe20:feishu-bots/${rel}`], {
          cwd: feishuRootFs, encoding: "utf8",
        });
        const format = cleanPath.endsWith(".json") ? "json" : cleanPath.endsWith(".ts") || cleanPath.endsWith(".tsx") ? "module-typescript" : "module";
        return { format, source, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
  try {
    const [oldRuntimeMod, oldLarkMod, oldPaseoMod, oldDeadlineMod] = await Promise.all([
      import(`../../server/runtime.ts?${oldTag}`),
      import(`../fakes/fake-lark.ts?${oldTag}`),
      import(`../fakes/fake-paseo.ts?${oldTag}`),
      import(`../../server/paseo/deadline.ts?${oldTag}`),
    ]);
    const legacyOld = new oldLarkMod.FakeLark();
    const runtimeOld = oldRuntimeMod.createRuntime({
      root, home: root, feishu: legacyOld.deps,
      claimApplication: async () => async () => {},
      connect: async () => new oldPaseoMod.FakePaseo({ ...oldDeadlineMod.systemClock, now: () => now }),
      statusCards: false,
    });
    await runtimeOld.start();
    await until(() => runtimeOld.status().state === "running", "real 5b6fe20 runtime running");
    await legacyOld.emit(dmEvent(managerId, "dm-rollback-1", "manager-owner", "u-roundtrip", "hello rollback", "oc_dm_owner"));
    await until(async () => JSON.parse(await readFile(join(root, "state.json"), "utf8")).jobs.some((j: any) => j.id === "dm-rollback-1" && j.reply?.state === "sent"), "real 5b6fe20 rollback dm replied");
    await runtimeOld.dispose();
  } finally {
    hook.deregister();
  }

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

test("M6b-2-R1-01 corrupt owner-union.v1.json backs up file, logs diagnostic, keeps legacy manager running, and heals on next DM", async t => {
  for (const [label, corruptBody] of [["truncated-json", "{"], ["schema-mismatch", "{\"wrong\":1}"]] as const) {
    const root = await mkdtemp(join(tmpdir(), `m6b2-r1-corrupt-${label}-`));
    try {
      await seedLegacyRoot(root, { appId: managerId, openId: "manager-owner", verifiedAt: now });
      await writeFile(join(root, "owner-union.v1.json"), corruptBody, "utf8");

      const legacy = new FakeLark();
      const role = new FakeLark();
      const bots = createBotCoordinator(makeDeps(root, legacy, role), createRuntime);
      try {
        await bots.start();
        await until(() => bots.status(managerId)?.connection === "ready", `${label}: legacy manager must start cleanly`);

        // Existing v1 DM dispatch/reply must still work despite corrupt sidecar.
        await legacy.emit(dmEvent(managerId, `dm-v1-${label}`, "manager-owner", undefined, "still alive", "oc_dm_owner"));
        await until(
          async () => JSON.parse(await readFile(join(root, "state.json"), "utf8")).jobs.some((j: any) => j.id === `dm-v1-${label}` && j.reply?.state === "sent"),
          `${label}: v1 DM must still reply`,
        );

        // Corrupt file must have been backed up verbatim to owner-union.v1.json.corrupt-<timestamp>.
        const files = await readdir(root);
        const backups = files.filter(f => f.startsWith("owner-union.v1.json.corrupt-"));
        assert.equal(backups.length, 1, `${label}: expected corrupt backup file`);
        assert.equal(await readFile(join(root, backups[0]), "utf8"), corruptBody);
        await assert.rejects(readFile(join(root, "owner-union.v1.json"), "utf8"), { code: "ENOENT" });

        // Features depending on unionId stay waiting until owner sends a private DM with unionId.
        await bots.imports.createDraft({
          credentials: { appId: roleId, appSecret: "fixture" },
          name: "Role", description: "",
          managedBy: { appId: managerId, openId: "manager-owner" },
          agent: { agentId: "fixed-agent-r1", cwd: root },
        });
        await bots.imports.beginHandoff(roleId);
        await role.emit(dmEvent(roleId, "role-verify-no-union", "role-owner", "u-healed"));
        await until(async () => (await readFile(join(root, "imports.v1.json"), "utf8")).includes("needsReview"), "review recorded");
        assert.equal(JSON.parse(await readFile(join(root, "imports.v1.json"), "utf8")).entries[roleId].phase, "verifying");

        // Owner DMs again -> rewrites owner-union.v1.json -> role verification now succeeds.
        await legacy.emit(dmEvent(managerId, `dm-heal-${label}`, "manager-owner", "u-healed", "heal", "oc_dm_owner"));
        assert.deepEqual(JSON.parse(await readFile(join(root, "owner-union.v1.json"), "utf8")), {
          appId: managerId, openId: "manager-owner", verifiedAt: now, unionId: "u-healed",
        });
        await role.emit(dmEvent(roleId, "role-verify-after-heal", "role-owner", "u-healed"));
        await until(async () => (await readFile(join(root, "imports.v1.json"), "utf8")).includes("\"active\""), `${label}: import recovers once unionId is rewritten`);
      } finally {
        await bots.dispose();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("M6b-2-R1-02 EACCES writing owner-union.v1.json logs diagnostic, still dispatches DM, and retries on next DM", async t => {
  const root = await mkdtemp(join(tmpdir(), "m6b2-r1-eacces-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  await seedLegacyRoot(root, { appId: managerId, openId: "manager-owner", verifiedAt: now });

  const { OwnerUnionStore } = await import("../../server/store/owner-union.ts");
  const origWrite = OwnerUnionStore.prototype.write;
  let failOnce = true;
  t.mock.method(OwnerUnionStore.prototype, "write", async function (this: InstanceType<typeof OwnerUnionStore>, record: any, guard?: () => void) {
    if (failOnce) {
      failOnce = false;
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    }
    return origWrite.call(this, record, guard);
  });

  const legacy = new FakeLark();
  const bots = createBotCoordinator(makeDeps(root, legacy), createRuntime);
  t.after(() => bots.dispose());
  await bots.start();
  await until(() => bots.status(managerId)?.connection === "ready", "manager ready");

  // First DM hits EACCES writing sidecar, yet MUST still dispatch & reply.
  await legacy.emit(dmEvent(managerId, "dm-eacces-1", "manager-owner", "u-retry", "first question", "oc_dm_owner"));
  await until(
    async () => JSON.parse(await readFile(join(root, "state.json"), "utf8")).jobs.some((j: any) => j.id === "dm-eacces-1" && j.reply?.state === "sent"),
    "committed DM dispatches and replies despite sidecar write error",
  );
  await assert.rejects(readFile(join(root, "owner-union.v1.json"), "utf8"), { code: "ENOENT" });

  // Second DM retries writing owner-union.v1.json because unionId is still missing.
  await legacy.emit(dmEvent(managerId, "dm-eacces-2", "manager-owner", "u-retry", "second question", "oc_dm_owner"));
  await until(
    async () => JSON.parse(await readFile(join(root, "state.json"), "utf8")).jobs.some((j: any) => j.id === "dm-eacces-2" && j.reply?.state === "sent"),
    "second DM replies",
  );
  assert.deepEqual(JSON.parse(await readFile(join(root, "owner-union.v1.json"), "utf8")), {
    appId: managerId, openId: "manager-owner", verifiedAt: now, unionId: "u-retry",
  });
});

test("M6b-2-R1-03 loading root state.json migrates pre-existing pin needs_configuration out to pin-needs-configuration.v1.json", async t => {
  const root = await mkdtemp(join(tmpdir(), "m6b2-r1-pin-mig-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const { writeAppSecret } = await import("../../server/store/secret-store.ts");
  await writeAppSecret(root, { appId: managerId, appSecret: "fixture" });
  const seed = new StateStore({ root });
  await seed.load();
  await seed.update(draft => {
    draft.bindings.push({ chatId: "oc_group", agentId: "agent-grp", ownerOpenId: "manager-owner", boundAt: now });
    draft.gCardInstances = [{
      appId: managerId, agentId: "agent-grp", chatId: "oc_group", boundAt: now,
      ownerOpenId: "manager-owner", templateId: "coding.roadmap", instanceKey: "overview", messageId: "om_1",
      revision: 1, contentVersion: 1, view: "overview",
      views: [{ key: "overview", sections: [{ key: "s1", items: ["x"] }] }],
      hash: "a".repeat(64), terminal: false, token: "a".repeat(32), lastAction: null,
      pin: "needs_configuration", manualUnpinVersion: null, patch: "ok",
      notice: { reason: "pinUncertain", version: 1 }, pending: null, updatedAt: now,
    }];
  });
  await seed.close();

  const runtime = createRuntime({
    root, home: root, feishu: new FakeLark().deps,
    claimApplication: async () => async () => {},
    connect: async () => new FakePaseo({ ...systemClock, now: () => now }),
    statusCards: false,
  });
  t.after(() => runtime.dispose());
  await runtime.start();
  await until(() => runtime.status().state === "running", "runtime started after pin migration");

  const rootAfter = JSON.parse(await readFile(join(root, "state.json"), "utf8"));
  assert.equal(rootAfter.gCardInstances[0].pin, "unconfirmed");
  Legacy5b6fe20StateSchema.parse(rootAfter);
  const pinSidecar = JSON.parse(await readFile(join(root, "pin-needs-configuration.v1.json"), "utf8"));
  assert.equal(pinSidecar.entries.length, 1);
  assert.equal(pinSidecar.entries[0].instanceKey, "overview");
});

test("M6b-2-R1-04 full representative root scenarios keep on-disk root state.json strictly 5b6fe20-parseable", async t => {
  const root = await mkdtemp(join(tmpdir(), "m6b2-r1-gate-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  const { loadLark } = await import("../../server/channel/feishu/runtime-loader.ts");
  const { FakeG4Feishu, messageEvent: g4Message } = await import("../g/cards/fake-feishu.ts");
  const { appId: g4AppId, binding: g4Binding, declaration: g4Decl, ownerOpenId: g4Owner, planEvent, roadmapEvent, taskEvent } = await import("../g/cards/fixtures.ts");
  const {
    FakeMediaLarkHttp, MediaPaseo, PNG, declaration: mediaDecl, installDeclaration,
  } = await import("../g/media/media-support.ts");
  const { preferences } = await import("../../shared/settings.ts");
  const { FakeSettings } = await import("../fakes/fake-settings.ts");

  const dmChat = "oc_gate_dm";
  const grpChat = g4Binding.chatId;
  const grpAgent = g4Binding.agentId;
  const dmAgent = "agent-gate-dm";

  await mkdir(join(root, "extensions"), { recursive: true });
  await writeFile(join(root, "extensions", "interactive-cards.v1.json"), JSON.stringify({
    ...g4Decl,
    cards: [
      g4Decl.cards[0],
      { ...g4Decl.cards[1], pin: true },
      { ...g4Decl.cards[2], eventCreated: false, pin: true, commands: [{ alias: "taskcmd", view: "task" }] },
    ],
  }), "utf8");
  await installDeclaration(root, {
    ...mediaDecl(grpAgent, grpChat, g4Binding.boundAt),
    appId: g4AppId,
    bindings: [{ bindingId: "coding", agentId: grpAgent, chatId: grpChat, boundAt: g4Binding.boundAt }],
    capabilities: [
      { bindingId: "coding", capability: "interactive_cards" },
      { bindingId: "coding", capability: "receive_media" },
    ],
  });

  const seed = assembleStorage(root);
  await seed.secrets.write({ appId: g4AppId, appSecret: "fixture" });
  await seed.state.update(draft => {
    draft.f6AppId = g4AppId;
    draft.verifiedFeishuIdentity = { appId: g4AppId, openId: g4Owner, verifiedAt: now };
    draft.bindings.push(
      { chatId: dmChat, agentId: dmAgent, ownerOpenId: g4Owner, boundAt: g4Binding.boundAt },
      { ...g4Binding },
    );
  });
  await seed.close();

  // Phase A: Owner DM + group Q&A + approval + /stop (FakeLark).
  const clock = new FakeClock();
  const paseo = new FakePaseo(clock);
  const lark = new FakeLark();
  const settings = new FakeSettings();
  const bots = createBotCoordinator({
    root, home: root, feishu: lark.deps,
    preferences: settings.registerSettings(preferences),
    claimApplication: async () => async () => {},
    connect: async () => paseo,
    approvals: true, statusCards: false, clock,
  }, createRuntime);
  await bots.start();
  await until(() => bots.status(g4AppId)?.connection === "ready", "gate phase A ready");

  // 1) Owner DM (records owner-union.v1.json) + group Q&A
  await lark.invoke(dmEvent(g4AppId, "gate-dm-1", g4Owner, "u-gate", "hello dm", dmChat));
  await until(async () => {
    clock.advance(1000);
    return JSON.parse(await readFile(join(root, "state.json"), "utf8")).jobs.some((j: any) => j.id === "gate-dm-1" && j.reply?.state === "sent");
  }, "dm replied");

  await lark.invoke({ ...g4Message("gate-grp-qa", "hello group", grpChat, g4Owner, clock.now()), header: { event_id: "ev-qa", event_type: "im.message.receive_v1", app_id: g4AppId } });
  await until(async () => {
    clock.advance(1000);
    return JSON.parse(await readFile(join(root, "state.json"), "utf8")).jobs.some((j: any) => j.id === "gate-grp-qa" && j.reply?.state === "sent");
  }, "group Q&A replied");

  // Official pairing flow creates a real group binding persisted to root state.json.
  const pairGroup = await (bots.legacy as any).pairing.create("agent-gate-paired");
  await lark.invoke({
    ...g4Message("gate-pair-msg", pairGroup.pairCode, "oc_gate_paired", g4Owner, clock.now()),
    header: { event_id: "ev-pair-grp", event_type: "im.message.receive_v1", app_id: g4AppId },
  });
  await until(
    async () => JSON.parse(await readFile(join(root, "state.json"), "utf8")).bindings.some((b: any) => b.chatId === "oc_gate_paired" && b.agentId === "agent-gate-paired"),
    "official group pairing created binding",
  );
  await lark.invoke({
    ...g4Message("gate-paired-qa", "hello paired group", "oc_gate_paired", g4Owner, clock.now()),
    header: { event_id: "ev-paired-qa", event_type: "im.message.receive_v1", app_id: g4AppId },
  });
  await until(async () => {
    clock.advance(1000);
    return JSON.parse(await readFile(join(root, "state.json"), "utf8")).jobs.some((j: any) => j.id === "gate-paired-qa" && j.reply?.state === "sent");
  }, "paired group replied");

  // 2) Approval + /stop
  paseo.finish = "permission";
  paseo.pendingPermissionsByAgent.set(grpAgent, [
    { id: "gate-perm-1", kind: "tool", name: "Bash", title: "Run", description: "cmd" },
  ]);
  await lark.invoke({ ...g4Message("gate-grp-perm", "please approve", grpChat, g4Owner, clock.now()), header: { event_id: "ev-perm", event_type: "im.message.receive_v1", app_id: g4AppId } });
  await until(async () => {
    clock.advance(1000);
    return (JSON.parse(await readFile(join(root, "state.json"), "utf8")).approvals ?? []).some((a: any) => a.state === "open");
  }, "approval opened");
  const appRow = JSON.parse(await readFile(join(root, "state.json"), "utf8")).approvals[0];
  await lark.invoke(wireCardAction({ fb: 1, a: appRow.id, n: appRow.nonce, c: "allow" }, {
    openId: g4Owner, chatId: grpChat, messageId: appRow.messageId, eventId: "ev-card-allow",
  }) as any);
  await until(() => { clock.advance(1000); return paseo.responds.length === 1; }, "approval resolved");
  paseo.finish = "idle";
  await until(async () => {
    clock.advance(1000);
    return JSON.parse(await readFile(join(root, "state.json"), "utf8")).jobs.some((j: any) => j.id === "gate-grp-perm" && j.reply?.state === "sent");
  }, "approval job finished");

  paseo.finish = "timeout";
  await lark.invoke({ ...g4Message("gate-long", "please run long task", grpChat, g4Owner, clock.now()), header: { event_id: "ev-long", event_type: "im.message.receive_v1", app_id: g4AppId } });
  await until(() => { clock.advance(1000); return paseo.calls.some(c => c.text.includes("please run long task")); }, "long task running");
  await lark.invoke({ ...g4Message("gate-stop", stopCommand, grpChat, g4Owner, clock.now()), header: { event_id: "ev-stop", event_type: "im.message.receive_v1", app_id: g4AppId } });
  await until(async () => {
    clock.advance(1000);
    return (JSON.parse(await readFile(join(root, "state.json"), "utf8")).stopRequests ?? []).length > 0;
  }, "/stop persisted");
  await bots.dispose();

  // Phase B: Pin permission rejections (list 99991672 + create 99991672) and timeout on same root (FakeG4Feishu).
  let monotonic = 0;
  t.mock.method(performance, "now", () => monotonic);
  const pinClock = new FakeClock();
  const advancePin = (ms: number) => { monotonic += ms; pinClock.advance(ms); };
  const pinPaseo = new FakePaseo(pinClock);
  const g4Feishu = new FakeG4Feishu(pinClock, await loadLark());
  const pinBots = createBotCoordinator({
    root, home: root, feishu: g4Feishu.deps,
    preferences: new FakeSettings().registerSettings(preferences),
    claimApplication: async () => async () => {},
    connect: async () => pinPaseo,
    approvals: true, statusCards: false, clock: pinClock,
  }, createRuntime);
  await pinBots.start();
  await until(() => pinBots.status(g4AppId)?.connection === "ready", "gate phase B ready");

  g4Feishu.pinListCode = 99991672;
  assert.equal(await (pinBots.legacy as any).gCards.deliver(roadmapEvent(1)), "accepted");
  await g4Feishu.invokeMessage(g4Message("gate-pin-list", "roadmap", grpChat, g4Owner, pinClock.now()));
  await until(async () => {
    advancePin(1000);
    const inst = JSON.parse(await readFile(join(root, "state.json"), "utf8")).gCardInstances ?? [];
    return inst.some((i: any) => i.templateId === "coding.roadmap" && i.pin === "unconfirmed");
  }, "pin list rejection settled");

  g4Feishu.pinListCode = 0;
  g4Feishu.pinCreateCode = 99991672;
  advancePin(65_000);
  assert.equal(await (pinBots.legacy as any).gCards.deliver(planEvent(1)), "accepted");
  await g4Feishu.invokeMessage(g4Message("gate-pin-create", "plan", grpChat, g4Owner, pinClock.now()));
  await until(async () => {
    advancePin(1000);
    const inst = JSON.parse(await readFile(join(root, "state.json"), "utf8")).gCardInstances ?? [];
    return inst.some((i: any) => i.templateId === "coding.plan" && i.pin === "unconfirmed");
  }, "pin create rejection settled");

  g4Feishu.pinCreateCode = 0;
  g4Feishu.pinListTimeout = true;
  advancePin(65_000);
  assert.equal(await (pinBots.legacy as any).gCards.deliver(taskEvent("task-default", 1)), "accepted");
  await g4Feishu.invokeMessage(g4Message("gate-pin-timeout", "taskcmd", grpChat, g4Owner, pinClock.now()));
  await until(async () => {
    advancePin(1000);
    const inst = JSON.parse(await readFile(join(root, "state.json"), "utf8")).gCardInstances ?? [];
    return inst.some((i: any) => i.templateId === "coding.task" && i.pin === "unconfirmed");
  }, "pin timeout settled");
  await pinBots.dispose();

  // Phase C: Inbound media on same root directory -> persists inbound media job into root state.json.
  const { createMediaCapabilities } = await import("../../server/media/capabilities.ts");
  const mediaCapabilities = createMediaCapabilities(root);
  await mediaCapabilities.load();
  const mediaHttp = new FakeMediaLarkHttp();
  const mediaFeishu = await mediaHttp.installMedia(t);
  const mediaClock = new FakeClock();
  const mediaPaseo = new MediaPaseo(mediaClock, root);
  const mediaBots = createBotCoordinator({
    root, home: root, feishu: mediaFeishu,
    preferences: new FakeSettings().registerSettings(preferences),
    claimApplication: async () => async () => {},
    connect: async () => mediaPaseo,
    mediaCapabilities,
    statusCards: false, clock: mediaClock,
  }, createRuntime);
  await mediaBots.start();
  await until(() => mediaBots.status(g4AppId)?.connection === "ready", "gate phase C ready");
  mediaHttp.resource("gate-media-1", "img_fixture", "image", { kind: "bytes", chunks: [PNG], contentType: "image/png" });
  const imgEvent = wireEvent({
    sender: { sender_type: "user", sender_id: { open_id: g4Owner } },
    message: {
      message_id: "gate-media-1", chat_id: grpChat, chat_type: "group", message_type: "image",
      content: JSON.stringify({ image_key: "img_fixture" }), create_time: "1767225600000",
    },
  });
  await mediaHttp.invoke({ ...imgEvent, header: { ...imgEvent.header, app_id: g4AppId } });
  await until(async () => {
    mediaClock.advance(1000);
    return JSON.parse(await readFile(join(root, "state.json"), "utf8")).jobs.some((j: any) => j.id === "gate-media-1" && j.media);
  }, "media job persisted");
  await mediaBots.dispose();

  // Strict 5b6fe20 schema MUST parse final on-disk root state.json with zero errors!
  const finalRootState = JSON.parse(await readFile(join(root, "state.json"), "utf8"));
  assert.equal(finalRootState.bindings.length, 3);
  assert.ok(finalRootState.bindings.some((b: any) => b.chatId === "oc_gate_paired" && b.agentId === "agent-gate-paired"));
  assert.ok(finalRootState.approvals.length >= 1);
  assert.ok((finalRootState.stopRequests ?? []).length >= 1);
  assert.ok(finalRootState.jobs.some((j: any) => j.media));
  assert.ok((finalRootState.gCardInstances ?? []).length >= 3);
  assert.ok(finalRootState.gCardInstances.every((i: any) => i.pin === "unconfirmed"));
  const ownerUnionSidecar = JSON.parse(await readFile(join(root, "owner-union.v1.json"), "utf8"));
  assert.equal(ownerUnionSidecar.unionId, "u-gate");
  const pinSidecar = JSON.parse(await readFile(join(root, "pin-needs-configuration.v1.json"), "utf8"));
  assert.deepEqual(pinSidecar.entries.map((e: any) => e.templateId).sort(), ["coding.plan", "coding.roadmap"]);
  Legacy5b6fe20StateSchema.parse(finalRootState);
});

async function withBackupRenameHook<T>(
  pattern: string,
  failPredicate: (target: string, count: number) => boolean,
  fn: (tag: string, counts: { backupAttempts: number }) => Promise<T>,
): Promise<T> {
  const counts = { backupAttempts: 0 };
  const hookKey = Symbol.for("feishu.m6b2.r2.backupRename");
  Reflect.set(globalThis, hookKey, async (origRename: (from: string, to: string) => Promise<void>, from: string, to: string) => {
    if (String(to).includes(pattern)) {
      counts.backupAttempts += 1;
      if (failPredicate(String(to), counts.backupAttempts)) {
        throw Object.assign(new Error(`EACCES: backup rename blocked (${to})`), { code: "EACCES" });
      }
    }
    return origRename(from, to);
  });
  const tag = `v=r2backup-${Math.random().toString(36).slice(2)}`;
  const shim = [
    `import * as realFs from "node:fs/promises";`,
    `export * from "node:fs/promises";`,
    `const fn = (...args) => globalThis[Symbol.for("feishu.m6b2.r2.backupRename")](realFs.rename, ...args);`,
    `export const rename = fn;`,
    `export default { ...realFs, rename: fn };`,
  ].join("\n");
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "node:fs/promises" && context.parentURL?.includes(tag) && (
        context.parentURL.includes("/server/store/owner-union.ts") ||
        context.parentURL.includes("/server/store/pin-config.ts")
      )) {
        return { url: "data:text/javascript," + encodeURIComponent(shim), shortCircuit: true };
      }
      if (context.parentURL?.includes(tag) && specifier.startsWith(".") && !specifier.endsWith(".json")) {
        const cleanParent = context.parentURL.split("?")[0];
        const resolved = new URL(specifier, cleanParent);
        resolved.search = tag;
        return { url: resolved.href, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
  try {
    return await fn(tag, counts);
  } finally {
    hook.deregister();
    Reflect.deleteProperty(globalThis, hookKey);
  }
}

test("M6b-2-R2-01 owner-union corrupt backup EACCES keeps original bytes intact across failed DM and heals on retry", async t => {
  const root = await mkdtemp(join(tmpdir(), "m6b2-r2-owner-bkp-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  await seedLegacyRoot(root, { appId: managerId, openId: "manager-owner", verifiedAt: now });
  await writeFile(join(root, "owner-union.v1.json"), "{", "utf8");

  let denyBackup = true;
  await withBackupRenameHook("owner-union.v1.json.corrupt-", () => denyBackup, async (tag, counts) => {
    const [coordMod, rtMod, larkMod, paseoMod, deadlineMod] = await Promise.all([
      import(`../../server/bots/coordinator.ts?${tag}`),
      import(`../../server/runtime.ts?${tag}`),
      import(`../fakes/fake-lark.ts?${tag}`),
      import(`../fakes/fake-paseo.ts?${tag}`),
      import(`../../server/paseo/deadline.ts?${tag}`),
    ]);
    const legacy = new larkMod.FakeLark();
    const bots = coordMod.createBotCoordinator({
      root, home: root, feishu: legacy.deps,
      claimApplication: async () => async () => {},
      connect: async () => new paseoMod.FakePaseo({ ...deadlineMod.systemClock, now: () => now }),
      statusCards: false,
    }, rtMod.createRuntime);
    t.after(() => bots.dispose());
    await bots.start();
    await until(() => bots.status(managerId)?.connection === "ready", "manager ready despite corrupt backup EACCES");

    // Corrupt bytes remain verbatim after failed startup backup; zero .corrupt-* created.
    assert.equal(await readFile(join(root, "owner-union.v1.json"), "utf8"), "{");
    assert.equal((await readdir(root)).filter(f => f.startsWith("owner-union.v1.json.corrupt-")).length, 0);

    // Owner DM 1 tries write -> retries backup (still EACCES) -> MUST NOT overwrite original bytes, yet DM still replies.
    await legacy.emit(dmEvent(managerId, "dm-bkp-fail-1", "manager-owner", "u-after-bkp", "question 1", "oc_dm_owner"));
    await until(
      async () => JSON.parse(await readFile(join(root, "state.json"), "utf8")).jobs.some((j: any) => j.id === "dm-bkp-fail-1" && j.reply?.state === "sent"),
      "DM replies while backup is still blocked",
    );
    assert.equal(await readFile(join(root, "owner-union.v1.json"), "utf8"), "{");
    assert.equal((await readdir(root)).filter(f => f.startsWith("owner-union.v1.json.corrupt-")).length, 0);
    assert.ok(counts.backupAttempts >= 2);

    // Unblock backup rename -> Owner DM 2 backs up first, then writes valid owner-union.v1.json.
    denyBackup = false;
    await legacy.emit(dmEvent(managerId, "dm-bkp-ok-2", "manager-owner", "u-after-bkp", "question 2", "oc_dm_owner"));
    await until(
      async () => JSON.parse(await readFile(join(root, "state.json"), "utf8")).jobs.some((j: any) => j.id === "dm-bkp-ok-2" && j.reply?.state === "sent"),
      "second DM replies after backup unblocked",
    );
    const backups = (await readdir(root)).filter(f => f.startsWith("owner-union.v1.json.corrupt-"));
    assert.equal(backups.length, 1);
    assert.equal(await readFile(join(root, backups[0]), "utf8"), "{");
    assert.deepEqual(JSON.parse(await readFile(join(root, "owner-union.v1.json"), "utf8")), {
      appId: managerId, openId: "manager-owner", verifiedAt: now, unionId: "u-after-bkp",
    });
  });
});

test("M6b-2-R2-02 pin-needs-configuration corrupt backup EACCES keeps original bytes intact until backup succeeds", async t => {
  const home = await mkdtemp(join(tmpdir(), "m6b2-r2-pin-bkp-"));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const root = join(home, "plugin-data", "feishu-bots");
  await mkdir(join(root, "extensions"), { recursive: true });
  await writeFile(join(root, "pin-needs-configuration.v1.json"), "{broken", "utf8");

  let denyBackup = true;
  await withBackupRenameHook("pin-needs-configuration.v1.json.corrupt-", () => denyBackup, async (tag, counts) => {
    const [rtMod, secMod, ssMod, clkMod, psMod, setMod, prefMod, ffMod, fixMod] = await Promise.all([
      import(`../../server/runtime.ts?${tag}`),
      import(`../../server/store/secret-store.ts?${tag}`),
      import(`../../server/store/state-store.ts?${tag}`),
      import(`../fakes/fake-clock.ts?${tag}`),
      import(`../fakes/fake-paseo.ts?${tag}`),
      import(`../fakes/fake-settings.ts?${tag}`),
      import(`../../shared/settings.ts?${tag}`),
      import(`../g/cards/fake-feishu.ts?${tag}`),
      import(`../g/cards/fixtures.ts?${tag}`),
    ]);
    await writeFile(join(root, "extensions", "interactive-cards.v1.json"), JSON.stringify({
      ...fixMod.declaration,
      cards: [
        fixMod.declaration.cards[0],
        { ...fixMod.declaration.cards[1], pin: true },
        fixMod.declaration.cards[2],
      ],
    }), "utf8");
    await writeFile(join(root, "extensions", "capabilities.v1.json"), JSON.stringify({
      version: 1, appId: fixMod.appId,
      bindings: [{ bindingId: "coding", agentId: fixMod.binding.agentId, chatId: fixMod.binding.chatId, boundAt: fixMod.binding.boundAt }],
      roleSlots: [], capabilities: [{ bindingId: "coding", capability: "interactive_cards" }], routes: [], producers: [],
    }), "utf8");
    await secMod.writeAppSecret(root, { appId: fixMod.appId, appSecret: "fixture" });
    const seed = new ssMod.StateStore({ root });
    await seed.load();
    await seed.update((draft: any) => { draft.bindings = [{ ...fixMod.binding }]; });
    await seed.close();

    let monotonic = 0;
    t.mock.method(performance, "now", () => monotonic);
    const clock = new clkMod.FakeClock();
    const advancePin = (ms: number) => { monotonic += ms; clock.advance(ms); };
    const feishu = new ffMod.FakeG4Feishu(clock, await (await import(`../../server/channel/feishu/runtime-loader.ts?${tag}`)).loadLark());
    const runtime = rtMod.createRuntime({
      root, home,
      preferences: new setMod.FakeSettings().registerSettings(prefMod.preferences),
      connect: async () => new psMod.FakePaseo(clock),
      feishu: feishu.deps,
      clock, approvals: true, statusCards: false,
    });
    t.after(() => runtime.dispose());
    await runtime.start();
    await until(() => runtime.status().state === "running", "runtime started despite pin backup EACCES");

    assert.equal(await readFile(join(root, "pin-needs-configuration.v1.json"), "utf8"), "{broken");
    assert.equal((await readdir(root)).filter(f => f.startsWith("pin-needs-configuration.v1.json.corrupt-")).length, 0);

    // Rejection 1 tries sidecar write -> backup fails EACCES -> MUST preserve "{broken" byte-for-byte.
    feishu.pinListCode = 99991672;
    assert.equal(await runtime.gCards.deliver(fixMod.roadmapEvent(1)), "accepted");
    await feishu.invokeMessage(ffMod.messageEvent("pin-bkp-fail-1", "roadmap", fixMod.binding.chatId, fixMod.ownerOpenId, clock.now()));
    await until(async () => {
      advancePin(1000);
      return JSON.parse(await readFile(join(root, "state.json"), "utf8")).gCardInstances?.some((c: any) => c.templateId === "coding.roadmap" && c.pin === "unconfirmed");
    }, "root state still settles unconfirmed when pin backup fails");
    assert.equal(await readFile(join(root, "pin-needs-configuration.v1.json"), "utf8"), "{broken");
    assert.equal((await readdir(root)).filter(f => f.startsWith("pin-needs-configuration.v1.json.corrupt-")).length, 0);
    assert.ok(counts.backupAttempts >= 2);

    // Unblock backup -> Rejection 2 backs up "{broken" first, then writes valid sidecar.
    denyBackup = false;
    advancePin(65_000);
    assert.equal(await runtime.gCards.deliver(fixMod.planEvent(1)), "accepted");
    await feishu.invokeMessage(ffMod.messageEvent("pin-bkp-ok-2", "plan", fixMod.binding.chatId, fixMod.ownerOpenId, clock.now()));
    // Wait for both the backup and the published sidecar: the rename lands before the atomic write.
    await until(async () => {
      advancePin(1000);
      const files = await readdir(root);
      if (!files.some(f => f.startsWith("pin-needs-configuration.v1.json.corrupt-"))) return false;
      try {
        const published = JSON.parse(await readFile(join(root, "pin-needs-configuration.v1.json"), "utf8"));
        return Array.isArray(published.entries) && published.entries.some((e: any) => e.templateId === "coding.plan");
      } catch { return false; }
    }, "backup created and sidecar published on retry");
    const backups = (await readdir(root)).filter(f => f.startsWith("pin-needs-configuration.v1.json.corrupt-"));
    assert.equal(backups.length, 1);
    assert.equal(await readFile(join(root, backups[0]), "utf8"), "{broken");
    const pinAfter = JSON.parse(await readFile(join(root, "pin-needs-configuration.v1.json"), "utf8"));
    assert.ok(pinAfter.entries.some((e: any) => e.templateId === "coding.plan"));
  });
});

test("M6b-2-R2-03 owner-union startup migration EACCES keeps root unionId, allows running + DM, and migrates on next start", async t => {
  const root = await mkdtemp(join(tmpdir(), "m6b2-r2-own-mig-fail-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  await seedLegacyRoot(root, { appId: managerId, openId: "manager-owner", verifiedAt: now, unionId: "u-legacy-stay" });

  const { OwnerUnionStore } = await import("../../server/store/owner-union.ts");
  const origWrite = OwnerUnionStore.prototype.write;
  let denyWrite = true;
  t.mock.method(OwnerUnionStore.prototype, "write", async function (this: InstanceType<typeof OwnerUnionStore>, record: any, guard?: () => void) {
    if (denyWrite) throw Object.assign(new Error("EACCES: owner migration write denied"), { code: "EACCES" });
    return origWrite.call(this, record, guard);
  });

  const legacy1 = new FakeLark();
  const bots1 = createBotCoordinator(makeDeps(root, legacy1), createRuntime);
  try {
    await bots1.start();
    await until(() => bots1.status(managerId)?.connection === "ready", "manager starts cleanly despite owner migration failure");
    assert.equal(bots1.legacy.status().state, "running");

    // Root unionId stays intact and owner-union.v1.json does not exist yet.
    assert.equal(JSON.parse(await readFile(join(root, "state.json"), "utf8")).verifiedFeishuIdentity.unionId, "u-legacy-stay");
    await assert.rejects(readFile(join(root, "owner-union.v1.json"), "utf8"), { code: "ENOENT" });

    // Compatibility DM still dispatches and replies.
    await legacy1.emit(dmEvent(managerId, "dm-mig-fail-1", "manager-owner", "u-legacy-stay", "hello while pending", "oc_dm_owner"));
    await until(
      async () => JSON.parse(await readFile(join(root, "state.json"), "utf8")).jobs.some((j: any) => j.id === "dm-mig-fail-1" && j.reply?.state === "sent"),
      "DM replies while owner migration is pending",
    );
  } finally {
    await bots1.dispose();
  }

  // Next startup with EACCES cleared completes migration cleanly.
  denyWrite = false;
  const legacy2 = new FakeLark();
  const bots2 = createBotCoordinator(makeDeps(root, legacy2), createRuntime);
  t.after(() => bots2.dispose());
  await bots2.start();
  await until(() => bots2.status(managerId)?.connection === "ready", "manager ready after migration retry");

  const rootAfter = JSON.parse(await readFile(join(root, "state.json"), "utf8"));
  assert.equal("unionId" in rootAfter.verifiedFeishuIdentity, false);
  Legacy5b6fe20StateSchema.parse(rootAfter);
  assert.deepEqual(JSON.parse(await readFile(join(root, "owner-union.v1.json"), "utf8")), {
    appId: managerId, openId: "manager-owner", verifiedAt: now, unionId: "u-legacy-stay",
  });
});

test("M6b-2-R2-04 pin startup migration EACCES keeps root pin field, allows running + DM, and migrates on next start", async t => {
  const root = await mkdtemp(join(tmpdir(), "m6b2-r2-pin-mig-fail-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const { writeAppSecret } = await import("../../server/store/secret-store.ts");
  await writeAppSecret(root, { appId: managerId, appSecret: "fixture" });
  const seed = new StateStore({ root });
  await seed.load();
  await seed.update(draft => {
    draft.bindings.push({ chatId: "oc_dm_pin_mig", agentId: "agent-dm", ownerOpenId: "manager-owner", boundAt: now });
    draft.gCardInstances = [{
      appId: managerId, agentId: "agent-dm", chatId: "oc_dm_pin_mig", boundAt: now,
      ownerOpenId: "manager-owner", templateId: "coding.roadmap", instanceKey: "overview", messageId: "om_1",
      revision: 1, contentVersion: 1, view: "overview",
      views: [{ key: "overview", sections: [{ key: "s1", items: ["x"] }] }],
      hash: "a".repeat(64), terminal: false, token: "a".repeat(32), lastAction: null,
      pin: "needs_configuration", manualUnpinVersion: null, patch: "ok",
      notice: { reason: "pinUncertain", version: 1 }, pending: null, updatedAt: now,
    }];
  });
  await seed.close();

  const { PinConfigStore } = await import("../../server/store/pin-config.ts");
  const origSet = PinConfigStore.prototype.set;
  let denySet = true;
  t.mock.method(PinConfigStore.prototype, "set", async function (this: InstanceType<typeof PinConfigStore>, entry: any, needed: boolean, guard?: () => void) {
    if (denySet) throw Object.assign(new Error("EACCES: pin migration write denied"), { code: "EACCES" });
    return origSet.call(this, entry, needed, guard);
  });

  const lark1 = new FakeLark();
  const runtime1 = createRuntime({
    root, home: root, feishu: lark1.deps,
    claimApplication: async () => async () => {},
    connect: async () => new FakePaseo({ ...systemClock, now: () => now }),
    statusCards: false,
  });
  try {
    await runtime1.start();
    await until(() => runtime1.status().state === "running", "runtime stays running despite pin migration EACCES");

    assert.equal(JSON.parse(await readFile(join(root, "state.json"), "utf8")).gCardInstances[0].pin, "needs_configuration");
    await assert.rejects(readFile(join(root, "pin-needs-configuration.v1.json"), "utf8"), { code: "ENOENT" });

    await lark1.emit(dmEvent(managerId, "dm-pin-mig-fail", "manager-owner", "u-pin", "still alive", "oc_dm_pin_mig"));
    await until(
      async () => JSON.parse(await readFile(join(root, "state.json"), "utf8")).jobs.some((j: any) => j.id === "dm-pin-mig-fail" && j.reply?.state === "sent"),
      "DM replies while pin migration is pending",
    );
  } finally {
    await runtime1.dispose();
  }

  // Next startup retries migration -> writes pin sidecar and converts root state to "unconfirmed".
  denySet = false;
  const runtime2 = createRuntime({
    root, home: root, feishu: new FakeLark().deps,
    claimApplication: async () => async () => {},
    connect: async () => new FakePaseo({ ...systemClock, now: () => now }),
    statusCards: false,
  });
  t.after(() => runtime2.dispose());
  await runtime2.start();
  await until(() => runtime2.status().state === "running", "runtime running after pin migration retry");

  const rootAfter = JSON.parse(await readFile(join(root, "state.json"), "utf8"));
  assert.equal(rootAfter.gCardInstances[0].pin, "unconfirmed");
  Legacy5b6fe20StateSchema.parse(rootAfter);
  const sidecarAfter = JSON.parse(await readFile(join(root, "pin-needs-configuration.v1.json"), "utf8"));
  assert.equal(sidecarAfter.entries.length, 1);
  assert.equal(sidecarAfter.entries[0].instanceKey, "overview");
});
