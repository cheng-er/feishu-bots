import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createRoleRuntime } from "../../server/runtime.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { wireEvent } from "../fakes/fake-lark.ts";
import { FakeMediaLarkHttp, MediaPaseo, PNG, appId } from "../g/media/media-support.ts";
import { waitUntil } from "../helpers/wait.ts";

const now = "2026-01-01T00:00:00.000Z";
const owner = "ou_owner";
const group = "oc_group";
const agentId = "agent-y";
const mention = { key: "@_user_1", name: "Bot", id: { open_id: "bot" }, mentioned_type: "bot" };

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "p026-b-media-"));
  const clock = new FakeClock(now);
  const lark = new FakeMediaLarkHttp();
  const feishu = await lark.installMedia(t);
  const storage = assembleStorage(root, appId);
  await storage.secrets.write({ appId, appSecret: "fixture" });
  await storage.state.update(draft => {
    draft.f6AppId = appId;
    draft.verifiedFeishuIdentity = { appId, openId: owner, verifiedAt: now };
    draft.roleSessions = [{ chatId: group, generation: "test-group", active: true }];
  });
  const host = new MediaPaseo(clock, root);
  host.receipts = true;
  const threadCards: { messageId: string; card: unknown }[] = [];
  lark.reply = (req, messageId) => {
    assert.equal(req.data?.reply_in_thread, true);
    threadCards.push({ messageId, card: JSON.parse(String(req.data?.content)) });
    return { body: { code: 0, data: { message_id: "out-" + threadCards.length } } };
  };
  const runtime = createRoleRuntime({
    appId, enabled: true, name: "Test", description: "", origin: "import",
    managedBy: { appId: "cli_0000000000000260", openId: owner },
    target: { agentId, cwd: root, ownerOpenId: owner, boundAt: now },
  }, storage, {
    home: root, clock, statusCards: true, mediaLocale: () => "zh-CN",
    claimApplication: async () => async () => {},
    feishuForApp: async () => feishu,
    connectRole: async () => ({ connected: () => true, close: async () => {}, agent: host, uploadFile: host.uploadFile }),
  });
  t.after(async () => { await runtime.stop(); await storage.close(); await rm(root, { recursive: true, force: true }); });
  await runtime.start();

  async function emit(id: string, type: "text" | "image" | "file" | "post", content: object, opts: {
    thread?: string | null; rootId?: string; sender?: string; mentioned?: boolean; chatId?: string;
  } = {}) {
    const thread = opts.thread === undefined ? "thread-1" : opts.thread;
    const event = wireEvent({
      sender: { sender_type: "user", sender_id: { open_id: opts.sender ?? owner } },
      message: {
        chat_id: opts.chatId ?? group, chat_type: "group", message_id: id, message_type: type,
        create_time: String(Date.parse(clock.now())), content: JSON.stringify(content),
        mentions: opts.mentioned ? [mention] : [], ...(thread ? { thread_id: thread, root_id: opts.rootId ?? "root-" + thread } : opts.rootId ? { root_id: opts.rootId } : {}),
      },
    });
    assert.deepEqual(await lark.emit({ ...event, header: { ...event.header, app_id: appId, event_id: "ev-" + id } }), { acked: true });
  }
  const question = (id: string, thread?: string | null, chatId?: string) =>
    emit(id, "text", { text: "@_user_1 请检查" }, { mentioned: true, thread, chatId });
  const until = (predicate: () => boolean, label: string) => waitUntil(() => {
    clock.advance(500);
    return predicate();
  }, label, { timeoutMs: 3000 });
  return { host, lark, threadCards, emit, question, until, state: () => storage.state.get() };
}


const attachmentNote = "带上了你刚发的 1 个文件";
async function sendFile(f: Awaited<ReturnType<typeof fixture>>) {
  f.lark.resource("om_file", "file_image", "file", { kind: "bytes", chunks: [PNG], contentType: "image/png" });
  await f.emit("om_file", "file", { file_key: "file_image", file_name: "photo.png" }, { thread: null });
  assert.deepEqual(f.lark.mediaRequests, []);
}

test("P026-B-12 standalone file note survives the final status patch", async t => {
  const f = await fixture(t);
  const gate = Promise.withResolvers<void>();
  f.host.uploadGate = gate.promise;
  try {
    await sendFile(f);
    await f.question("om_question", null);
    await f.until(() => f.threadCards.some(row => JSON.stringify(row.card).includes(attachmentNote)), "first card includes attachment note");
  } finally { gate.resolve(); }
  await f.until(() => f.state().jobs[0]?.card?.closed === true, "final status");
  const mid = f.state().jobs[0].card?.messageId;
  assert.deepEqual(f.host.mediaSends[0].attachments.map(ref => ref.id), ["uf_1"]);
  assert.match(JSON.stringify(f.lark.patched.findLast(row => row.messageId === mid)?.card), /带上了你刚发的 1 个文件/);
});

test("P026-B-13 file message is the root of the question's thread", async t => {
  const f = await fixture(t);
  await sendFile(f);
  await f.emit("om_question", "text", { text: "@_user_1 请检查" }, { mentioned: true, thread: "omt_file", rootId: "om_file" });
  await f.until(() => f.host.mediaSends.length === 1, "role dispatch");
  assert.deepEqual(f.lark.mediaRequests, [{ messageId: "om_file", fileKey: "file_image", type: "file" }]);
  assert.deepEqual(f.host.mediaSends[0].attachments.map(ref => ref.id), ["uf_1"]);
  await f.until(() => f.threadCards.some(row => JSON.stringify(row.card).includes(attachmentNote)), "thread status note");
});

test("P026-B-14 a different thread cannot consume the file", async t => {
  const f = await fixture(t);
  await sendFile(f);
  await f.question("om_other");
  await f.until(() => f.host.mediaSends.length === 1, "other thread dispatch");
  assert.deepEqual(f.host.mediaSends[0].attachments, []);
  assert.deepEqual(f.lark.mediaRequests, []);
  assert.ok(f.threadCards.every(row => !JSON.stringify(row.card).includes(attachmentNote)));
});
