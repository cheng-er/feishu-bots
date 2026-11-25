import assert from "node:assert/strict";
import test from "node:test";
import { newInboundMedia } from "../../../server/media/inbound.ts";

// G1 × G7: a stored binding may carry G7's groupStatusAuthorization; the media job's
// binding snapshot is strict and must keep only the four binding identity fields.
test("G1-M7-01 an inbound media job copies only the binding identity fields", () => {
  const stored = {
    chatId: "chat-question",
    ownerOpenId: "owner",
    agentId: "agent-question",
    boundAt: "2026-01-01T00:00:00.000Z",
    groupStatusAuthorization: { appId: "cli_00000000000000a1", generation: 3 },
  };
  const media = newInboundMedia(
    { kind: "image", fileKey: "img_key_1", fileName: null } as Parameters<typeof newInboundMedia>[0],
    "cli_00000000000000a1",
    stored,
  );
  assert.deepEqual(media.binding, {
    chatId: "chat-question", ownerOpenId: "owner", agentId: "agent-question", boundAt: "2026-01-01T00:00:00.000Z",
  });
  assert.equal(Object.hasOwn(media.binding, "groupStatusAuthorization"), false);
});
