import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rename, rm, stat as fsStat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import type { MediaChannelPort, MediaSourcePort, MediaUploadResult, SendResult } from "../../../server/core/types.ts";
import { createHash } from "node:crypto";
import { gInputFingerprint } from "../../../shared/g-common.ts";
import { acquireInbound, newInboundMedia, uploadInbound } from "../../../server/media/inbound.ts";
import { readOutboundFile } from "../../../server/media/file-source.ts";
import { validateRelativePath } from "../../../server/media/model.ts";
import { createMediaOutbound } from "../../../server/media/outbound.ts";
import { createMediaAgentTool } from "../../../server/media/agent-tool.ts";
import { readBoundedStream } from "../../../server/media/read.ts";
import { MediaFileStore, MediaRequestStore } from "../../../server/store/media-files.ts";
import { appId, FakeMediaLarkHttp, installDeclaration, PNG, TEXT, declaration } from "./media-support.ts";
import { FakeClock } from "../../fakes/fake-clock.ts";

const boundAt = "2026-01-01T00:00:00.000Z";
const requestId = "12345678-9abc-4def-8abc-123456789abc";
const binding = { agentId: "agent-question", chatId: "oc_question", boundAt, ownerOpenId: "ou_owner" };
const media = newInboundMedia({ kind: "file", fileKey: "fixture", fileName: "note.txt" }, appId, binding);
const bytes = Buffer.from("fixture");

function deferred<T = void>() {
  return Promise.withResolvers<T>();
}

async function temp(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "feishu-g1-rework-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function outbound(t: TestContext, options: { maxRecords?: number; ttlMs?: number; now?: () => string } = {}) {
  const root = await temp(t);
  const cwd = join(root, "cwd");
  await mkdir(cwd);
  await writeFile(join(cwd, "note.txt"), bytes);
  const uploads: { kind: string; fileName: string; bytes: Uint8Array }[] = [];
  const sends: { chatId: string; kind: string; key: string; uuid: string; aborted?: boolean }[] = [];
  let uploadResult: MediaUploadResult = { kind: "uploaded", key: "key-1" };
  let sendResult: SendResult = { kind: "sent", messageId: "m" };
  const source: MediaChannelPort & {
    sendMediaMessageGuarded?: (chatId: string, kind: "image" | "file", key: string, uuid: string, guard: () => boolean, signal?: AbortSignal) => Promise<unknown>;
  } = {
    openResource: async () => ({ kind: "unknown" }),
    uploadMedia: async input => {
      uploads.push({ kind: input.kind, fileName: input.fileName, bytes: input.bytes });
      return uploadResult;
    },
    sendMediaMessage: async (chatId, kind, key, uuid, signal) => {
      sends.push({ chatId, kind, key, uuid, aborted: signal?.aborted });
      return sendResult;
    },
  };
  let session = {
    kind: "ready" as const, appId, generation: 1, source, bindings: [binding],
    snapshot: async () => ({ archived: false, cwd }),
  };
  const now = options.now ?? (() => boundAt);
  const store = new MediaRequestStore({ root, now, ...options });
  const capabilities = {
    load: async () => {},
    snapshot: () => ({ status: "loaded" as const, declaration: declaration(binding.agentId, binding.chatId, boundAt) }),
    approve: (b: typeof binding, a: string) => b && a === appId
      ? { binding: b, declarationBinding: { bindingId: "question" }, declaration: declaration(binding.agentId, binding.chatId, boundAt) }
      : null,
  };
  const deps = { readSession: () => session as never, capabilities: capabilities as never, requests: store, now };
  const controller = () => createMediaOutbound(deps);
  return {
    root, cwd, uploads, sends, store, deps, controller,
    set uploadResult(value: MediaUploadResult) { uploadResult = value; },
    set sendResult(value: SendResult) { sendResult = value; },
    set session(value: typeof session) { session = value; },
    get session() { return session; },
    send(instance = controller(), signal?: AbortSignal, id = requestId) {
      return instance.send({ agentId: binding.agentId, input: { requestId: id, relativePath: "note.txt" }, signal });
    },
  };
}

