import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createRoleRuntime } from "../../server/runtime.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { wireEvent, wireMembership } from "../fakes/fake-lark.ts";
import { FakeMediaLarkHttp, MediaPaseo, PNG, TEXT, appId } from "../g/media/media-support.ts";
import { waitUntil } from "../helpers/wait.ts";

const now = "2026-01-01T00:00:00.000Z";
const owner = "ou_owner";
const group = "oc_group";
const agentId = "agent-y";
const mention = { key: "@_user_1", name: "Bot", id: { open_id: "bot" }, mentioned_type: "bot" };

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "p026-y-media-"));
  const clock = new FakeClock(now);
  const lark = new FakeMediaLarkHttp();
  const feishu = await lark.installMedia(t);
  let storage = assembleStorage(root, appId);
  let roleOwner = owner;
  let roleBoundAt = now;
  await storage.secrets.write({ appId, appSecret: "fixture" });
  await storage.state.update(draft => {
    draft.f6AppId = appId;
    draft.verifiedFeishuIdentity = { appId, openId: owner, verifiedAt: now };
    draft.roleSessions = [{ chatId: group, generation: "old", active: true }];
  });
  const host = new MediaPaseo(clock, root);
  host.receipts = true;
  const threadCards: { messageId: string; card: unknown }[] = [];
  lark.reply = (req, messageId) => {
    assert.equal(req.data?.reply_in_thread, true);
    threadCards.push({ messageId, card: JSON.parse(String(req.data?.content)) });
    return { body: { code: 0, data: { message_id: "out-" + threadCards.length } } };
  };
  const start = () => createRoleRuntime({
    appId, enabled: true, name: "Test", description: "", origin: "import",
    managedBy: { appId: "cli_0000000000000260", openId: roleOwner },
    target: { agentId, cwd: root, ownerOpenId: roleOwner, boundAt: roleBoundAt },
  }, storage, {
    home: root, clock, statusCards: true, mediaLocale: () => "zh-CN",
    claimApplication: async () => async () => {},
    feishuForApp: async () => feishu,
    connectRole: async () => ({ connected: () => true, close: async () => {}, agent: host, uploadFile: host.uploadFile }),
  });
  let runtime = start();
  t.after(async () => { await runtime.stop(); await storage.close(); await rm(root, { recursive: true, force: true }); });
  await runtime.start();

  async function emit(id: string, type: "text" | "image" | "file" | "post", content: object, opts: {
    thread?: string | null; sender?: string; mentioned?: boolean; chatId?: string;
  } = {}) {
    const thread = opts.thread === undefined ? "thread-1" : opts.thread;
    const event = wireEvent({
      sender: { sender_type: "user", sender_id: { open_id: opts.sender ?? roleOwner } },
      message: {
        chat_id: opts.chatId ?? group, chat_type: "group", message_id: id, message_type: type,
        create_time: String(Date.parse(clock.now())), content: JSON.stringify(content),
        mentions: opts.mentioned ? [mention] : [], ...(thread ? { thread_id: thread, root_id: "root-" + thread } : {}),
      },
    });
    assert.deepEqual(await lark.emit({ ...event, header: { ...event.header, app_id: appId, event_id: "ev-" + id } }), { acked: true });
  }
  const question = (id: string, thread?: string | null, chatId?: string) =>
    emit(id, "text", { text: "@_user_1 请检查" }, { mentioned: true, thread, chatId });
  const image = (id: string, opts?: Parameters<typeof emit>[3]) => {
    lark.resource(id, "img-" + id, "image", { kind: "bytes", chunks: [PNG] });
    return emit(id, "image", { image_key: "img-" + id }, opts);
  };
  const until = (predicate: () => boolean, label: string) => waitUntil(() => {
    clock.advance(500);
    return predicate();
  }, label, { timeoutMs: 3000 });
  return {
    clock, host, lark, threadCards, emit, question, image, until,
    state: () => storage.state.get(),
    async restart(newOwner?: string) {
      await runtime.stop();
      await storage.close();
      storage = assembleStorage(root, appId);
      if (newOwner) {
        roleOwner = newOwner;
        roleBoundAt = clock.now();
        await storage.state.update(draft => {
          draft.verifiedFeishuIdentity = { appId, openId: roleOwner, verifiedAt: roleBoundAt };
        });
      }
      runtime = start();
      await runtime.start();
    },
    async replaceMembership() {
      for (const kind of ["im.chat.member.bot.deleted_v1", "im.chat.member.bot.added_v1"] as const) {
        const event = wireMembership(kind, "ev-" + kind, group);
        assert.deepEqual(await lark.emit({ ...event, header: { ...event.header, app_id: appId } }), { acked: true });
      }
    },
  };
}

