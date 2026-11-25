import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { MediaChannelPort, MediaUploadResult } from "../../../server/core/types.ts";
import type { SendResult } from "../../../server/core/types.ts";
import { createMediaCapabilities } from "../../../server/media/capabilities.ts";
import { createMediaOutbound, type MediaSessionSnapshot } from "../../../server/media/outbound.ts";
import { MediaRequestStore } from "../../../server/store/media-files.ts";
import { PNG, TEXT, appId, declaration, installDeclaration } from "./media-support.ts";

const requestId = "12345678-9abc-4def-8abc-123456789abc";
const now = "2026-01-10T00:00:00.000Z";
const boundAt = "2026-01-01T00:00:00.000Z";

type UploadCall = { kind: "image" | "file"; fileName: string; bytes: Uint8Array };
type SendCall = { chatId: string; kind: "image" | "file"; key: string; uuid: string };

async function setup(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "feishu-g1-outbound-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const root = join(home, "plugin-data", "feishu-bots");
  const cwd = join(home, "agent-cwd");
  await writeFile(join(home, "keep.txt"), "keep");
  await mkdir(cwd, { recursive: true });
  await writeFile(join(cwd, "note.txt"), "hello");
  await writeFile(join(cwd, "photo.png"), PNG);
  let binding = { agentId: "agent-question", chatId: "chat-question", boundAt, ownerOpenId: "owner" };
  const uploads: UploadCall[] = [];
  const sends: SendCall[] = [];
  let uploadResult: MediaUploadResult = { kind: "uploaded", key: "img_key" };
  let sendResult: SendResult = { kind: "sent", messageId: "om_media" };
  let duringUpload: () => void = () => {};
  const source: MediaChannelPort = {
    openResource: async () => ({ kind: "unknown" }),
    uploadMedia: async input => {
      uploads.push({ kind: input.kind, fileName: input.fileName, bytes: input.bytes });
      duringUpload();
      return uploadResult;
    },
    sendMediaMessage: async (chatId, kind, key, uuid) => {
      sends.push({ chatId, kind, key, uuid });
      return sendResult;
    },
  };
  let session: MediaSessionSnapshot = {
    kind: "ready", appId, generation: 1, source, bindings: [binding],
    snapshot: async () => ({ archived: false, cwd }),
  };
  const capabilities = createMediaCapabilities(root);
  await installDeclaration(root, declaration(binding.agentId, binding.chatId, binding.boundAt));
  await capabilities.load();
  const requests = new MediaRequestStore({ root });
  const controller = createMediaOutbound({
    readSession: () => session,
    capabilities,
    requests,
    now: () => now,
  });
  return {
    cwd, root, uploads, sends, controller, requests, capabilities,
    set uploadResult(value: MediaUploadResult) { uploadResult = value; },
    set sendResult(value: SendResult) { sendResult = value; },
    set duringUpload(value: () => void) { duringUpload = value; },
    set session(value: MediaSessionSnapshot) { session = value; },
    set binding(value: typeof binding) { binding = value; session = { ...session, bindings: [value] } as MediaSessionSnapshot; },
    get binding() { return binding; },
    send(input: { requestId: string; relativePath: string }, signal?: AbortSignal) {
      return controller.send({ agentId: binding.agentId, input, signal });
    },
  };
}

test("G1-04f an approved file is uploaded and sent to the current binding group", async t => {
  const f = await setup(t);
  const result = await f.send({ requestId, relativePath: "note.txt" });
  assert.deepEqual(result, { status: "confirmed" });
  assert.equal(f.uploads.length, 1);
  assert.equal(f.uploads[0].kind, "file");
  assert.equal(f.uploads[0].fileName, "note.txt");
  assert.deepEqual(Buffer.from(f.uploads[0].bytes).toString("utf8"), "hello");
  assert.equal(f.sends.length, 1);
  assert.deepEqual(f.sends[0], {
    chatId: "chat-question", kind: "file", key: "img_key", uuid: f.sends[0].uuid,
  });
  assert.match(f.sends[0].uuid, /^media:[0-9a-f]{40}$/);
});

test("G1-06e the same request ID replays its result and a changed path is rejected", async t => {
  const f = await setup(t);
  assert.deepEqual(await f.send({ requestId, relativePath: "note.txt" }), { status: "confirmed" });
  assert.deepEqual(await f.send({ requestId, relativePath: "note.txt" }), { status: "confirmed" });
  assert.equal(f.uploads.length, 1);
  assert.equal(f.sends.length, 1);
  assert.deepEqual(await f.send({ requestId, relativePath: "photo.png" }),
    { status: "rejected", code: "G_REQUEST_CONFLICT", retryAfterMs: null });
  assert.equal(f.uploads.length, 1);
  assert.equal(f.sends.length, 1);
});