test("G1-R1-01 a same requestId is single in-flight across controllers sharing the store", async t => {
  const f = await outbound(t);
  const first = deferred(), gate = deferred<SendResult>();
  f.session.source.sendMediaMessage = async (chat, kind, key, uuid) => {
    f.sends.push({ chatId: chat, kind, key, uuid });
    if (f.sends.length === 1) first.resolve();
    return gate.promise as Promise<SendResult>;
  };
  const a = f.send(f.controller());
  await first.promise;
  const b = f.send(f.controller());
  await delay(20);
  assert.equal(f.sends.length, 1, "only one wire POST while the first is in flight");
  gate.resolve({ kind: "sent", messageId: "m" });
  const [firstResult, secondResult] = await Promise.all([a, b]);
  assert.deepEqual(firstResult, { status: "confirmed" });
  assert.deepEqual(secondResult, { status: "confirmed" });
  assert.equal(f.uploads.length, 1);
});

test("G1-R1-02 a persisted sending intent freezes after restart instead of resending", async t => {
  const f = await outbound(t);
  const store = new MediaRequestStore({ root: f.root, now: () => boundAt });
  const scope = { appId, agentId: binding.agentId, chatId: binding.chatId, boundAt, operation: "send_file" as const, requestId };
  const hash = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
  const fingerprint = gInputFingerprint("send_file", { requestId, relativePath: "note.txt" }, hash);
  await store.admit(scope, fingerprint);
  await store.markUploaded(scope, fingerprint, "key-1");
  await store.markSending(scope, fingerprint, "key-1", "media:uuid");
  const restarted = new MediaRequestStore({ root: f.root, now: () => boundAt });
  const result = await createMediaOutbound({ ...f.deps, requests: restarted }).send({
    agentId: binding.agentId, input: { requestId, relativePath: "note.txt" },
  });
  assert.deepEqual(result, { status: "uncertain", code: "SEND_UNCERTAIN", retryAfterMs: null });
  assert.equal(f.sends.length, 0);
  assert.equal(f.uploads.length, 0);
});

test("G1-R1-03 confirmed is monotonic and late unknown cannot overwrite it", async t => {
  const root = await temp(t);
  const store = new MediaRequestStore({ root, now: () => boundAt });
  const scope = { appId, ...binding, operation: "send_file" as const, requestId };
  const fingerprint = "a".repeat(64);
  await store.admit(scope, fingerprint);
  const first = await store.settle(scope, fingerprint, { status: "confirmed" });
  const late = await store.settle(scope, fingerprint, { status: "uncertain", code: "SEND_UNCERTAIN", retryAfterMs: null });
  assert.deepEqual(first, { status: "confirmed" });
  assert.deepEqual(late, { status: "confirmed" });
  assert.deepEqual(await store.lookup(scope), { status: "confirmed" });
});

test("G1-R1-04 full capacity rejects new keys but keeps settled evidence", async t => {
  const root = await temp(t);
  const store = new MediaRequestStore({ root, maxRecords: 2, ttlMs: 86_400_000, now: () => boundAt });
  const scope = (n: number) => ({
    appId, ...binding, operation: "send_file" as const,
    requestId: "12345678-9abc-4def-8abc-" + String(n).padStart(12, "0"),
  });
  for (const n of [1, 2]) {
    assert.deepEqual(await store.admit(scope(n), String(n).repeat(64)), { kind: "new" });
    await store.settle(scope(n), String(n).repeat(64), { status: "rejected", code: "G_INVALID_DATA", retryAfterMs: null });
  }
  assert.deepEqual(await store.admit(scope(3), "c".repeat(64)), { kind: "busy" });
  assert.deepEqual(await store.admit(scope(1), "1".repeat(64)),
    { kind: "reuse", state: { status: "rejected", code: "G_INVALID_DATA", retryAfterMs: null } });
});

test("G1-R1-05 cancellation after admission or snapshot performs no upload", async t => {
  for (const phase of ["snapshot", "begin"] as const) {
    await t.test(phase, async t => {
      const f = await outbound(t);
      const ctl = new AbortController();
      if (phase === "snapshot") {
        f.session.snapshot = async () => { ctl.abort(); return { archived: false, cwd: f.cwd }; };
      } else {
        const original = f.store.admit.bind(f.store);
        f.store.admit = async (...args: Parameters<typeof original>) => {
          const result = await original(...args);
          ctl.abort();
          return result;
        };
      }
      const result = await f.send(f.controller(), ctl.signal);
      assert.deepEqual(result, { status: "rejected", code: "STOPPED", retryAfterMs: null });
      assert.equal(f.uploads.length, 0);
      assert.equal(f.sends.length, 0);
    });
  }
});

