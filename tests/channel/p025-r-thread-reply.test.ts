import assert from "node:assert/strict";
import test from "node:test";
import axios from "axios";
import { createFeishuDeps, FeishuChannel } from "../../server/channel/feishu/feishu-channel.ts";
import { normalizeEvent } from "../../server/channel/feishu/normalize.ts";
import { createThreadDestinationMap } from "../../server/channel/feishu/thread-reply.ts";
import { loadLark, type LarkModule } from "../../server/channel/feishu/runtime-loader.ts";

const credentials = { appId: "cli_0000000000000309", appSecret: "example-secret" };

type CapturedRequest = {
  method: string;
  url: string;
  params: Record<string, unknown>;
  data: Record<string, unknown>;
};

async function createRealSdkChannel(
  handler: (req: CapturedRequest) => Promise<{ status?: number; body?: unknown }>,
) {
  const lark = await loadLark();
  const requests: CapturedRequest[] = [];
  const http = axios.create({
    adapter: async config => {
      const url = String(config.url ?? "");
      const method = String(config.method ?? "GET").toUpperCase();
      const data = typeof config.data === "string" ? JSON.parse(config.data) : (config.data ?? {});
      if (url.endsWith("/auth/v3/tenant_access_token/internal")) {
        return {
          status: 200,
          statusText: "OK",
          headers: {},
          config,
          data: { code: 0, msg: "ok", tenant_access_token: "t-test-token", expire: 7200 },
        };
      }
      const captured: CapturedRequest = {
        method,
        url,
        params: (config.params ?? {}) as Record<string, unknown>,
        data,
      };
      requests.push(captured);
      const outcome = await handler(captured);
      const status = outcome.status ?? 200;
      const response = {
        status,
        statusText: status >= 400 ? "Error" : "OK",
        headers: {},
        config,
        data: outcome.body ?? { code: 0, data: { message_id: `om_out_${requests.length}` } },
      };
      if (status >= 400) {
        throw Object.assign(new Error(`Request failed with status code ${status}`), {
          isAxiosError: true,
          config,
          response,
        });
      }
      return response;
    },
  });
  http.interceptors.response.use(res => res.data);
  const sdk = { ...lark, defaultHttpInstance: http } as unknown as LarkModule;
  const channel = new FeishuChannel(credentials, createFeishuDeps(sdk));
  return { channel, requests };
}

