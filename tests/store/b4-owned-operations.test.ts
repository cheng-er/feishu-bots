import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateStore } from "../../server/store/state-store.ts";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";
import * as catalog from "../../server/store/bot-catalog.ts";

test("B4-03 runtime receives the same operations store used by ownership", async () => {
  const getter = (catalog as any).operationsForLegacy;
  assert.equal(typeof getter, "function");
  const root = await mkdtemp(join(tmpdir(), "b4-owned-"));
  const legacy = new StateStore({ root }); const operations = new BotOperationsStore({ root });
  const bots = new catalog.BotCatalogStore({ root });
  try {
    await Promise.all([legacy.load(), operations.load(), bots.load()]);
    assert.equal(getter(legacy), undefined);
    new catalog.AgentOwnership({ catalog: bots, operations, legacy });
    assert.equal(getter(legacy), operations);
  } finally {
    await Promise.all([legacy.close(), operations.close(), bots.close()]);
    await rm(root, { recursive: true, force: true });
  }
});
