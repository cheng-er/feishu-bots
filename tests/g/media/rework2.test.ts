import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import type { MediaChannelPort, MediaUploadResult, SendResult } from "../../../server/core/types.ts";
import { readOutboundFile, type FileIo } from "../../../server/media/file-source.ts";
import { createMediaOutbound } from "../../../server/media/outbound.ts";
import { MediaRequestStore } from "../../../server/store/media-files.ts";
import { appId, declaration } from "./media-support.ts";

const boundAt = "2026-01-01T00:00:00.000Z";
const requestId = "12345678-9abc-4def-8abc-123456789abc";
const binding = { agentId: "agent-question", chatId: "oc_question", boundAt, ownerOpenId: "ou_owner" };
const bytes = Buffer.from("fixture");

function deferred<T = void>() {
  return Promise.withResolvers<T>();
}

function stats(size: number, ino = 1n, kind: "file" | "directory" | "link" = "file") {
  return {
    isFile: () => kind === "file",
    isDirectory: () => kind === "directory",
    isSymbolicLink: () => kind === "link",
    size: BigInt(size), dev: 1n, ino,
  };
}

async function temp(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "feishu-g1-rework2-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("G1-R2-01 every component below the real cwd is lstat-checked before open", async t => {
  const root = await temp(t);
  const cwd = join(root, "cwd");
  await mkdir(cwd);
  const link = join(cwd, "link");
  const target = join(link, "same.txt");
  const calls: string[] = [];
  const io: FileIo = {
    realpath: async path => path,
    lstat: async path => {
      calls.push(path);
      if (path === link) return stats(0, 9n, "link");
      if (path === target) return stats(bytes.length, 2n);
      return stats(0, 1n, "directory");
    },
    open: async () => ({
      stat: async () => stats(bytes.length, 2n),
      read: async () => ({ bytesRead: 0 }),
      close: async () => {},
    }),
  };
  const result = await readOutboundFile(cwd, "link/same.txt", 64, 64, io);
  assert.equal(result.kind, "rejected");
  assert.ok(calls.includes(link));
});

async function outbound(t: TestContext, root: string) {
  const cwd = join(root, "cwd");
  await mkdir(cwd, { recursive: true });
  await writeFile(join(cwd, "note.txt"), bytes);
  const uploads: Uint8Array[] = [];
  const sends: { uuid: string }[] = [];
  const source: MediaChannelPort = {
    openResource: async () => ({ kind: "unknown" }),
    uploadMedia: async (): Promise<MediaUploadResult> => ({ kind: "uploaded", key: "key-" + (uploads.length + 1) }),
    sendMediaMessage: async (_chat, _kind, _key, uuid): Promise<SendResult> => {
      sends.push({ uuid });
      return { kind: "sent", messageId: "m-" + sends.length };
    },
  };
  const session = {
    kind: "ready" as const, appId, generation: 1, bindings: [binding],
    source: {
      ...source,
      uploadMedia: async (input: { bytes: Uint8Array }) => {
        uploads.push(input.bytes);
        return { kind: "uploaded" as const, key: "key-" + uploads.length };
      },
    },
    snapshot: async () => ({ archived: false, cwd }),
  };
  const capabilities = {
    load: async () => {},
    snapshot: () => ({ status: "loaded" as const, declaration: declaration(binding.agentId, binding.chatId, boundAt) }),
    approve: (b: typeof binding) => ({ binding: b, declarationBinding: { bindingId: "question" } }),
  };
  return { cwd, uploads, sends, session, capabilities };
}

test("G1-R2-02 two loaded stores for the same root share one in-flight request", async t => {
  const root = await temp(t);
  const f = await outbound(t, root);
  const firstStore = new MediaRequestStore({ root, now: () => boundAt });
  const secondStore = new MediaRequestStore({ root, now: () => boundAt });
  await firstStore.load();
  await secondStore.load();
  const entered = deferred(), gate = deferred<SendResult>();
  f.session.source.sendMediaMessage = async (_chat, _kind, _key, uuid) => {
    f.sends.push({ uuid });
    entered.resolve();
    return gate.promise;
  };
  const first = createMediaOutbound({ readSession: () => f.session, capabilities: f.capabilities as never, requests: firstStore, now: () => boundAt })
    .send({ agentId: binding.agentId, input: { requestId, relativePath: "note.txt" } });
  await entered.promise;
  const second = createMediaOutbound({ readSession: () => f.session, capabilities: f.capabilities as never, requests: secondStore, now: () => boundAt })
    .send({ agentId: binding.agentId, input: { requestId, relativePath: "note.txt" } });
  await delay(30);
  assert.equal(f.sends.length, 1);
  gate.resolve({ kind: "sent", messageId: "m" });
  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.deepEqual(firstResult, { status: "confirmed" });
  assert.deepEqual(secondResult, { status: "confirmed" });
  assert.equal(f.uploads.length, 1);
});

test("G1-R3-01 aliases of a missing data root share one POST and persist confirmation", async t => {
  const base = await temp(t);
  const parent = join(base, "parent");
  const alias = join(base, "alias");
  await mkdir(parent);
  await symlink(parent, alias, process.platform === "win32" ? "junction" : "dir");
  const f = await outbound(t, base);
  const root = join(parent, "new-data");
  const firstStore = new MediaRequestStore({ root, now: () => boundAt });
  const secondStore = new MediaRequestStore({ root: join(alias, "new-data"), now: () => boundAt });
  await Promise.all([firstStore.load(), secondStore.load()]);

  const entered = deferred(), respond = deferred(), firstSettled = deferred();
  f.session.source.sendMediaMessage = async (_chat, _kind, _key, uuid) => {
    f.sends.push({ uuid });
    if (f.sends.length === 1) {
      entered.resolve();
      await respond.promise;
      return { kind: "sent", messageId: "m" };
    }
    await firstSettled.promise;
    return { kind: "unknown" };
  };
  const send = (requests: MediaRequestStore) => createMediaOutbound({
    readSession: () => f.session, capabilities: f.capabilities as never, requests, now: () => boundAt,
  }).send({ agentId: binding.agentId, input: { requestId, relativePath: "note.txt" } });

  const first = send(firstStore).finally(() => firstSettled.resolve());
  await entered.promise;
  const second = send(secondStore);
  respond.resolve();
  const results = await Promise.all([first, second]);
  const stored = JSON.parse(await readFile(join(root, "media", "outbound.json"), "utf8"));
  assert.deepEqual({ posts: f.sends.length, uploads: f.uploads.length, results, stored: stored.records[0].state }, {
    posts: 1, uploads: 1, results: [{ status: "confirmed" }, { status: "confirmed" }], stored: { status: "confirmed" },
  });
});

test("G1-R3-02 an uncreatable data root is rejected during request store construction", async t => {
  const base = await temp(t);
  const file = join(base, "ordinary.txt");
  await writeFile(file, bytes);
  assert.throws(() => new MediaRequestStore({ root: join(file, "new-data") }));
});