test("G1-R1-06 owner or binding changes during the host snapshot block the upload", async t => {
  for (const change of ["owner", "rebind"] as const) {
    await t.test(change, async t => {
      const f = await outbound(t);
      f.session.snapshot = async () => {
        f.session = { ...f.session, bindings: [change === "owner"
          ? { ...binding, ownerOpenId: "ou_new" }
          : { ...binding, boundAt: "2026-01-02T00:00:00.000Z" }] };
        return { archived: false, cwd: f.cwd };
      };
      const result = await f.send(f.controller());
      assert.deepEqual(result, { status: "rejected", code: "G_NOT_AUTHORIZED", retryAfterMs: null });
      assert.equal(f.uploads.length, 0);
      assert.equal(f.sends.length, 0);
    });
  }
});

test("G1-R1-07 host upload failure is definite and a malformed reference does not throw", async t => {
  const root = await temp(t);
  const files = new MediaFileStore({ root });
  const savedAt = boundAt;
  const save = await acquireInbound(media, "om", {
    openResource: async () => ({ kind: "opened", stream: Readable.from([bytes]), contentType: "text/plain", declaredSize: bytes.length }),
  }, files, new FakeClock());
  assert.equal(save.kind, "saved");
  if (save.kind !== "saved") return;
  const stored = { ...media, stage: "saved" as const, path: save.path, savedAt, mimeType: save.mimeType, fileName: save.fileName };
  const failed = await uploadInbound(stored, "om", { uploadFile: async () => ({ kind: "failed", error: "rejected" }) }, files, { now: () => boundAt });
  assert.deepEqual(failed, { kind: "rejected" });
  const malformed = await uploadInbound(stored, "om", { uploadFile: async () => ({ kind: "uploaded", file: null }) }, files, { now: () => boundAt });
  assert.deepEqual(malformed, { kind: "retry" });
});

test("G1-R1-08 stream release, deadline without destroy, and destroy exceptions", async t => {
  let destroyed = 0, consumed = 0;
  const declared = await acquireInbound(media, "om_declared",
    { openResource: async () => ({ kind: "opened", stream: { destroy() { destroyed++; }, async *[Symbol.asyncIterator]() { consumed++; yield bytes; } }, declaredSize: Number.MAX_SAFE_INTEGER }) },
    { save: async () => ({ path: "x", savedAt: boundAt }) }, new FakeClock());
  assert.deepEqual(declared, { kind: "rejected", reason: "too_large" });
  assert.equal(consumed, 0);
  assert.equal(destroyed, 1);

  const clock = new FakeClock();
  const gate = deferred();
  const stalled = readBoundedStream({ async *[Symbol.asyncIterator]() { await gate.promise; } }, 4, 30_000, clock);
  clock.advance(30_001);
  const observed = await Promise.race([stalled, delay(30).then(() => "pending" as const)]);
  assert.deepEqual(observed, { kind: "timeout" });
  gate.resolve();
  await stalled;

  const growth = await readBoundedStream({ destroy() { throw "cleanup-failed"; }, async *[Symbol.asyncIterator]() { yield Buffer.alloc(4); yield Buffer.alloc(1); } }, 4, 30_000, clock);
  assert.deepEqual(growth, { kind: "too_large" });
});

test("G1-R1-09 Windows device aliases and lone surrogates are rejected", () => {
  for (const path of ["CONIN$", "CONOUT$", "LPT\u00b2", "COM\u00b9", "NUL .txt", "CON .txt", "CLOCK$", "a\ud800b.txt"]) {
    assert.deepEqual(validateRelativePath(path), { ok: false }, JSON.stringify(path));
  }
});