test("P025-R-G09 FeishuChannel reply API matches official spec for cards & entities, with business-error fallback and normalize thread_id/root_id", async t => {
  const warnings: unknown[][] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => { warnings.push(args); });

  const responses: Array<{ status?: number; body?: unknown }> = [
    // 1. sendCard with replyTo -> reply API succeeds
    { status: 200, body: { code: 0, data: { message_id: "om_reply_1", thread_id: "omt_1" } } },
    // 2. sendCardEntity with replyTo -> reply API succeeds
    { status: 200, body: { code: 0, data: { message_id: "om_entity_1", thread_id: "omt_1" } } },
    // 3. reply returns business error (recalled message 230011) -> falls back to create
    { status: 200, body: { code: 230011, msg: "message has been withdrawn" } },
    { status: 200, body: { code: 0, data: { message_id: "om_fallback_1" } } },
    // 4. reply returns rate limit (99991400) -> does NOT fall back to create
    { status: 200, body: { code: 99991400, msg: "rate limited" } },
  ];

  const { channel, requests } = await createRealSdkChannel(async () => responses.shift() ?? { body: { code: 0, data: { message_id: "om_extra" } } });
  t.after(async () => { await channel.stop(); });

  const replyTo = { chatId: "oc_group_1", replyToMessageId: "om_question_1", replyInThread: true as const };
  const sampleCard = { schema: "2.0", body: { elements: [{ tag: "markdown", content: "hello" }] } };

  // 1) Regular card in thread
  const r1 = await (channel.sendCard as Function)("oc_group_1", sampleCard, "uuid-1", {
    silent: true,
    replyTo,
  });
  assert.deepEqual(r1, { kind: "sent", messageId: "om_reply_1" });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, "POST");
  assert.equal(requests[0].url, "https://open.feishu.cn/open-apis/im/v1/messages/om_question_1/reply");
  assert.deepEqual(requests[0].data, {
    msg_type: "interactive",
    content: JSON.stringify(sampleCard),
    reply_in_thread: true,
    uuid: "uuid-1",
  });

  // 2) Streaming card entity in thread
  const r2 = await (channel.sendCardEntity as Function)("oc_group_1", "card_entity_99", "uuid-2", replyTo);
  assert.deepEqual(r2, { kind: "sent", messageId: "om_entity_1" });
  assert.equal(requests.length, 2);
  assert.equal(requests[1].method, "POST");
  assert.equal(requests[1].url, "https://open.feishu.cn/open-apis/im/v1/messages/om_question_1/reply");
  assert.deepEqual(requests[1].data, {
    msg_type: "interactive",
    content: JSON.stringify({ type: "card", data: { card_id: "card_entity_99" } }),
    reply_in_thread: true,
    uuid: "uuid-2",
  });

  // 3) Business error fallback -> posts directly to group chat + 1 diagnostic
  const r3 = await (channel.sendCard as Function)("oc_group_1", sampleCard, "uuid-3", {
    silent: true,
    replyTo,
  });
  assert.deepEqual(r3, { kind: "sent", messageId: "om_fallback_1" });
  assert.equal(requests.length, 4);
  assert.equal(requests[2].url, "https://open.feishu.cn/open-apis/im/v1/messages/om_question_1/reply");
  assert.equal(requests[3].url, "https://open.feishu.cn/open-apis/im/v1/messages");
  assert.equal(requests[3].data.receive_id, "oc_group_1");
  const fbLogs = warnings.filter(w => (w[2] as Record<string, unknown>)?.operation === "reply.threadFallback");
  assert.equal(fbLogs.length, 1);

  // 4) Rate limit -> returns rate_limited without falling back to create
  const r4 = await (channel.sendCard as Function)("oc_group_1", sampleCard, "uuid-4", {
    silent: true,
    replyTo,
  });
  assert.equal(r4.kind, "rate_limited");
  assert.equal(requests.length, 5, "rate limit must not trigger fallback create request");
  assert.equal(requests[4].url, "https://open.feishu.cn/open-apis/im/v1/messages/om_question_1/reply");

  // 5) normalizeEvent preserves thread_id and root_id when present and omits when absent
  const withThread = normalizeEvent({
    header: { event_type: "im.message.receive_v1" },
    event: {
      sender: { sender_id: { open_id: "owner" }, sender_type: "user" },
      message: {
        message_id: "om_in_t",
        chat_id: "oc_group_1",
        chat_type: "group",
        create_time: "1767225600000",
        message_type: "text",
        content: JSON.stringify({ text: "@_bot follow up" }),
        mentions: [{ key: "@_bot", id: { open_id: "bot" }, mentioned_type: "bot" }],
        thread_id: "omt_thread_42",
        root_id: "om_root_1",
      },
    },
  }, "bot");
  assert.equal((withThread as Record<string, unknown>)?.threadId, "omt_thread_42");
  assert.equal((withThread as Record<string, unknown>)?.rootId, "om_root_1");
  const dests = createThreadDestinationMap();
  dests.remember(withThread!.messageId, withThread!);
  assert.deepEqual(dests.get("om_in_t"), {
    chatId: "oc_group_1",
    replyToMessageId: "om_in_t",
    replyInThread: true,
    threadId: "omt_thread_42",
    rootId: "om_root_1",
  });

  const withoutThread = normalizeEvent({
    header: { event_type: "im.message.receive_v1" },
    event: {
      sender: { sender_id: { open_id: "owner" }, sender_type: "user" },
      message: {
        message_id: "om_in_plain",
        chat_id: "oc_group_1",
        chat_type: "group",
        create_time: "1767225600000",
        message_type: "text",
        content: JSON.stringify({ text: "hi" }),
      },
    },
  }, "bot");
  assert.equal(Object.hasOwn(withoutThread as object, "threadId"), false);
  assert.equal(Object.hasOwn(withoutThread as object, "rootId"), false);
});
