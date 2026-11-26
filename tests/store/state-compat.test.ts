import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { StateStore } from "../../server/store/state-store.ts";

const legacy = { version: 1, seen: ["event"], bindings: [], jobs: [] };
async function fixture(t: TestContext, contents: string) {
  const root = await mkdtemp(join(tmpdir(), "feishu-compat-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "state.json");
  await writeFile(path, contents);
  return { path, store: new StateStore({ root }) };
}

test("P5-store-legacy-v1-persists-defaults-on-update", async t => {
  const contents = JSON.stringify(legacy);
  const { path, store } = await fixture(t, contents);
  await store.load();
  const expected = {
    ...legacy,
    pairings: [],
    pairLocks: [],
    approvals: [],
    f6AppId: null,
    verifiedFeishuIdentity: null,
    feishuIdentityChallenge: null,
    groupCreations: [],
  };
  assert.deepEqual(store.get(), expected);
  assert.equal(await readFile(path, "utf8"), contents);
  await store.update(draft => { draft.seen.push("next"); });
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { ...expected, seen: ["event", "next"] });
});

test("M2b-返工1 role session generations round-trip as opaque identifiers", async t => {
  const roleSessions = [
    { chatId: "current", generation: "34ea269b-6c90-4861-8fc5-bb57567750be", active: true },
    { chatId: "older", generation: "x".repeat(40), active: false },
  ];
  const { path, store } = await fixture(t, JSON.stringify({ ...legacy, roleSessions }));
  await assert.doesNotReject(() => store.load());
  assert.deepEqual(store.get().roleSessions, roleSessions);
  await store.update(draft => { draft.seen.push("next"); });
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")).roleSessions, roleSessions);
});

test("P9-store-duplicate-agent-corrupt-preserves-file", async t => {
  const bindings = ["first", "second"].map(chatId => ({
    chatId, agentId: "agent", ownerOpenId: "owner", boundAt: "2026-01-01T00:00:00Z",
  }));
  const contents = JSON.stringify({ ...legacy, bindings }, null, 2);
  const { path, store } = await fixture(t, contents);
  await assert.rejects(store.load(), { code: "STORE_CORRUPT" });
  assert.equal(await readFile(path, "utf8"), contents);
});