test("G1-R1-10 a junction race cannot move the opened object outside cwd", async t => {
  const root = await temp(t);
  const cwd = join(root, "cwd"), outside = join(root, "outside"), link = join(cwd, "link");
  await mkdir(cwd); await mkdir(outside);
  const inner = join(cwd, "inner"); await mkdir(inner);
  await writeFile(join(inner, "same.txt"), "INSIDE");
  await writeFile(join(outside, "same.txt"), "SYNTHETIC");
  await symlink(outside, link, "junction");
  assert.equal((await readOutboundFile(cwd, "link/same.txt", 64, 64)).kind, "rejected");
  const target = join(link, "same.txt");
  const fs = await import("node:fs/promises");
  // open() resolves the real junction to the outside file, while realpath()
  // answers with the inside file. The opened fd and the reported path disagree.
  const io = {
    open: (path: string, flags: "r") => fs.open(path, flags),
    lstat: (path: string, options: { bigint: true }) => fs.lstat(path, options),
    stat: (path: string, options: { bigint: true }) => fs.lstat(path, options),
    realpath: (path: string) => path === target ? Promise.resolve(join(inner, "same.txt")) : fs.realpath(path),
  };
  const result = await readOutboundFile(cwd, "link/same.txt", 64, 64, io);
  assert.equal(result.kind, "rejected");
});

test("G1-R1-11 save preserves the first failure when close and rm also fail", async t => {
  const root = await temp(t);
  const io = {
    open: async () => ({
      writeFile: async () => { throw "write-failure"; },
      sync: async () => {},
      close: async () => { throw null; },
      stat: async () => ({ isFile: () => true, size: BigInt(bytes.length), dev: 1n, ino: 1n }),
      read: async () => ({ bytesRead: 0 }),
    }),
    rename: async () => {},
    rm: async (path: string) => { if (String(path).endsWith(".tmp")) throw undefined; },
    readdir: async () => [],
    lstat: async () => ({ isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false, size: BigInt(bytes.length), dev: 1n, ino: 1n }),
    stat: async () => ({ isFile: () => true, size: BigInt(bytes.length), mtimeMs: 0n }),
  };
  const store = new MediaFileStore({ root, io });
  const observed = await store.save({ binding, jobId: "msg", extension: "txt", bytes, now: boundAt })
    .then(() => ({ resolved: true }), error => error);
  assert.equal(observed, "write-failure");
});

test("G1-R1-13 inbound cancellation during open and file read saves and uploads nothing", async t => {
  const root = await temp(t);
  const files = new MediaFileStore({ root });
  const clock = new FakeClock();
  let saves = 0;
  const openCtl = new AbortController();
  const acquired = await acquireInbound(media, "om_cancel_open", {
    openResource: async () => {
      openCtl.abort();
      return { kind: "opened", stream: Readable.from([bytes]), contentType: "text/plain", declaredSize: bytes.length };
    },
  }, { save: async () => { saves++; return { path: "x", savedAt: boundAt }; } } as unknown as MediaFileStore, clock, openCtl.signal);
  assert.deepEqual(acquired, { kind: "cancelled" });
  assert.equal(saves, 0);

  const saved = await acquireInbound(media, "om_cancel_read", {
    openResource: async () => ({ kind: "opened", stream: Readable.from([bytes]), contentType: "text/plain", declaredSize: bytes.length }),
  }, files, clock);
  assert.equal(saved.kind, "saved");
  if (saved.kind !== "saved") return;
  const readCtl = new AbortController();
  let uploads = 0;
  const result = await uploadInbound(
    { ...media, stage: "saved", path: saved.path, savedAt: saved.savedAt, mimeType: saved.mimeType, fileName: saved.fileName },
    "om_cancel_read",
    { uploadFile: async () => { uploads++; return { kind: "unknown" }; } },
    { read: async () => { readCtl.abort(); return { kind: "ok", bytes, size: bytes.length }; } } as unknown as MediaFileStore,
    clock,
    readCtl.signal,
  );
  assert.deepEqual(result, { kind: "cancelled" });
  assert.equal(uploads, 0);
});

