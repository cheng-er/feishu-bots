import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { claimBotLease, createBotCoordinator } from "../../server/bots/coordinator.ts";
import { createRuntime } from "../../server/runtime.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLark } from "../fakes/fake-lark.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";

const legacyId = "cli_0000000000000099";
const roleId = "cli_0000000000000098";

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "m2a-review-"));
  const storage = assembleStorage(root);
  await storage.secrets.write({ appId: legacyId, appSecret: "fixture" });
  await storage.close();
  const clock = new FakeClock();
  const fake = new FakeLark();
  const port = new FakePaseo(clock);
  port.receipts = options.receipts !== false;
  if (options.role) {
    const role = { appId: roleId, name: "fixture", description: "", origin: "import",
      managedBy: { appId: legacyId, openId: "manager" }, enabled: false,
      target: { agentId: "reserved", cwd: root, ownerOpenId: "owner", boundAt: clock.now() } };
    await writeFile(join(root, "bots.v2.json"), JSON.stringify({ version: 2, legacy: { layout: "root" }, apps: { [roleId]: role } }));
  }
  const coordinator = createBotCoordinator({
    root, home: root, clock, feishu: fake.deps, connect: async () => port,
    ...(options.claimApplication ? { claimApplication: options.claimApplication } : {}),
  }, createRuntime);
  t.after(async () => { await coordinator.dispose(); await rm(root, { recursive: true, force: true }); });
  return { coordinator, root };
}

test("M2a-返工1-01 isolated offline fixtures can supply separate app leases", async t => {
  const claimed = [];
  const lease = root => async appId => {
    claimed.push([root, appId]);
    return async () => {};
  };
  const first = await fixture(t, { claimApplication: lease("first") });
  const second = await fixture(t, { claimApplication: lease("second") });
  await Promise.all([first.coordinator.start(), second.coordinator.start()]);
  assert.deepEqual([first.coordinator.legacy.status().state, second.coordinator.legacy.status().state], ["running", "running"]);
  assert.deepEqual(claimed.sort(), [["first", legacyId], ["second", legacyId]]);
});

test("M2a-返工1-02 legacy startup failure releases the actual app lease", async t => {
  const { coordinator } = await fixture(t, { receipts: false });
  await coordinator.start();
  assert.equal(coordinator.legacy.status().state, "error");
  assert.equal(coordinator.legacy.connectionStatus().connection, "failed");
  await assert.doesNotReject(async () => {
    const release = await claimBotLease("app:" + legacyId);
    await release();
  });
});

test("M2a-返工1-02b failed state loading releases the root lease", async t => {
  const { coordinator, root } = await fixture(t);
  await writeFile(join(root, "state.json"), "{broken");
  await assert.rejects(coordinator.start());
  const canonical = await realpath(root);
  const identity = process.platform === "win32" ? canonical.toLowerCase() : canonical;
  await assert.doesNotReject(async () => {
    const release = await claimBotLease("root:" + identity);
    await release();
  });
});

test("M2a-返工1-04 pairing uses the runtime clock for its reservation", async t => {
  const { coordinator } = await fixture(t, { role: true });
  await coordinator.start();
  await assert.rejects(coordinator.legacy.pairing.create("reserved"), /Agent is occupied/);
  assert.ok((await coordinator.legacy.pairing.create("free")).pairCode);
});
