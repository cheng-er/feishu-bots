import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { emptyState } from "../../shared/state.ts";
import { AgentOwnership, BotCatalogStore, loadStartup } from "../../server/store/bot-catalog.ts";
import { BotOperationsStore, type BotSetupOperation } from "../../server/store/bot-operations.ts";
import { assembleStorage } from "../../server/store/paths.ts";

async function scratch(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "m1-rework-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
const target = (agentId: string) => ({ agentId, cwd: "D:/work", ownerOpenId: "owner", boundAt: "time" });
const role = (appId: string, agentId?: string) => ({ appId, name: appId, description: "", origin: "import", managedBy: { appId: "cli_manager", openId: "owner" }, enabled: false, target: agentId ? target(agentId) : null });
const binding = (agentId: string) => ({ chatId: "chat", agentId, ownerOpenId: "owner", boundAt: "time" });
const operation = (appId: string, plannedAgentId: string): BotSetupOperation => ({ id: "op", managerAppId: "cli_manager", managerOwnerOpenId: "owner", formMessageId: "form", phase: "starting", name: "n", description: "", profileId: "p", profileFingerprint: "f", cwd: "D:/work", appId, plannedAgentId });
async function index(root: string, apps: Record<string, unknown>) {
  const data = JSON.stringify({ version: 2, legacy: { layout: "root" }, apps });
  await writeFile(join(root, "bots.v2.json"), data);
  return data;
}

for (const item of ["state.json", "secrets/app.json"]) {
  test(`M1-R1 ${item} unreadable role is isolated`, async t => {
    const root = await scratch(t);
    const original = await index(root, { cli_bad: role("cli_bad"), cli_good: role("cli_good") });
    const damaged = join(root, "apps", "cli_bad", ...item.split("/"));
    await mkdir(damaged, { recursive: true });
    let result: Awaited<ReturnType<typeof loadStartup>> | undefined;
    await assert.doesNotReject(async () => { result = await loadStartup(root); });
    try {
      assert.deepEqual(Object.keys(result!.ready), ["cli_good"]);
      assert.equal(result!.repair.cli_bad, "storage");
      assert.equal((await stat(damaged)).isDirectory(), true);
      assert.equal(await readFile(join(root, "bots.v2.json"), "utf8"), original);
    } finally { await result?.legacy.close(); }
  });
}

test("M1-R1 a broken role cannot claim an agent and stop a healthy role", async t => {
  const root = await scratch(t);
  await index(root, { cli_bad: role("cli_bad", "agent"), cli_good: role("cli_good", "agent") });
  await mkdir(join(root, "apps", "cli_bad", "state.json"), { recursive: true });
  const result = await loadStartup(root);
  try {
    assert.deepEqual(Object.keys(result.ready), ["cli_good"]);
    assert.deepEqual({ ...result.repair }, { cli_bad: "storage" });
  } finally { await result.legacy.close(); }
});

test("M1-R2 mismatched role identity does not occupy valid role agent", async t => {
  const root = await scratch(t);
  await index(root, { cli_bad: role("cli_mismatch", "agent"), cli_good: role("cli_good", "agent") });
  const result = await loadStartup(root);
  try {
    assert.deepEqual(Object.keys(result.ready), ["cli_good"]);
    assert.deepEqual({ ...result.repair }, { cli_bad: "identity" });
  } finally { await result.legacy.close(); }
});

test("M1-R2 invalid identity cannot make a valid case alias or agent look occupied", async t => {
  const root = await scratch(t);
  await index(root, { cli_GOOD: role("cli_mismatch", "agent"), cli_good: role("cli_good", "agent") });
  const result = await loadStartup(root);
  try {
    assert.deepEqual(Object.keys(result.ready), ["cli_good"]);
    assert.deepEqual({ ...result.repair }, { cli_GOOD: "identity" });
  } finally { await result.legacy.close(); }
});

test("M1-R3 legacy binding wins over a role reservation with null target", async t => {
  const root = await scratch(t);
  await index(root, { cli_role: role("cli_role"), cli_good: role("cli_good") });
  const legacy = emptyState(); legacy.bindings.push(binding("agent"));
  await writeFile(join(root, "state.json"), JSON.stringify(legacy));
  await writeFile(join(root, "bot-operations.v1.json"), JSON.stringify({ version: 1, operations: { op: operation("cli_role", "agent") } }));
  const result = await loadStartup(root);
  try {
    assert.deepEqual(Object.keys(result.ready), ["cli_good"]);
    assert.deepEqual({ ...result.repair }, { cli_role: "agent" });
  } finally { await result.legacy.close(); }
});

test("M1-R3 reservation with null target conflicts with another role target", async t => {
  const root = await scratch(t);
  await index(root, { cli_reserved: role("cli_reserved"), cli_target: role("cli_target", "agent"), cli_good: role("cli_good") });
  await writeFile(join(root, "bot-operations.v1.json"), JSON.stringify({ version: 1, operations: { op: operation("cli_reserved", "agent") } }));
  const result = await loadStartup(root);
  try {
    assert.deepEqual(Object.keys(result.ready), ["cli_good"]);
    assert.deepEqual({ ...result.repair }, { cli_reserved: "agent", cli_target: "agent" });
  } finally { await result.legacy.close(); }
});

test("M1-R4 unreadable catalog keeps legacy accessible and management paused", async t => {
  const root = await scratch(t);
  const legacy = emptyState(); legacy.seen.push("old-message");
  await writeFile(join(root, "state.json"), JSON.stringify(legacy));
  const indexPath = join(root, "bots.v2.json"); await mkdir(indexPath);
  let result: Awaited<ReturnType<typeof loadStartup>> | undefined;
  await assert.doesNotReject(async () => { result = await loadStartup(root); });
  try {
    assert.deepEqual(result!.legacy.state.get().seen, ["old-message"]);
    assert.equal(result!.managementAvailable, false);
    assert.equal((await stat(indexPath)).isDirectory(), true);
  } finally { await result?.legacy.close(); }
});

test("M1-R5 duplicate assembly rejects until close then permits reopening", async t => {
  const root = await scratch(t);
  const first = assembleStorage(root, "cli_role");
  try {
    await first.state.load();
    assert.throws(() => assembleStorage(join(root, "."), "cli_role"), /already active/i);
    await first.state.update(d => { d.seen.push("first"); });
  } finally {
    const closing = first.close();
    assert.throws(() => assembleStorage(root, "cli_role"), /already active/i);
    await closing;
  }
  const next = assembleStorage(root, "cli_role");
  try {
    await first.close();
    assert.throws(() => assembleStorage(root, "cli_role"), /already active/i);
    await next.state.load(); assert.deepEqual(next.state.get().seen, ["first"]);
    await next.state.update(d => { d.seen.push("second"); });
  } finally { await next.close(); }
  const last = assembleStorage(root, "cli_role");
  try { await last.state.load(); assert.deepEqual(last.state.get().seen, ["first", "second"]); }
  finally { await last.close(); }
});

test("M1-R5 failed startup releases the compatibility root lease", async t => {
  const root = await scratch(t);
  await writeFile(join(root, "state.json"), "invalid legacy");
  await assert.rejects(loadStartup(root));
  const legacy = assembleStorage(root);
  await legacy.close();
});

test("M1-R5 canonical root aliases share a lease and different apps remain independent", async t => {
  const root = await scratch(t);
  const actual = join(root, "actual"); const alias = join(root, "alias");
  await mkdir(actual); await symlink(actual, alias, "junction");
  const first = assembleStorage(actual, "cli_role");
  const other = assembleStorage(actual, "cli_other");
  try {
    assert.throws(() => assembleStorage(alias, "cli_role"), /already active/i);
    if (process.platform === "win32") assert.throws(() => assembleStorage(actual, "cli_ROLE"), /already active/i);
  } finally { await Promise.all([first.close(), other.close()]); }
});

for (const side of ["role", "legacy"] as const) {
  test(`M1-R${side === "role" ? 6 : 7} reservation alone blocks ${side} claim`, async t => {
    const root = await scratch(t); await index(root, { cli_role: role("cli_role") });
    const catalog = new BotCatalogStore({ root }); const legacy = assembleStorage(root); const operations = new BotOperationsStore({ root });
    try {
      await Promise.all([catalog.load(), legacy.state.load(), operations.load()]);
      const owner = new AgentOwnership({ catalog, legacy: legacy.state, operations });
      await owner.updateOperations(d => { d.operations.op = operation("cli_future", "agent"); });
      if (side === "role") await assert.rejects(owner.assignRole("cli_role", target("agent")), /Agent is occupied/);
      else await assert.rejects(owner.updateLegacy(d => { d.bindings.push(binding("agent")); }), /Agent is occupied/);
    } finally { await Promise.all([catalog.close(), legacy.close(), operations.close()]); }
  });
}