test("P026-Y-07 富文本交给 agent 一次，含文字和两张原消息的图片", async t => {
  const f = await fixture(t);
  for (const key of ["img-one", "img-two"]) f.lark.resource("om_post", key, "image", { kind: "bytes", chunks: [PNG] });
  await f.emit("om_post", "post", {
    zh_cn: { content: [[{ tag: "at", user_id: "bot" }, { tag: "text", text: " 检查截图" },
      { tag: "img", image_key: "img-one" }, { tag: "img", image_key: "img-two" }]] },
  }, { mentioned: true });
  await f.until(() => f.host.mediaSends.length === 1, "one dispatch");
  assert.match(f.host.mediaSends[0].text, /\n检查截图$/);
  assert.deepEqual(f.host.mediaSends[0].attachments.map(file => file.id), ["uf_1", "uf_2"]);
  assert.deepEqual(f.lark.mediaRequests, [
    { messageId: "om_post", fileKey: "img-one", type: "image" },
    { messageId: "om_post", fileKey: "img-two", type: "image" },
  ]);
  assert.equal(f.state().jobs.length, 1);
  assert.equal(f.state().jobs[0].media, undefined);
});

test("P026-Y-07 富文本图片仍校验类型，拒绝无效内容且不上传", async t => {
  const f = await fixture(t);
  f.lark.resource("om_bad_post", "img-bad", "image", { kind: "bytes", chunks: [TEXT] });
  await f.emit("om_bad_post", "post", {
    content: [[{ tag: "at", user_id: "@_user_1" }, { tag: "text", text: " 检查截图" }, { tag: "img", image_key: "img-bad" }]],
  }, { mentioned: true });
  await f.until(() => f.threadCards.some(row => JSON.stringify(row.card).includes("暂不支持这种附件。")), "invalid attachment notice");
  assert.deepEqual(f.host.uploads, []);
  assert.deepEqual(f.host.mediaSends, []);
});

test("P026-Y-08 单发图片不出站，3 分钟内同话题提问时带上并显示灰字", async t => {
  const f = await fixture(t);
  await f.image("om_image");
  await f.image("om_image");
  await f.emit("om_no_mention", "text", { text: "这张图怎么样" });
  assert.deepEqual([f.state().jobs.length, f.lark.sent.length, f.threadCards.length, f.lark.mediaRequests.length], [0, 0, 0, 0]);
  f.clock.advance(3 * 60_000);
  await f.question("om_question");
  await f.until(() => f.host.mediaSends.length === 1, "attachment delivered");
  assert.deepEqual(f.host.mediaSends[0].attachments.map(file => file.id), ["uf_1"]);
  assert.deepEqual(f.lark.mediaRequests, [{ messageId: "om_image", fileKey: "img-om_image", type: "image" }]);
  await f.until(() => f.threadCards.some(row => JSON.stringify(row.card).includes("带上了你刚发的 1 个文件")), "status note");
  assert.ok(f.threadCards.some(row => row.messageId === "om_question" &&
    JSON.stringify(row.card).includes('"content":"带上了你刚发的 1 个文件","text_size":"notation","text_color":"grey"')));
  await f.image("om_image");
  await f.question("om_next");
  await f.until(() => f.host.mediaSends.length === 2, "next question delivered without reusing the same image");
  assert.deepEqual(f.host.mediaSends[1].attachments, []);
  assert.equal(f.lark.mediaRequests.length, 1);
});

