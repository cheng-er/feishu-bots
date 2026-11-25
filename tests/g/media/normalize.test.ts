import assert from "node:assert/strict";
import test from "node:test";
import { normalizeEvent } from "../../../server/channel/feishu/normalize.ts";
import { wireEvent } from "../../fakes/fake-lark.ts";

function message(type: string, content: unknown, overrides: Record<string, unknown> = {}) {
  return wireEvent({
    sender: { sender_id: { open_id: "ou_owner" }, sender_type: "user" },
    message: {
      message_id: "om_media_1",
      chat_id: "oc_chat",
      chat_type: "group",
      create_time: "1700000000000",
      message_type: type,
      content: JSON.stringify(content),
      mentions: [],
      ...overrides,
    },
  });
}

test("G1-01a one image or file resource is normalized with its message key", () => {
  assert.deepEqual(normalizeEvent(message("image", { image_key: "img_v2_key" }), "bot"), {
    messageId: "om_media_1", chatId: "oc_chat", chatType: "group", senderOpenId: "ou_owner",
    senderType: "user", text: "", mentions: [], createdAt: "1700000000000",
    media: { kind: "image", fileKey: "img_v2_key", fileName: null },
  });
  const file = normalizeEvent(message("file", { file_key: "file_v1_key", file_name: "report.pdf" }), "bot");
  assert.deepEqual(file?.media, { kind: "file", fileKey: "file_v1_key", fileName: "report.pdf" });
  assert.equal(file?.text, "");
});

test("G1-02f text and post normalization keeps its previous shape", () => {
  const text = normalizeEvent(message("text", { text: "@_user_1 hello" }), "bot");
  assert.equal(text?.text, "@_user_1 hello");
  assert.equal(text?.media, undefined);
  const post = normalizeEvent(message("post", {
    title: "Title",
    content: [[{ tag: "text", text: "line one" }], [{ tag: "text", text: "line two" }]],
  }), "bot");
  assert.equal(post?.text, "Title\nline one\nline two");
  assert.equal(post?.media, undefined);
});

test("G1-02g missing resource keys and unsupported types stay ignored", () => {
  assert.equal(normalizeEvent(message("image", { text: "mislabeled" }), "bot"), null);
  assert.equal(normalizeEvent(message("image", {}), "bot"), null);
  assert.equal(normalizeEvent(message("file", { file_key: "" }), "bot"), null);
  assert.equal(normalizeEvent(message("audio", { file_key: "x" }), "bot"), null);
  const huge = normalizeEvent(message("image", { image_key: "k".repeat(513) }), "bot");
  assert.equal(huge, null);
});
