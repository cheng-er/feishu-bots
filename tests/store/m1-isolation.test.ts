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
