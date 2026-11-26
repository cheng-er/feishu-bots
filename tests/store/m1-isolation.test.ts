import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as catalog from "../../server/store/bot-catalog.ts";

const role = (appId: string) => ({ appId, name: appId, description: "", origin: "import", managedBy: { appId: "cli_manager", openId: "owner" }, enabled: false, target: null });
async function rootFor(t: import("node:test").TestContext) {
  const root = await mkdtemp(join(tmpdir(), "m1-isolation-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function startup(root: string) {
  const fn = (catalog as typeof catalog & { loadStartup?: (root: string) => Promise<any> }).loadStartup;
  assert.equal(typeof fn, "function");
  return fn!(root);
}
test("M1-17 isolate broken role credentials state and identity without changing source", async t => {
  const root = await rootFor(t);
  const source = JSON.stringify({ version: 2, legacy: { layout: "root" }, apps: { cli_good: role("cli_good"), cli_identity: { ...role("cli_identity"), name: "" }, cli_secret: role("cli_secret"), cli_state: role("cli_state") } });
  await writeFile(join(root, "bots.v2.json"), source);
  for (const id of ["cli_secret", "cli_state"]) await mkdir(join(root, "apps", id, "secrets"), { recursive: true });
  await writeFile(join(root, "apps", "cli_secret", "secrets", "app.json"), "bad secret");
  await writeFile(join(root, "apps", "cli_state", "state.json"), "bad state");
  const result = await startup(root);
  assert.deepEqual(Object.keys(result.ready), ["cli_good"]);
  assert.deepEqual(Object.keys(result.repair).sort(), ["cli_identity", "cli_secret", "cli_state"]);
  assert.equal(await readFile(join(root, "bots.v2.json"), "utf8"), source);
  assert.equal(await readFile(join(root, "apps", "cli_secret", "secrets", "app.json"), "utf8"), "bad secret");
  assert.equal(await readFile(join(root, "apps", "cli_state", "state.json"), "utf8"), "bad state");
});
test("M1-18 corrupted catalog leaves legacy independently loadable and management paused", async t => {
  const root = await rootFor(t);
  await writeFile(join(root, "bots.v2.json"), "broken catalog");
  const result = await startup(root);
  assert.equal(result.managementAvailable, false);
  assert.deepEqual(result.legacy.state.get().seen, []);
  assert.equal(await readFile(join(root, "bots.v2.json"), "utf8"), "broken catalog");
  await result.legacy.close();
});

test("M1-19 legacy app identity wins over case aliases and role credentials must match", async t => {
  const root = await rootFor(t);
  await mkdir(join(root, "secrets"), { recursive: true });
  await writeFile(join(root, "secrets", "app.json"), JSON.stringify({ appId: "cli_Legacy", appSecret: "fictional" }));
  const source = JSON.stringify({ version: 2, legacy: { layout: "root" }, apps: { cli_legacy: role("cli_legacy"), cli_other: role("cli_other"), cli_good: role("cli_good") } });
  await writeFile(join(root, "bots.v2.json"), source);
  await mkdir(join(root, "apps", "cli_other", "secrets"), { recursive: true });
  await writeFile(join(root, "apps", "cli_other", "secrets", "app.json"), JSON.stringify({ appId: "cli_different", appSecret: "fictional" }));
  const result = await startup(root);
  assert.deepEqual(Object.keys(result.ready), ["cli_good"]);
  assert.deepEqual(Object.keys(result.repair).sort(), ["cli_legacy", "cli_other"]);
  assert.equal(await readFile(join(root, "bots.v2.json"), "utf8"), source);
  await result.legacy.close();
});

test("M1-20 duplicate case aliases isolate both roles independent of insertion order", async t => {
  const root = await rootFor(t);
  await writeFile(join(root, "bots.v2.json"), JSON.stringify({ version: 2, legacy: null, apps: { cli_ONE: role("cli_ONE"), cli_one: role("cli_one"), cli_ok: role("cli_ok") } }));
  const result = await startup(root);
  assert.deepEqual(Object.keys(result.ready), ["cli_ok"]);
  assert.deepEqual(Object.keys(result.repair).sort(), ["cli_ONE", "cli_one"]);
  await result.legacy.close();
});

test("M1-21 unknown legacy identity does not allow a potentially conflicting role", async t => {
  const root = await rootFor(t);
  await mkdir(join(root, "secrets"), { recursive: true });
  await writeFile(join(root, "secrets", "app.json"), "corrupt");
  await writeFile(join(root, "bots.v2.json"), JSON.stringify({ version: 2, legacy: { layout: "root" }, apps: { cli_role: role("cli_role") } }));
  const result = await startup(root);
  assert.deepEqual(Object.keys(result.ready), []);
  assert.deepEqual(Object.keys(result.repair), ["cli_role"]);
  assert.equal(await readFile(join(root, "secrets", "app.json"), "utf8"), "corrupt");
  await result.legacy.close();
});

test("M1-23 startup prioritizes legacy and outstanding reservations over conflicting roles", async t => {
  const root = await rootFor(t);
  const { emptyState } = await import("../../shared/state.ts");
  const state = emptyState();
  state.bindings.push({ chatId: "chat", agentId: "legacy-agent", ownerOpenId: "owner", boundAt: "time" });
  await writeFile(join(root, "state.json"), JSON.stringify(state));
  const target = (agentId: string) => ({ agentId, cwd: "D:/work", ownerOpenId: "owner", boundAt: "time" });
  await writeFile(join(root, "bots.v2.json"), JSON.stringify({ version: 2, legacy: { layout: "root" }, apps: {
    cli_legacy: { ...role("cli_legacy"), target: target("legacy-agent") },
    cli_reserved: { ...role("cli_reserved"), target: target("planned-agent") },
    cli_good: { ...role("cli_good"), target: target("free-agent") },
  } }));
  await writeFile(join(root, "bot-operations.v1.json"), JSON.stringify({ version: 1, operations: { op: { id: "op", managerAppId: "cli_manager", managerOwnerOpenId: "owner", formMessageId: "form", phase: "starting", name: "n", description: "", profileId: "p", profileFingerprint: "f", cwd: "D:/work", plannedAgentId: "planned-agent" } } }));
  const result = await startup(root);
  assert.deepEqual(Object.keys(result.ready), ["cli_good"]);
  assert.deepEqual(Object.keys(result.repair).sort(), ["cli_legacy", "cli_reserved"]);
  await result.legacy.close();
});