test("P026-Y-08 待用文件与富文本图片一起交给 agent，普通群消息共享无话题队列", async t => {
  const f = await fixture(t);
  f.lark.resource("om_file", "file_1", "file", { kind: "bytes", chunks: [TEXT] });
  await f.emit("om_file", "file", { file_key: "file_1", file_name: "notes.txt" }, { thread: null });
  f.lark.resource("om_post", "img-inline", "image", { kind: "bytes", chunks: [PNG] });
  await f.emit("om_post", "post", {
    content: [[{ tag: "at", user_id: "@_user_1" }, { tag: "text", text: " 比较一下" }, { tag: "img", image_key: "img-inline" }]],
  }, { thread: null, mentioned: true });
  await f.until(() => f.host.mediaSends.length === 1, "two attachments delivered");
  assert.deepEqual(f.host.mediaSends[0].attachments.map(file => file.id), ["uf_1", "uf_2"]);
  assert.deepEqual(f.lark.mediaRequests.map(row => row.messageId), ["om_file", "om_post"]);
  assert.equal(f.host.uploads[0].fileName, "notes.txt");
});

for (const [id, label, change] of [
  ["09", "超过十分钟", async (f: Awaited<ReturnType<typeof fixture>>) => { f.clock.advance(11 * 60_000); }],
  ["10", "换话题", async () => {}],
  ["11", "非主人", async () => {}],
  ["12", "重启", async (f: Awaited<ReturnType<typeof fixture>>) => { await f.restart(); }],
  ["12", "换主人", async (f: Awaited<ReturnType<typeof fixture>>) => { await f.restart("ou_new_owner"); }],
  ["12", "群会话换代", async (f: Awaited<ReturnType<typeof fixture>>) => { await f.replaceMembership(); }],
] as const) {
  test("P026-Y-" + id + " 待用附件隔离及后续提问正常派发 " + label, async t => {
    const f = await fixture(t);
    await f.image("om_image", { sender: id === "11" ? "ou_other" : owner });
    assert.equal(f.state().jobs.length, 0);
    assert.deepEqual([f.lark.mediaRequests.length, f.lark.sent.length, f.threadCards.length], [0, 0, 0]);
    await change(f);
    await f.question("om_question", id === "10" ? "thread-2" : "thread-1");
    await f.until(() => f.host.mediaSends.length === 1, "question delivered");
    assert.deepEqual(f.host.mediaSends[0].attachments, []);
    assert.deepEqual(f.lark.mediaRequests, []);
    assert.ok(f.threadCards.every(row => !JSON.stringify(row.card).includes("带上了")));
  });
}

test("P026-Y-12 上传期间群会话换代，晚到结果不进入 agent", async t => {
  const f = await fixture(t);
  const gate = Promise.withResolvers<void>();
  f.host.uploadGate = gate.promise;
  try {
    await f.image("om_image");
    await f.question("om_old_question");
    await f.until(() => f.host.uploads.length === 1, "old upload is waiting");
    assert.deepEqual(f.host.mediaSends, []);
    await f.replaceMembership();
    await f.question("om_new_question");
  } finally {
    gate.resolve();
  }
  await f.until(() => f.host.mediaSends.length === 1, "new question delivered");
  assert.deepEqual(f.host.mediaSends[0].attachments, []);
  assert.match(f.host.mediaSends[0].text, /请检查$/);
  assert.equal(f.state().jobs.find(row => row.id === "om_old_question")?.dispatch, "failed");
});