test("G1-R1-12 guarded Feishu send does not POST after cancel and unbind during token wait", async t => {
  const root = await temp(t);
  const home = join(root, "home");
  await mkdir(home);
  const pluginRoot = join(root, "plugin-data", "feishu-bots");
  await installDeclaration(pluginRoot, declaration(binding.agentId, binding.chatId, boundAt));
  await writeFile(join(home, "note.txt"), TEXT);
  const lark = new FakeMediaLarkHttp();
  const deps = await lark.installMedia(t);
  const entered = deferred(), gate = deferred();
  lark.token = async () => { entered.resolve(); await gate.promise; return { body: { code: 0, tenant_access_token: "fake-token", expire: 7200 } }; };
  const { FeishuChannel } = await import("../../../server/channel/feishu/feishu-channel.ts");
  const { createMediaCapabilities } = await import("../../../server/media/capabilities.ts");
  const channel = new FeishuChannel({ appId, appSecret: "fixture" }, deps);
  const capabilities = createMediaCapabilities(pluginRoot);
  await capabilities.load();
  const abort = new AbortController();
  const source = {
    openResource: channel.openResource.bind(channel),
    uploadMedia: async () => ({ kind: "uploaded" as const, key: "fixture-key" }),
    sendMediaMessage: channel.sendMediaMessage.bind(channel),
    sendMediaMessageGuarded: (chatId: string, kind: "image" | "file", key: string, uuid: string, guard: () => boolean, signal?: AbortSignal) =>
      channel.sendMediaMessageGuarded(chatId, kind, key, uuid, guard, signal),
  };
  const session = { kind: "ready" as const, appId, generation: 1, bindings: [binding], snapshot: async () => ({ archived: false, cwd: home }), source };
  const requests = new MediaRequestStore({ root: pluginRoot, now: () => boundAt });
  const controller = createMediaOutbound({ readSession: () => session as never, capabilities: capabilities as never, requests, now: () => boundAt });
  const pending = controller.send({ agentId: binding.agentId, input: { requestId, relativePath: "note.txt" }, signal: abort.signal });
  await entered.promise;
  (session as { bindings: typeof binding[] }).bindings = [];
  abort.abort();
  gate.resolve();
  const result = await pending;
  assert.equal(lark.mediaMessages.length, 0);
  assert.deepEqual(result, { status: "rejected", code: "STOPPED", retryAfterMs: null });
  await channel.stop();
});

test("G1-R1-14 the media tool reports distinct path, size and empty-file messages", async t => {
  const root = await temp(t);
  const cwd = join(root, "cwd");
  await mkdir(cwd);
  await writeFile(join(cwd, "note.txt"), bytes);
  const big = Buffer.alloc(10 * 1024 * 1024 + 1);
  PNG.forEach((value, index) => { big[index] = value; });
  await writeFile(join(cwd, "big.png"), big);
  await writeFile(join(cwd, "empty.txt"), new Uint8Array(0));
  const capabilities = {
    load: async () => {},
    snapshot: () => ({ status: "loaded" as const }),
    approve: (b: typeof binding) => b ? { binding: b, declarationBinding: { bindingId: "question" } } : null,
  };
  const session = {
    kind: "ready" as const, appId, generation: 1, bindings: [binding],
    source: { openResource: async () => ({ kind: "unknown" }), uploadMedia: async () => ({ kind: "unknown" }), sendMediaMessage: async () => ({ kind: "unknown" }) },
    snapshot: async () => ({ archived: false, cwd }),
  };
  const tool = createMediaAgentTool(root, capabilities as never, () => session as never, () => "en", () => boundAt);
  t.after(() => tool.stop());
  for (let index = 0; index < 50 && !tool.approved(binding.agentId); index++) await delay(5);
  assert.equal(tool.approved(binding.agentId), true);
  const context = {
    agent: { id: binding.agentId }, signal: new AbortController().signal, paseo: {},
  } as never;
  const invoke = (input: unknown) => tool.tool.execute(tool.tool.input.parse(input), context);
  assert.deepEqual(await invoke({ requestId, relativePath: "../outside.txt" }), {
    structuredContent: { status: "rejected", code: "G_INVALID_DATA", retryAfterMs: null },
    text: "The file was created, but the attachment wasn’t sent: The file path is not allowed.", isError: true,
  });
  assert.deepEqual(await invoke({ requestId: "12345678-9abc-4def-8abc-000000000201", relativePath: "big.png" }), {
    structuredContent: { status: "rejected", code: "G_INVALID_DATA", retryAfterMs: null },
    text: "The file was created, but the attachment wasn’t sent: That attachment is too large. Images can be up to 10 MB and files up to 30 MB.", isError: true,
  });
  assert.deepEqual(await invoke({ requestId: "12345678-9abc-4def-8abc-000000000202", relativePath: "empty.txt" }), {
    structuredContent: { status: "rejected", code: "G_INVALID_DATA", retryAfterMs: null },
    text: "The file was created, but the attachment wasn’t sent: This type of attachment isn’t supported yet.", isError: true,
  });
});
