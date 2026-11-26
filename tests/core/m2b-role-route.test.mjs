import assert from "node:assert/strict";
import test from "node:test";
import { roleText } from "../../server/core/route.ts";

test("M2b-返工1 role routing rejects media even with an authorized message and matching mention", () => {
  const message = {
    messageId: "message", chatId: "group", chatType: "group",
    senderOpenId: "owner", senderType: "user", createdAt: "1767225600000",
    mentions: [{ key: "@_bot", name: "role", openId: "bot", mentionedType: "bot" }],
    text: "@_bot prompt",
  };
  assert.equal(roleText(message, "owner", "bot"), "prompt");
  assert.equal(roleText({ ...message, media: { kind: "image", fileKey: "image", fileName: null } }, "owner", "bot"), null);
});