test("G1-05b upload, send and authorization failures settle at their own stage", async t => {
  const f = await setup(t);
  f.uploadResult = { kind: "unknown" };
  assert.deepEqual(await f.send({ requestId, relativePath: "note.txt" }), {
    status: "uncertain", code: "SEND_UNCERTAIN", retryAfterMs: null,
  });
  assert.equal(f.sends.length, 0);
  assert.deepEqual(await f.send({ requestId, relativePath: "note.txt" }), {
    status: "uncertain", code: "SEND_UNCERTAIN", retryAfterMs: null,
  });
  assert.equal(f.uploads.length, 1);

  const other = await setup(t);
  other.uploadResult = { kind: "rejected", code: "FEISHU_99991672" };
  assert.deepEqual(await other.send({ requestId, relativePath: "note.txt" }),
    { status: "rejected", code: "FEISHU_REJECTED", retryAfterMs: null, reason: "host_failed" });
  assert.equal(other.sends.length, 0);

  const third = await setup(t);
  third.sendResult = { kind: "unknown" };
  assert.deepEqual(await third.send({ requestId, relativePath: "note.txt" }), {
    status: "uncertain", code: "SEND_UNCERTAIN", retryAfterMs: null,
  });
  assert.equal(third.uploads.length, 1);
  assert.equal(third.sends.length, 1);
  third.sendResult = { kind: "sent", messageId: "later" };
  assert.deepEqual(await third.send({ requestId, relativePath: "note.txt" }), {
    status: "uncertain", code: "SEND_UNCERTAIN", retryAfterMs: null,
  });
  assert.equal(third.sends.length, 1);

  const fourth = await setup(t);
  fourth.sendResult = { kind: "rate_limited", retryAfterMs: 3000 };
  assert.deepEqual(await fourth.send({ requestId, relativePath: "note.txt" }),
    { status: "rejected", code: "FEISHU_RATE_LIMIT", retryAfterMs: 3000 });
});

test("G1-07a a rebind or session change between upload and send blocks the old request", async t => {
  const f = await setup(t);
  f.duringUpload = () => {
    f.binding = { ...f.binding, boundAt: "2026-01-02T00:00:00.000Z" };
  };
  assert.deepEqual(await f.send({ requestId, relativePath: "note.txt" }),
    { status: "rejected", code: "G_NOT_AUTHORIZED", retryAfterMs: null });
  assert.equal(f.uploads.length, 1);
  assert.equal(f.sends.length, 0);

  const g = await setup(t);
  g.duringUpload = () => {
    g.session = { ...(g.session as Extract<MediaSessionSnapshot, { kind: "ready" }>), generation: 2 };
  };
  assert.deepEqual(await g.send({ requestId, relativePath: "note.txt" }),
    { status: "rejected", code: "STOPPED", retryAfterMs: null });
  assert.equal(g.sends.length, 0);

  const h = await setup(t);
  h.duringUpload = () => {
    h.session = { kind: "stopped" };
  };
  assert.deepEqual(await h.send({ requestId, relativePath: "note.txt" }),
    { status: "rejected", code: "STOPPED", retryAfterMs: null });
});

test("G1-08b unapproved sessions, bad paths, empty files and oversize images have no external effect", async t => {
  const f = await setup(t);
  const cancel = new AbortController();
  cancel.abort();
  assert.deepEqual(await f.send({ requestId, relativePath: "note.txt" }, cancel.signal),
    { status: "rejected", code: "STOPPED", retryAfterMs: null });
  assert.equal(f.uploads.length, 0);

  for (const [index, path] of ["../keep.txt", "note.txt:stream", "CON"].entries()) {
    assert.deepEqual(await f.send({ requestId: "12345678-9abc-4def-8abc-" + String(100 + index).padStart(12, "0"), relativePath: path }),
      { status: "rejected", code: "G_INVALID_DATA", retryAfterMs: null, reason: "unsafe_path" }, path);
  }
  assert.deepEqual(await f.send({ requestId: "12345678-9abc-4def-8abc-000000000104", relativePath: "C:/keep.txt" }),
    { status: "rejected", code: "G_INVALID_DATA", retryAfterMs: null });
  await writeFile(join(f.cwd, "empty.txt"), new Uint8Array(0));
  assert.deepEqual(await f.send({ requestId: "12345678-9abc-4def-8abc-000000000099", relativePath: "empty.txt" }),
    { status: "rejected", code: "G_INVALID_DATA", retryAfterMs: null, reason: "empty" });
  assert.equal(f.uploads.length, 0);
  assert.equal(f.sends.length, 0);

  f.session = { ...(f.session as Extract<MediaSessionSnapshot, { kind: "ready" }>), bindings: [] };
  assert.deepEqual(await f.send({ requestId: "12345678-9abc-4def-8abc-000000000098", relativePath: "note.txt" }),
    { status: "rejected", code: "G_NOT_AUTHORIZED", retryAfterMs: null });
  assert.equal(f.uploads.length, 0);
});

test("G1-04g image limits use the real 10 MB ceiling at the outbound boundary", async t => {
  const f = await setup(t);
  const exact = Buffer.alloc(10 * 1024 * 1024);
  PNG.forEach((value, index) => { exact[index] = value; });
  await writeFile(join(f.cwd, "exact.png"), exact);
  assert.deepEqual(await f.send({ requestId: "12345678-9abc-4def-8abc-000000000001", relativePath: "exact.png" }),
    { status: "confirmed" });
  assert.equal(f.uploads[0].bytes.byteLength, 10 * 1024 * 1024);
  const over = Buffer.alloc(10 * 1024 * 1024 + 1);
  PNG.forEach((value, index) => { over[index] = value; });
  await writeFile(join(f.cwd, "over.png"), over);
  assert.deepEqual(await f.send({ requestId: "12345678-9abc-4def-8abc-000000000002", relativePath: "over.png" }),
    { status: "rejected", code: "G_INVALID_DATA", retryAfterMs: null, reason: "too_large" });
  assert.equal(f.uploads.length, 1);
});
