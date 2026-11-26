import assert from "node:assert/strict";
import { test } from "node:test";
import { FeishuChannel } from "../../server/channel/feishu/feishu-channel.ts";
import { FakeLark } from "../fakes/fake-lark.ts";

test("B4-04 direct card uses open_id and binds returned chat and message ids", async () => {
  const fake = new FakeLark(); let request: any;
  const channel = new FeishuChannel({ appId: "cli_0000000000000001", appSecret: "test" }, {
    ...fake.deps, createClient: (cred, signal, purpose) => {
      const client = fake.deps.createClient(cred, signal, purpose);
      client.im.v1.message.create = async (options: any) => { request = options; return { code: 0, data: { chat_id: "private", message_id: "msg" } }; };
      return client;
    },
  });
  assert.deepEqual(await (channel as any).sendPrivateCard("owner", { schema: "2.0" }, "uuid"), { messageId: "msg", chatId: "private" });
  assert.equal(request.params.receive_id_type, "open_id"); assert.equal(request.data.receive_id, "owner");
  await channel.stop();
});
