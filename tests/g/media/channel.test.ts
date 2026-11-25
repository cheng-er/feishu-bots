import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { FeishuChannel } from "../../../server/channel/feishu/feishu-channel.ts";
import { readBoundedStream } from "../../../server/media/read.ts";
import { FakeClock } from "../../fakes/fake-clock.ts";
import { FakeMediaLarkHttp, PNG, TEXT, appId, mediaHttpError } from "./media-support.ts";

const credentials = { appId, appSecret: "fixture" };

test("G1-01d the channel downloads one resource by message id and key through the real SDK path", async t => {
  const lark = new FakeMediaLarkHttp();
  const deps = await lark.installMedia(t);
  lark.resource("om_img", "img_key", "image", { kind: "bytes", chunks: [PNG], contentType: "image/png" });
  const channel = new FeishuChannel(credentials, deps);
  const opened = await channel.openResource({ messageId: "om_img", fileKey: "img_key", kind: "image" });
  assert.equal(opened.kind, "opened");
  if (opened.kind !== "opened") return;
  assert.equal(opened.contentType, "image/png");
  const read = await readBoundedStream(opened.stream, 1024, 1000, new FakeClock());
  assert.deepEqual(read, { kind: "ok", bytes: PNG });
  assert.deepEqual(lark.mediaRequests, [{ messageId: "om_img", fileKey: "img_key", type: "image" }]);
  await channel.stop();
});

test("G1-02h the channel reports resource errors as rejected or unknown", async t => {
  const lark = new FakeMediaLarkHttp();
  const deps = await lark.installMedia(t);
  lark.resource("om_bad", "key", "file", { kind: "status", status: 400, body: { code: 234003, msg: "not found" } });
  const channel = new FeishuChannel(credentials, deps);
  assert.deepEqual(await channel.openResource({ messageId: "om_bad", fileKey: "key", kind: "file" }),
    { kind: "rejected", code: "FEISHU_234003" });
  assert.deepEqual(await channel.openResource({ messageId: "om_missing", fileKey: "key", kind: "file" }),
    { kind: "rejected", code: "FEISHU_234003" });
  await channel.stop();
});

test("G1-09a the 0.16.2 SDK shape carries upload, send and resource methods", async t => {
  const lock = JSON.parse(await readFile(new URL("../../../npm-shrinkwrap.json", import.meta.url), "utf8"));
  assert.equal(lock.packages["node_modules/@getpaseo/client"].version, "0.16.2");
  assert.equal(lock.packages["node_modules/@getpaseo/plugin"].version, "0.16.2");
  const lark = new FakeMediaLarkHttp();
  const deps = await lark.installMedia(t);
  const channel = new FeishuChannel(credentials, deps);

  const image = await channel.uploadMedia({ kind: "image", fileName: "photo.png", bytes: PNG });
  assert.deepEqual(image, { kind: "uploaded", key: "img_1" });
  assert.equal(lark.uploaded[0].imageType, "message");
  assert.deepEqual(Buffer.from(lark.uploaded[0].bytes), Buffer.from(PNG));

  const file = await channel.uploadMedia({ kind: "file", fileName: "report.txt", bytes: TEXT });
  assert.deepEqual(file, { kind: "uploaded", key: "file_1" });
  assert.deepEqual(lark.files[0].fileType, "stream");
  assert.equal(lark.files[0].fileName, "report.txt");
  assert.deepEqual(Buffer.from(lark.files[0].bytes), Buffer.from(TEXT));

  const sent = await channel.sendMediaMessage("oc_chat", "image", "img_1", "media:one");
  assert.deepEqual(sent, { kind: "sent", messageId: "om_media_1" });
  assert.deepEqual(lark.mediaMessages[0], {
    chatId: "oc_chat", msgType: "image", content: { image_key: "img_1" }, uuid: "media:one",
  });
  const sentFile = await channel.sendMediaMessage("oc_chat", "file", "file_1", "media:two");
  assert.equal(sentFile.kind, "sent");
  assert.deepEqual(lark.mediaMessages[1].content, { file_key: "file_1" });
  await channel.stop();
});

test("G1-05a channel upload and send classify definite, limited and unknown replies", async t => {
  const lark = new FakeMediaLarkHttp();
  const deps = await lark.installMedia(t);
  const channel = new FeishuChannel(credentials, deps);
  lark.fileResults.push(mediaHttpError({ code: 230020, msg: "rate" }, 429, {}, { "retry-after": "2" }));
  assert.deepEqual(await channel.uploadMedia({ kind: "file", fileName: "a.txt", bytes: TEXT }),
    { kind: "rate_limited", retryAfterMs: 2000 });
  lark.fileResults.push(mediaHttpError({ code: 99991672, msg: "scope" }, 400));
  assert.deepEqual(await channel.uploadMedia({ kind: "file", fileName: "a.txt", bytes: TEXT }),
    { kind: "rejected", code: "FEISHU_99991672" });
  lark.mediaResults.push({ body: { code: 230020, msg: "rate" } });
  assert.deepEqual(await channel.sendMediaMessage("oc_chat", "file", "k", "u"),
    { kind: "rate_limited", retryAfterMs: null });
  lark.mediaResults.push({ body: { code: 99991672, msg: "scope" } });
  assert.deepEqual(await channel.sendMediaMessage("oc_chat", "file", "k", "u"),
    { kind: "rejected", code: "FEISHU_99991672" });
  await channel.stop();
});
