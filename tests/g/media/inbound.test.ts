import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import type { HostMediaPort, HostUploadResult, MediaSourcePort } from "../../../server/core/types.ts";
import { acquireInbound, newInboundMedia, uploadInbound } from "../../../server/media/inbound.ts";
import { MediaFileStore } from "../../../server/store/media-files.ts";
import { FakeClock } from "../../fakes/fake-clock.ts";
import { PNG, TEXT, appId } from "./media-support.ts";

const binding = { agentId: "agent-question", chatId: "chat", boundAt: "2026-01-01T00:00:00.000Z", ownerOpenId: "owner" };
const media = { ...newInboundMedia({ kind: "image", fileKey: "key", fileName: null }, appId, binding), stage: "queued" as const };

async function root(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "feishu-g1-inbound-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

function source(open: MediaSourcePort["openResource"]): MediaSourcePort {
  return { openResource: open };
}

test("G1-02i inbound download rejects a definite error, oversize and empty content", async t => {
  const base = await root(t);
  const files = new MediaFileStore({ root: base });
  const clock = new FakeClock();
  assert.deepEqual(await acquireInbound(media, "om_1", source(async () => ({ kind: "rejected", code: "FEISHU_234003" })), files, clock),
    { kind: "rejected", reason: "source_rejected" });
  assert.deepEqual(await acquireInbound(media, "om_2", source(async () => ({
    kind: "opened", stream: Readable.from([PNG]), contentType: "image/png", declaredSize: 10 * 1024 * 1024 + 1,
  })), files, clock), { kind: "rejected", reason: "too_large" });
  assert.deepEqual(await acquireInbound(media, "om_3", source(async () => ({
    kind: "opened", stream: Readable.from([]), contentType: "image/png", declaredSize: 0,
  })), files, clock), { kind: "rejected", reason: "empty" });
  assert.deepEqual(await acquireInbound(media, "om_4", source(async () => ({
    kind: "opened", stream: Readable.from([TEXT]), contentType: "application/octet-stream", declaredSize: 20,
  })), files, clock), { kind: "rejected", reason: "invalid_type" });
});

test("G1-02j inbound download retries a timeout, a broken stream and a rate limit", async t => {
  const base = await root(t);
  const files = new MediaFileStore({ root: base });
  const clock = new FakeClock();
  const hanging = new Readable({ read() {} });
  const pending = acquireInbound(media, "om_5", source(async () => ({
    kind: "opened", stream: hanging, contentType: "image/png", declaredSize: null,
  })), files, clock);
  await (async () => { for (let index = 0; index < 50 && clock.pending === 0; index++) await delay(1); })();
  clock.advance(30_000);
  assert.deepEqual(await pending, { kind: "retry" });
  let sent = false;
  const broken = new Readable({
    read() {
      if (sent) return;
      sent = true;
      this.push(Buffer.from(PNG));
      process.nextTick(() => this.destroy(new Error("broken")));
    },
  });
  assert.deepEqual(await acquireInbound(media, "om_6", source(async () => ({
    kind: "opened", stream: broken, contentType: "image/png", declaredSize: null,
  })), files, clock), { kind: "retry" });
  assert.deepEqual(await acquireInbound(media, "om_7", source(async () => ({ kind: "rate_limited", retryAfterMs: 5000 })),
    files, clock), { kind: "retry", retryAfterMs: 5000 });
});

test("G1-05c a save failure and a wrong upload result are distinguished from a valid upload", async t => {
  const base = await root(t);
  const files = new MediaFileStore({ root: base });
  const clock = new FakeClock();
  const failingFiles = { save: async () => { throw new Error("disk full"); } } as unknown as MediaFileStore;
  assert.deepEqual(await acquireInbound(media, "om_8", source(async () => ({
    kind: "opened", stream: Readable.from([PNG]), contentType: "image/png", declaredSize: PNG.byteLength,
  })), failingFiles, clock), { kind: "rejected", reason: "save_failed" });

  const saved = await acquireInbound(media, "om_9", source(async () => ({
    kind: "opened", stream: Readable.from([PNG]), contentType: "image/png", declaredSize: PNG.byteLength,
  })), files, clock);
  assert.equal(saved.kind, "saved");
  if (saved.kind !== "saved") return;
  const stored = { ...media, stage: "saved" as const, path: saved.path, savedAt: saved.savedAt, mimeType: saved.mimeType, fileName: saved.fileName };

  const failedHost: HostMediaPort = { uploadFile: async () => ({ kind: "failed", error: "host" }) };
  assert.deepEqual(await uploadInbound(stored, "om_9", failedHost, files, clock), { kind: "rejected" });
  const unknownHost: HostMediaPort = { uploadFile: async () => ({ kind: "unknown" }) };
  assert.deepEqual(await uploadInbound(stored, "om_9", unknownHost, files, clock), { kind: "retry" });
  const shortHost: HostMediaPort = { uploadFile: async () => ({
    kind: "uploaded", file: { id: "u", fileName: saved.fileName, mimeType: saved.mimeType, size: 1, path: "/p" },
  }) };
  assert.deepEqual(await uploadInbound(stored, "om_9", shortHost, files, clock), { kind: "retry" });

  const host: HostMediaPort = { uploadFile: async input => ({
    kind: "uploaded",
    file: { id: "u", fileName: input.fileName, mimeType: input.mimeType, size: input.bytes.byteLength, path: "/host/file" },
  }) as HostUploadResult };
  const uploaded = await uploadInbound(stored, "om_9", host, files, clock);
  assert.equal(uploaded.kind, "uploaded");
  assert.equal(uploaded.kind === "uploaded" ? uploaded.file.size : 0, PNG.byteLength);
});

test("G1-05d a saved attachment older than seven days is settled as expired before upload", async t => {
  const base = await root(t);
  const files = new MediaFileStore({ root: base });
  const clock = new FakeClock();
  const saved = await acquireInbound(media, "om_10", source(async () => ({
    kind: "opened", stream: Readable.from([PNG]), contentType: "image/png", declaredSize: PNG.byteLength,
  })), files, clock);
  assert.equal(saved.kind, "saved");
  if (saved.kind !== "saved") return;
  clock.advance(7 * 24 * 60 * 60 * 1000);
  const stored = { ...media, stage: "saved" as const, path: saved.path, savedAt: saved.savedAt, mimeType: saved.mimeType, fileName: saved.fileName };
  const calls: string[] = [];
  const host: HostMediaPort = { uploadFile: async () => { calls.push("upload"); return { kind: "unknown" }; } };
  assert.deepEqual(await uploadInbound(stored, "om_10", host, files, clock), { kind: "expired" });
  assert.deepEqual(calls, []);
});
