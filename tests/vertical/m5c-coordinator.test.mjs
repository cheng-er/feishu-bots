import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBotCoordinator } from "../../server/bots/coordinator.ts";

test("M5c coordinator injects live read-only target ownership into compatibility runtime", async t => {
  const root = await mkdtemp(join(tmpdir(), "m5c-catalog-"));
  const app = "cli_0000000000000002";
  await writeFile(join(root, "bots.v2.json"), JSON.stringify({ version: 2, legacy: null, apps: {
    [app]: { appId: app, name: "fixture", description: "", origin: "register", enabled: false,
      managedBy: { appId: "cli_0000000000000001", openId: "owner" },
      target: { agentId: "reserved-agent", cwd: root, ownerOpenId: "owner", boundAt: "2026-01-01T00:00:00.000Z" } },
  } }));
  let injected;
  const legacy = { start: async () => {}, dispose: async () => {}, status: () => ({ state: "running" }), connectionStatus: () => undefined };
  const coordinator = createBotCoordinator({ root, home: root, claimApplication: async () => async () => {} }, deps => { injected = deps.roleOwned; return legacy; });
  t.after(async () => { await coordinator.dispose(); await rm(root, { recursive: true, force: true }); });
  assert.equal(injected("reserved-agent"), true);
  await coordinator.start();
  assert.equal(coordinator.roleOwned("reserved-agent"), true);
  assert.equal(injected("reserved-agent"), true);
  assert.equal(injected("free-agent"), false);
});
