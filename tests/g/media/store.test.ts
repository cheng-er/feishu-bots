import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { PluginStateSchema } from "../../../shared/state.ts";
import { MediaFileStore, MediaRequestStore, mediaBindingDir } from "../../../server/store/media-files.ts";

const DAY = 24 * 60 * 60 * 1000;
const binding = { agentId: "agent-question", chatId: "chat-question", boundAt: "2026-01-01T00:00:00.000Z", ownerOpenId: "owner" };
const other = { ...binding, agentId: "agent-coding", chatId: "chat-coding" };
const now = "2026-01-10T00:00:00.000Z";

async function root(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "feishu-g1-store-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  return join(home, "plugin-data", "feishu-bots");
}

test("G1-03a inbound paths derive from the binding identity under media/", async t => {
  const base = await root(t);
  const store = new MediaFileStore({ root: base });
  const saved = await store.save({ binding, jobId: "om_1", extension: "png", bytes: new Uint8Array([1, 2, 3]), now });
  const second = await store.save({ binding: other, jobId: "om_1", extension: "png", bytes: new Uint8Array([4]), now });
  assert.match(saved.path, /^media\/[0-9a-f]{32}\/[0-9a-f]{32}\.png$/);
  assert.notEqual(saved.path.split("/")[1], second.path.split("/")[1]);
  assert.equal(saved.path.split("/")[1], mediaBindingDir(binding));
  assert.equal(saved.path.split("/")[1], mediaBindingDir(binding));
  const reread = await store.read(saved.path, 10);
  assert.deepEqual(reread, { kind: "ok", bytes: new Uint8Array([1, 2, 3]), size: 3 });
  assert.deepEqual(await store.read(saved.path, 2), { kind: "too_large" });
  assert.deepEqual(await store.read("../state.json", 10), { kind: "invalid" });
  assert.deepEqual(await store.read(saved.path.replace(/\.png$/, ".png"), 10), { kind: "ok", bytes: new Uint8Array([1, 2, 3]), size: 3 });
});

test("G1-03b cleanup removes files at the seven-day boundary and leaves fresh directories alone", async t => {
  const base = await root(t);
  const store = new MediaFileStore({ root: base });
  const old = await store.save({ binding, jobId: "om_old", extension: "txt", bytes: new Uint8Array([1]), now });
  const fresh = await store.save({ binding: other, jobId: "om_fresh", extension: "txt", bytes: new Uint8Array([2]), now });
  const oldPath = join(base, old.path);
  const freshPath = join(base, fresh.path);
  const stale = new Date(Date.parse(now) - 8 * DAY);
  await utimes(oldPath, stale, stale);
  const removed = await store.cleanup(now);
  assert.equal(removed, 1);
  assert.equal(await store.exists(old.path), false);
  assert.equal(await store.exists(fresh.path), true);
  await utimes(freshPath, stale, stale);
  assert.equal(await store.cleanup(now), 1);
  assert.equal(await store.exists(fresh.path), false);
  assert.equal(await store.cleanup(now), 0);
});

test("G1-03c old job entries load with media null and new media entries round-trip", () => {
  const legacy = {
    version: 1, seen: [], bindings: [],
    jobs: [{
      id: "om_text", chatId: "chat", agentId: "agent", text: "hello", createdAt: now,
      dispatch: "sent", after: null, reply: null, card: null,
    }],
  };
  const parsed = PluginStateSchema.parse(legacy);
  assert.equal(parsed.jobs[0].media, null);
  const media = {
    kind: "image", fileKey: "img_key", fileName: null, appId: "cli_00000000000000a1", binding,
    stage: "saved", path: "media/abc/def.png", savedAt: now, mimeType: "image/png", upload: null,
  };
  const withMedia = PluginStateSchema.parse({ ...legacy, jobs: [{ ...legacy.jobs[0], media }] });
  assert.deepEqual(withMedia.jobs[0].media, media);
  for (const invalid of [
    { ...media, stage: "queued" },
    { ...media, stage: "saved", path: null },
    { ...media, stage: "uploaded", upload: null },
    { ...media, stage: "uploaded", upload: { id: "u", fileName: "a", mimeType: "text/plain", size: -1, path: "/p" } },
  ]) {
    assert.equal(PluginStateSchema.safeParse({ ...legacy, jobs: [{ ...legacy.jobs[0], media: invalid }] }).success, false);
  }
});

test("G1-06c outbound request records replay the settled result after a restart and reject conflicts", async t => {
  const base = await root(t);
  const scope = {
    appId: "cli_00000000000000a1", agentId: binding.agentId, chatId: binding.chatId, boundAt: binding.boundAt,
    operation: "send_file" as const, requestId: "12345678-9abc-4def-8abc-123456789abc",
  };
  const first = new MediaRequestStore({ root: base });
  assert.deepEqual(await first.begin(scope, "a".repeat(64)), { kind: "new" });
  await first.settle(scope, "a".repeat(64), { status: "confirmed" });
  await first.close();

  const second = new MediaRequestStore({ root: base });
  assert.deepEqual(await second.lookup(scope, "a".repeat(64)), { kind: "reuse", state: { status: "confirmed" } });
  assert.deepEqual(await second.begin(scope, "b".repeat(64)), { kind: "conflict" });
  await second.close();
  const persisted = JSON.parse(await readFile(join(base, "media", "outbound.json"), "utf8"));
  assert.equal(persisted.version, 1);
  assert.equal(persisted.records.length, 1);
});

test("G1-06d a corrupt request record file fails closed without overwriting it", async t => {
  const base = await root(t);
  await mkdir(join(base, "media"), { recursive: true });
  const path = join(base, "media", "outbound.json");
  await writeFile(path, "{broken", "utf8");
  const store = new MediaRequestStore({ root: base });
  const scope = {
    appId: "cli_00000000000000a1", agentId: binding.agentId, chatId: binding.chatId, boundAt: binding.boundAt,
    operation: "send_file" as const, requestId: "12345678-9abc-4def-8abc-123456789abc",
  };
  await assert.rejects(store.begin(scope, "a".repeat(64)), { code: "STORE_CORRUPT" });
  assert.equal(await readFile(path, "utf8"), "{broken");
  await store.close();
});
