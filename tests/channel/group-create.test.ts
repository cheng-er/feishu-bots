import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { Socket } from "node:net";
import test from "node:test";
import type { TestContext } from "node:test";
import { createFeishuDeps, FeishuChannel } from "../../server/channel/feishu/feishu-channel.ts";
import { loadLark } from "../../server/channel/feishu/runtime-loader.ts";
import { UserFacingError } from "../../server/core/errors.ts";
import type { CardAction, GroupCreatePort, MembershipEvent, NormalizedMessage } from "../../server/core/types.ts";
import { FakeLark, wireCardAction, wireEvent } from "../fakes/fake-lark.ts";
import { FakeLarkHttp } from "../fakes/fake-lark-http.ts";

const credentials = { appId: "cli_0000000000000001", appSecret: "s3cr3t" };

async function httpChannel(t: TestContext, opts?: { now?: () => number; timeoutMs?: number }) {
  const lark = new FakeLarkHttp();
  const baseDeps = await lark.install(t, opts?.timeoutMs);
  const deps = { ...baseDeps, now: opts?.now ?? (() => 1000) };
  const channel = new FeishuChannel(credentials, deps);
  return { lark, channel, deps };
}

test("F6b-01 createChat fetches tenant token and sends exact POST payload and query params", async t => {
  const { lark, channel } = await httpChannel(t);
  const port: GroupCreatePort = channel;

  const res = await port.createChat({
    name: "My Agent Group",
    openId: "ou_target_01",
    uuid: "11111111-1111-4111-8111-111111111111",
  });

  assert.deepEqual(res, { kind: "created", chatId: "oc_created_1", external: false });

  const tokenReqs = lark.requests.filter(r => r.path.endsWith("/tenant_access_token/internal"));
  assert.equal(tokenReqs.length, 1);
  assert.deepEqual(tokenReqs[0]?.body, {
    app_id: credentials.appId,
    app_secret: credentials.appSecret,
  });

  const chatReqs = lark.requests.filter(r => r.method === "POST" && r.path.split("?")[0] === "/open-apis/im/v1/chats");
  assert.equal(chatReqs.length, 1);
  assert.equal(chatReqs[0]?.timeout, 15_000);
  assert.deepEqual(chatReqs[0]?.params, {
    user_id_type: "open_id",
    uuid: "11111111-1111-4111-8111-111111111111",
  });
  assert.deepEqual(chatReqs[0]?.body, {
    name: "My Agent Group",
    user_id_list: ["ou_target_01"],
    chat_mode: "group",
    chat_type: "private",
    group_message_type: "chat",
  });
  assert.equal(Object.hasOwn(chatReqs[0]?.body as object, "owner_id"), false);
  assert.equal(Object.hasOwn(chatReqs[0]?.body as object, "external"), false);
});

test("F6b-02 createChat preserves chatId and external flag across normal responses", async t => {
  const { lark, channel } = await httpChannel(t);
  lark.createChatResults.push(
    { body: { code: 0, data: { chat_id: "oc_int", external: false } } },
    { body: { code: 0, data: { chat_id: "oc_ext", external: true } } },
    { body: { code: 0, data: { chat_id: "oc_omit" } } },
    { body: { code: 0, data: { chat_id: "oc_weird", external: "true" } } },
  );

  const input = { name: "Group", openId: "ou_1", uuid: "22222222-2222-4222-8222-222222222222" };
  assert.deepEqual(await channel.createChat(input), { kind: "created", chatId: "oc_int", external: false });
  assert.deepEqual(await channel.createChat(input), { kind: "created", chatId: "oc_ext", external: true });
  assert.deepEqual(await channel.createChat(input), { kind: "created", chatId: "oc_omit", external: null });
  assert.deepEqual(await channel.createChat(input), { kind: "created", chatId: "oc_weird", external: null });
});

test("F6b-03 direct HTTP 200 bodies and SDK-thrown axios 4xx error bodies unwrap identically", async t => {
  const { lark, channel } = await httpChannel(t);
  lark.createChatResults.push(
    { status: 200, body: { code: 99991672, msg: "no scope" } },
    { status: 400, body: { code: 99991672, msg: "no scope" } },
    { status: 200, body: { code: 232023, msg: "bad name" } },
    { status: 400, body: { code: 232023, msg: "bad name" } },
    { status: 200, body: { code: 232001, msg: "bad param" } },
    { status: 400, body: { code: 232001, msg: "bad param" } },
  );
  lark.memberResults.push(
    { status: 200, body: { code: 99991672, msg: "no scope" } },
    { status: 403, body: { code: 99991672, msg: "no scope" } },
    { status: 200, body: { code: 232001, msg: "bad param" } },
    { status: 400, body: { code: 232001, msg: "bad param" } },
  );

  const input = { name: "Group", openId: "ou_1", uuid: "33333333-3333-4333-8333-333333333333" };
  assert.deepEqual(await channel.createChat(input), { kind: "rejected", code: "F6_FEISHU_SCOPE" });
  assert.deepEqual(await channel.createChat(input), { kind: "rejected", code: "F6_FEISHU_SCOPE" });
  assert.deepEqual(await channel.createChat(input), { kind: "rejected", code: "F6_NAME_REJECTED" });
  assert.deepEqual(await channel.createChat(input), { kind: "rejected", code: "F6_NAME_REJECTED" });
  assert.deepEqual(await channel.createChat(input), { kind: "rejected", code: "FEISHU_REJECTED" });
  assert.deepEqual(await channel.createChat(input), { kind: "rejected", code: "FEISHU_REJECTED" });

  assert.deepEqual(await channel.chatHasMember("oc_1", "ou_1"), { kind: "rejected", code: "F6_FEISHU_SCOPE" });
  assert.deepEqual(await channel.chatHasMember("oc_1", "ou_1"), { kind: "rejected", code: "F6_FEISHU_SCOPE" });
  assert.deepEqual(await channel.chatHasMember("oc_1", "ou_1"), { kind: "rejected", code: "FEISHU_REJECTED" });
  assert.deepEqual(await channel.chatHasMember("oc_1", "ou_1"), { kind: "rejected", code: "FEISHU_REJECTED" });

  const light = new FakeLark();
  const lightChannel = new FeishuChannel(credentials, light.deps);
  const badError = Object.defineProperty(new Error("boom"), "response", {
    get() { throw new Error("getter exploded"); },
  });
  light.createChatResults.push(badError);
  light.memberResults.push(badError);
  assert.deepEqual(await lightChannel.createChat(input), { kind: "unknown", code: "F6_CREATE_UNCERTAIN" });
  assert.deepEqual(await lightChannel.chatHasMember("oc_1", "ou_1"), { kind: "unknown", code: "F6_MEMBER_UNCONFIRMED" });
});

test("F6b-04 classifies documented rejected error codes conservatively", async t => {
  const input = { name: "Group", openId: "ou_1", uuid: "44444444-4444-4444-8444-444444444444" };
  const { lark, channel, deps } = await httpChannel(t);

  lark.createChatResults.push(
    { status: 400, body: { code: 99991672 } },
    { status: 400, body: { code: 99991663 } },
    { status: 401, body: { code: 99991661 } },
    { status: 401, body: {} },
    { status: 400, body: { code: 232004 } },
    { status: 400, body: { code: 232021 } },
    { status: 400, body: { code: 232025 } },
    { status: 400, body: { code: 232034 } },
    { status: 400, body: { code: 232001 } },
    { status: 400, body: { code: 232023 } },
  );
  assert.deepEqual(await channel.createChat(input), { kind: "rejected", code: "F6_FEISHU_SCOPE" });
  assert.deepEqual(await channel.createChat(input), { kind: "rejected", code: "FEISHU_AUTH" });
  assert.deepEqual(await channel.createChat(input), { kind: "rejected", code: "FEISHU_AUTH" });
  assert.deepEqual(await channel.createChat(input), { kind: "rejected", code: "FEISHU_AUTH" });
  assert.deepEqual(await channel.createChat(input), { kind: "rejected", code: "FEISHU_REJECTED" });
  assert.deepEqual(await channel.createChat(input), { kind: "rejected", code: "FEISHU_REJECTED" });
  assert.deepEqual(await channel.createChat(input), { kind: "rejected", code: "FEISHU_REJECTED" });
  assert.deepEqual(await channel.createChat(input), { kind: "rejected", code: "FEISHU_REJECTED" });
  assert.deepEqual(await channel.createChat(input), { kind: "rejected", code: "FEISHU_REJECTED" });
  assert.deepEqual(await channel.createChat(input), { kind: "rejected", code: "F6_NAME_REJECTED" });

  lark.memberResults.push(
    { status: 400, body: { code: 99991672 } },
    { status: 400, body: { code: 99991663 } },
    { status: 400, body: { code: 232001 } },
  );
  assert.deepEqual(await channel.chatHasMember("oc_1", "ou_1"), { kind: "rejected", code: "F6_FEISHU_SCOPE" });
  assert.deepEqual(await channel.chatHasMember("oc_1", "ou_1"), { kind: "rejected", code: "FEISHU_AUTH" });
  assert.deepEqual(await channel.chatHasMember("oc_1", "ou_1"), { kind: "rejected", code: "FEISHU_REJECTED" });

  const createdBefore = lark.createdChats.length;
  const lookupsBefore = lark.memberLookups.length;
  for (const tokenResp of [
    { status: 200, body: { code: 10014, msg: "invalid app" } },
    { status: 400, body: { code: 10015, msg: "bad secret" } },
  ]) {
    lark.token = () => tokenResp;
    const ch = new FeishuChannel(credentials, deps);
    assert.deepEqual(await ch.createChat(input), { kind: "rejected", code: "FEISHU_AUTH" });
    assert.equal(lark.createdChats.length, createdBefore);
    assert.deepEqual(await ch.chatHasMember("oc_1", "ou_1"), { kind: "rejected", code: "FEISHU_AUTH" });
    assert.equal(lark.memberLookups.length, lookupsBefore);
  }
});

test("F6b-05 classifies recipient unavailable, 232068, 5xx, and unclassified codes as unknown", async t => {
  const { lark, channel } = await httpChannel(t);
  const input = { name: "Group", openId: "ou_1", uuid: "55555555-5555-4555-8555-555555555555" };

  lark.createChatResults.push(
    { status: 400, body: { code: 232022 } },
    { status: 400, body: { code: 232030 } },
    { status: 400, body: { code: 232043 } },
    { status: 200, body: { code: 232043 } },
    { status: 400, body: { code: 232068 } },
    { status: 200, body: { code: 232068 } },
    { status: 500, body: "Internal Server Error" },
    { status: 502, body: { code: 232001 } },
    { status: 503, body: { code: 99991672 } },
    { status: 400, body: { code: 232020 } },
    { status: 400, body: { code: 230020 } },
    { status: 200, body: { code: 999999 } },
  );

  assert.deepEqual(await channel.createChat(input), { kind: "unknown", code: "F6_RECIPIENT_UNAVAILABLE" });
  assert.deepEqual(await channel.createChat(input), { kind: "unknown", code: "F6_RECIPIENT_UNAVAILABLE" });
  assert.deepEqual(await channel.createChat(input), { kind: "unknown", code: "F6_RECIPIENT_UNAVAILABLE" });
  assert.deepEqual(await channel.createChat(input), { kind: "unknown", code: "F6_RECIPIENT_UNAVAILABLE" });
  assert.deepEqual(await channel.createChat(input), { kind: "unknown", code: "F6_CREATE_UNCERTAIN" });
  assert.deepEqual(await channel.createChat(input), { kind: "unknown", code: "F6_CREATE_UNCERTAIN" });
  assert.deepEqual(await channel.createChat(input), { kind: "unknown", code: "F6_CREATE_UNCERTAIN" });
  assert.deepEqual(await channel.createChat(input), { kind: "unknown", code: "F6_CREATE_UNCERTAIN" });
  assert.deepEqual(await channel.createChat(input), { kind: "unknown", code: "F6_CREATE_UNCERTAIN" });
  assert.deepEqual(await channel.createChat(input), { kind: "unknown", code: "F6_CREATE_UNCERTAIN" });
  assert.deepEqual(await channel.createChat(input), { kind: "unknown", code: "F6_CREATE_UNCERTAIN" });
  assert.deepEqual(await channel.createChat(input), { kind: "unknown", code: "F6_CREATE_UNCERTAIN" });

  lark.memberResults.push(
    { status: 500, body: "bad gateway" },
    { status: 502, body: { code: 232001 } },
    { status: 503, body: { code: 99991672 } },
    { status: 400, body: { code: 230020 } },
    { status: 400, body: { code: 999999 } },
  );
  for (let i = 0; i < 5; i++) {
    assert.deepEqual(await channel.chatHasMember("oc_1", "ou_1"), { kind: "unknown", code: "F6_MEMBER_UNCONFIRMED" });
  }
});

test("F6b-06 parses rate limits and retry headers for HTTP 429, 99991400, and 232019", async t => {
  const input = { name: "Group", openId: "ou_1", uuid: "66666666-6666-4666-8666-666666666666" };
  const { lark, channel, deps } = await httpChannel(t, { now: () => 1000 });
  lark.createChatResults.push(
    { status: 429, headers: { "Retry-After": "4" }, body: {} },
    { status: 429, headers: { "retry-after": "Thu, 01 Jan 1970 00:00:10 GMT" }, body: {} },
    { status: 400, headers: { "x-ogw-ratelimit-reset": "7" }, body: { code: 99991400 } },
    { status: 400, headers: { "X-Ogw-Ratelimit-Reset": "2.5" }, body: { code: 232019 } },
    { status: 200, body: { code: 232019 } },
  );
  assert.deepEqual(await channel.createChat(input), { kind: "rate_limited", retryAfterMs: 4000 });
  assert.deepEqual(await channel.createChat(input), { kind: "rate_limited", retryAfterMs: 9000 });
  assert.deepEqual(await channel.createChat(input), { kind: "rate_limited", retryAfterMs: 7000 });
  assert.deepEqual(await channel.createChat(input), { kind: "rate_limited", retryAfterMs: 2500 });
  assert.deepEqual(await channel.createChat(input), { kind: "rate_limited", retryAfterMs: null });

  lark.memberResults.push({ status: 429, headers: { "Retry-After": "3" }, body: {} });
  assert.deepEqual(await channel.chatHasMember("oc_1", "ou_1"), { kind: "rate_limited", retryAfterMs: 3000 });

  const createdBefore = lark.createdChats.length;
  lark.token = () => ({ status: 200, body: { code: 99991400, msg: "rate limited" } });
  const fresh = new FeishuChannel(credentials, deps);
  assert.deepEqual(await fresh.createChat(input), { kind: "rate_limited", retryAfterMs: null });
  assert.equal(lark.createdChats.length, createdBefore);
});

test("F6b-07 timeouts, disconnects, aborts, stop, and missing or invalid chat_id are unknown", async t => {
  const input = { name: "Group", openId: "ou_1", uuid: "77777777-7777-4777-8777-777777777777" };
  const { lark, channel } = await httpChannel(t);
  lark.createChatResults.push(
    Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }),
    Object.assign(new Error("timeout"), { code: "ECONNABORTED" }),
    Object.assign(new Error("socket reset"), { code: "ECONNRESET" }),
    { body: { code: 0 } },
    { body: { code: 0, data: {} } },
    { body: { code: 0, data: { chat_id: "" } } },
    { body: { code: 0, data: { chat_id: "   " } } },
    { body: { code: 0, data: { chat_id: 123 } } },
    { body: { code: 0, data: { chat_id: "oc_" + "a".repeat(126) } } },
  );
  for (let i = 0; i < 9; i++) {
    assert.deepEqual(await channel.createChat(input), { kind: "unknown", code: "F6_CREATE_UNCERTAIN" });
  }

  lark.memberResults.push(
    Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }),
    Object.assign(new Error("socket reset"), { code: "ECONNRESET" }),
  );
  assert.deepEqual(await channel.chatHasMember("oc_1", "ou_1"), { kind: "unknown", code: "F6_MEMBER_UNCONFIRMED" });
  assert.deepEqual(await channel.chatHasMember("oc_1", "ou_1"), { kind: "unknown", code: "F6_MEMBER_UNCONFIRMED" });

  const reqsBeforePre = lark.requests.length;
  const pre = new AbortController();
  pre.abort();
  assert.deepEqual(await channel.createChat(input, pre.signal), { kind: "unknown", code: "F6_CREATE_UNCERTAIN" });
  assert.equal(lark.requests.length, reqsBeforePre);

  const mid = new AbortController();
  let entered = Promise.withResolvers<void>();
  lark.createChat = req => {
    entered.resolve();
    return new Promise((_, reject) => {
      const abort = () => reject(Object.assign(new Error("aborted"), { code: "ERR_CANCELED" }));
      if (req.signal.aborted) abort();
      else req.signal.addEventListener("abort", abort, { once: true });
    });
  };
  const pendingAbort = channel.createChat(input, mid.signal);
  await entered.promise;
  mid.abort();
  assert.deepEqual(await pendingAbort, { kind: "unknown", code: "F6_CREATE_UNCERTAIN" });

  entered = Promise.withResolvers<void>();
  const pendingStop = channel.createChat(input);
  await entered.promise;
  await channel.stop();
  assert.deepEqual(await pendingStop, { kind: "unknown", code: "F6_CREATE_UNCERTAIN" });
});

test("F6b-08 chatHasMember paginates by open_id and hits on page 2 without fetching page 3", async t => {
  const { lark, channel } = await httpChannel(t);
  lark.memberResults.push(
    {
      body: {
        code: 0,
        data: {
          has_more: true,
          page_token: "tok_2",
          items: [
            { member_id_type: "open_id", member_id: "ou_target_2", name: "Other" },
            { member_id_type: "open_id", member_id: "OU_TARGET", name: "Case Diff" },
          ],
        },
      },
    },
    {
      body: {
        code: 0,
        data: {
          has_more: true,
          page_token: "tok_3",
          items: [
            { member_id_type: "open_id", member_id: "ou_target", name: "Target" },
          ],
        },
      },
    },
    {
      body: {
        code: 0,
        data: { has_more: false, items: [] },
      },
    },
  );

  assert.deepEqual(await channel.chatHasMember("oc_group_1", "ou_target"), { kind: "present" });
  assert.deepEqual(lark.memberLookups, [
    { chatId: "oc_group_1", params: { member_id_type: "open_id", page_size: 100 } },
    { chatId: "oc_group_1", params: { member_id_type: "open_id", page_size: 100, page_token: "tok_2" } },
  ]);
});

test("F6b-09 chatHasMember returns absent only after final page and propagates page 2 errors", async t => {
  const { lark, channel } = await httpChannel(t);
  lark.memberResults.push(
    { body: { code: 0, data: { has_more: true, page_token: "p2", items: [{ member_id: "ou_a" }] } } },
    { body: { code: 0, data: { has_more: false, items: [{ member_id: "ou_b" }] } } },
  );
  assert.deepEqual(await channel.chatHasMember("oc_1", "ou_target"), { kind: "absent" });
  assert.equal(lark.memberLookups.length, 2);

  lark.memberResults.push(
    { body: { code: 0, data: { has_more: false, items: [] } } },
  );
  assert.deepEqual(await channel.chatHasMember("oc_1", "ou_target"), { kind: "absent" });

  lark.memberResults.push(
    { body: { code: 0, data: { has_more: true, page_token: "p2", items: [{ member_id: "ou_a" }] } } },
    { status: 500, body: "fail on page 2" },
  );
  assert.deepEqual(await channel.chatHasMember("oc_1", "ou_target"), { kind: "unknown", code: "F6_MEMBER_UNCONFIRMED" });

  lark.memberResults.push(
    { body: { code: 0, data: { has_more: true, page_token: "p2", items: [{ member_id: "ou_a" }] } } },
    { status: 400, body: { code: 99991672 } },
  );
  assert.deepEqual(await channel.chatHasMember("oc_1", "ou_target"), { kind: "rejected", code: "F6_FEISHU_SCOPE" });
});

test("F6b-10 chatHasMember classifies missing cursor, cursor loops, and malformed responses as unknown", async t => {
  const { lark, channel } = await httpChannel(t);

  for (const token of [undefined, "", "   ", 42]) {
    lark.memberResults.push({
      body: { code: 0, data: { has_more: true, page_token: token, items: [] } },
    });
    assert.deepEqual(await channel.chatHasMember("oc_1", "ou_target"), { kind: "unknown", code: "F6_MEMBER_UNCONFIRMED" });
  }

  {
    let calls = 0;
    lark.chatMembers = () => {
      calls++;
      return { body: { code: 0, data: { has_more: true, page_token: "t1", items: [] } } };
    };
    assert.deepEqual(await channel.chatHasMember("oc_1", "ou_target"), { kind: "unknown", code: "F6_MEMBER_UNCONFIRMED" });
    assert.equal(calls, 2);
  }

  {
    const tokens = ["t1", "t2", "t1", "t3"];
    let calls = 0;
    lark.chatMembers = () => {
      const page_token = tokens[calls++];
      return { body: { code: 0, data: { has_more: true, page_token, items: [] } } };
    };
    assert.deepEqual(await channel.chatHasMember("oc_1", "ou_target"), { kind: "unknown", code: "F6_MEMBER_UNCONFIRMED" });
    assert.equal(calls, 3);
  }

  lark.chatMembers = undefined;
  lark.memberResults.push(
    { body: { code: 0 } },
    { body: { code: 0, data: { items: [] } } },
    { body: { code: 0, data: { has_more: "yes", items: [] } } },
    { body: { code: 0, data: { has_more: false } } },
    { body: { code: 0, data: { has_more: false, items: "nope" } } },
    { body: { code: 0, data: { has_more: false, items: [null] } } },
    { body: { code: 0, data: { has_more: false, items: [{ member_id: "" }] } } },
    { body: { code: 0, data: { has_more: false, items: [{ member_id_type: "user_id", member_id: "ou_target" }] } } },
  );
  for (let i = 0; i < 8; i++) {
    assert.deepEqual(await channel.chatHasMember("oc_1", "ou_target"), { kind: "unknown", code: "F6_MEMBER_UNCONFIRMED" });
  }
});

test("F6b-11 chatHasMember enforces 50-page limit and caller abort during pagination", async t => {
  const { lark, channel } = await httpChannel(t);

  {
    let page = 0;
    lark.chatMembers = () => {
      page++;
      return { body: { code: 0, data: { has_more: true, page_token: `p_${page}`, items: [{ member_id: `ou_${page}` }] } } };
    };
    assert.deepEqual(await channel.chatHasMember("oc_1", "ou_target"), { kind: "unknown", code: "F6_MEMBER_UNCONFIRMED" });
    assert.equal(page, 50);
  }

  {
    let page = 0;
    lark.chatMembers = () => {
      page++;
      return {
        body: {
          code: 0,
          data: {
            has_more: page < 50,
            ...(page < 50 ? { page_token: `q_${page}` } : {}),
            items: [{ member_id: `ou_${page}` }],
          },
        },
      };
    };
    assert.deepEqual(await channel.chatHasMember("oc_1", "ou_target"), { kind: "absent" });
    assert.equal(page, 50);
  }

  {
    const ac = new AbortController();
    let page = 0;
    lark.chatMembers = () => {
      page++;
      if (page === 1) return { body: { code: 0, data: { has_more: true, page_token: "next", items: [] } } };
      ac.abort();
      return { body: { code: 0, data: { has_more: true, page_token: "next2", items: [] } } };
    };
    assert.deepEqual(await channel.chatHasMember("oc_1", "ou_target", ac.signal), { kind: "unknown", code: "F6_MEMBER_UNCONFIRMED" });
    assert.equal(page, 2);
  }
});

test("F6b-12 createChat never retries POST inside the channel", async t => {
  const { lark, channel } = await httpChannel(t);
  const input = { name: "Group", openId: "ou_1", uuid: "88888888-8888-4888-8888-888888888888" };
  const failures: unknown[] = [
    { status: 429, headers: { "Retry-After": "0" }, body: {} },
    { status: 500, body: "err" },
    Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }),
    Object.assign(new Error("reset"), { code: "ECONNRESET" }),
    { status: 400, body: { code: 232068 } },
  ];

  for (const failure of failures) {
    const before = lark.requests.filter(r => r.method === "POST" && r.path.split("?")[0] === "/open-apis/im/v1/chats").length;
    lark.createChatResults.push(failure);
    await channel.createChat(input);
    const after = lark.requests.filter(r => r.method === "POST" && r.path.split("?")[0] === "/open-apis/im/v1/chats").length;
    assert.equal(after, before + 1);
  }
});

test("F6b-13 diagnostics omit request bodies, group name, openId, uuid, credentials, and raw error messages", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  const { lark, channel } = await httpChannel(t);

  const secretGroupName = "SECRET_GROUP_TITLE_XYZ";
  const secretOpenId = "ou_secret_recipient_999";
  const secretUuid = "99999999-9999-4999-8999-999999999999";
  const rawServerMsg = "RAW_FEISHU_ERROR_TEXT_LEAK";
  const rawExceptionMsg = "RAW_SOCKET_EXCEPTION_LEAK";

  assert.deepEqual(
    await channel.createChat({ name: secretGroupName, openId: secretOpenId, uuid: secretUuid }),
    { kind: "created", chatId: "oc_created_1", external: false },
  );
  assert.deepEqual(await channel.chatHasMember("oc_created_1", secretOpenId), { kind: "absent" });
  lark.memberResults.push({ body: { code: 0, data: { has_more: false, items: [{ member_id: secretOpenId }] } } });
  assert.deepEqual(await channel.chatHasMember("oc_created_1", secretOpenId), { kind: "present" });
  assert.equal(warn.mock.callCount(), 0);

  lark.createChatResults.push(
    { status: 400, body: { code: 232023, msg: rawServerMsg } },
    { status: 500, body: { msg: rawServerMsg } },
    Object.assign(new Error(rawExceptionMsg), { code: "ECONNRESET" }),
  );
  lark.memberResults.push(
    { status: 400, body: { code: 99991672, msg: rawServerMsg } },
    { body: { code: 0, data: { has_more: true } } },
  );

  await channel.createChat({ name: secretGroupName, openId: secretOpenId, uuid: secretUuid });
  await channel.createChat({ name: secretGroupName, openId: secretOpenId, uuid: secretUuid });
  await channel.createChat({ name: secretGroupName, openId: secretOpenId, uuid: secretUuid });
  await channel.chatHasMember("oc_secret_chat", secretOpenId);
  await channel.chatHasMember("oc_secret_chat", secretOpenId);

  assert.equal(warn.mock.callCount(), 5);
  const serialized = JSON.stringify(warn.mock.calls.map(c => c.arguments));
  for (const forbidden of [
    secretGroupName,
    secretOpenId,
    secretUuid,
    credentials.appSecret,
    "oc_secret_chat",
    rawServerMsg,
    rawExceptionMsg,
    "fake-token",
  ]) {
    assert.equal(serialized.includes(forbidden), false, `diagnostic leaked ${forbidden}`);
  }
});

test("F6b-14 existing message, membership, card action, and chatName paths stay intact alongside F6b", async t => {
  const { lark, channel } = await httpChannel(t);
  t.after(() => channel.stop());

  const messages: NormalizedMessage[] = [];
  const memberships: MembershipEvent[] = [];
  const actions: CardAction[] = [];

  await channel.start(
    async m => { messages.push(m); },
    async e => { memberships.push(e); },
    undefined,
    async a => { actions.push(a); return { toast: { type: "info", content: "ok" } }; },
  );

  assert.deepEqual(
    await channel.createChat({ name: "G", openId: "ou_1", uuid: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }),
    { kind: "created", chatId: "oc_created_1", external: false },
  );
  assert.equal(await channel.chatName("oc_created_1"), "oc_created_1");
  assert.deepEqual(await channel.chatHasMember("oc_created_1", "ou_1"), { kind: "absent" });

  await lark.invoke(wireEvent({
    sender: { sender_id: { open_id: "ou_1" }, sender_type: "user" },
    message: {
      message_id: "om_1",
      chat_id: "oc_created_1",
      chat_type: "group",
      create_time: "1700000000000",
      message_type: "text",
      content: JSON.stringify({ text: "hello" }),
    },
  }));
  await lark.invokeMembership("im.chat.member.bot.added_v1", "evt_add", "oc_created_1");
  await lark.invokeMembership("im.chat.member.bot.deleted_v1", "evt_del", "oc_created_1");
  const cardResp = await lark.invoke(wireCardAction({ ok: 1 }, { openId: "ou_1", chatId: "oc_created_1", messageId: "om_2", eventId: "evt_card" }));

  assert.equal(messages.length, 1);
  assert.equal(messages[0]?.text, "hello");
  assert.deepEqual(memberships.map(m => m.kind), ["bot_added", "bot_removed"]);
  assert.deepEqual(actions, [{ operatorOpenId: "ou_1", chatId: "oc_created_1", messageId: "om_2", value: { ok: 1 } }]);
  assert.deepEqual(cardResp, { toast: { type: "info", content: "ok" } });
  assert.deepEqual(await channel.chatHasMember("oc_created_1", "ou_1"), { kind: "absent" });
});

test("F6b-15 light FakeLark supports createChat and chatHasMember while keeping chat.get omitted", async () => {
  const fake = new FakeLark();
  const channel = new FeishuChannel(credentials, fake.deps);

  assert.deepEqual(
    await channel.createChat({ name: "Light", openId: "ou_1", uuid: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" }),
    { kind: "created", chatId: "oc_created_1", external: false },
  );
  assert.deepEqual(fake.createdChats, [{
    params: { user_id_type: "open_id", uuid: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" },
    data: { name: "Light", user_id_list: ["ou_1"], chat_mode: "group", chat_type: "private", group_message_type: "chat" },
  }]);

  fake.memberResults.push({ code: 0, data: { has_more: false, items: [{ member_id: "ou_1" }] } });
  assert.deepEqual(await channel.chatHasMember("oc_created_1", "ou_1"), { kind: "present" });
  assert.deepEqual(fake.memberLookups, [{ chatId: "oc_created_1", params: { member_id_type: "open_id", page_size: 100 } }]);

  await assert.rejects(
    channel.chatName("oc_created_1"),
    err => err instanceof UserFacingError && err.code === "FEISHU_REJECTED",
  );
});

test("F6b-16 createChat and chatHasMember disable HTTP redirects on real Axios HTTP adapter", async t => {
  const prevLower = process.env.no_proxy;
  const prevUpper = process.env.NO_PROXY;
  process.env.no_proxy = "127.0.0.1";
  process.env.NO_PROXY = "127.0.0.1";
  t.after(() => {
    if (prevLower === undefined) delete process.env.no_proxy;
    else process.env.no_proxy = prevLower;
    if (prevUpper === undefined) delete process.env.NO_PROXY;
    else process.env.NO_PROXY = prevUpper;
  });

  const seen: { method: string; pathname: string }[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((req, res) => {
    const pathname = (req.url ?? "/").split("?")[0];
    seen.push({ method: req.method ?? "", pathname });
    req.resume();
    req.on("end", () => {
      if (req.method === "POST" && pathname === "/open-apis/auth/v3/tenant_access_token/internal") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, tenant_access_token: "local-tok", expire: 7200 }));
        return;
      }
      if (req.method === "POST" && pathname === "/open-apis/im/v1/chats") {
        res.writeHead(307, { "content-type": "application/json", location: "/fixture/chats" });
        res.end("{}");
        return;
      }
      if (req.method === "POST" && pathname === "/fixture/chats") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: { chat_id: "oc_fixture", external: false } }));
        return;
      }
      if (req.method === "GET" && pathname === "/open-apis/im/v1/chats/oc_1/members") {
        res.writeHead(307, { "content-type": "application/json", location: "/fixture/members" });
        res.end("{}");
        return;
      }
      if (req.method === "GET" && pathname === "/fixture/members") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: { items: [{ member_id: "ou_1" }], has_more: false } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  server.on("connection", socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections?.();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  const address = server.address();
  assert.ok(address && typeof address === "object");
  const domain = `http://127.0.0.1:${address.port}`;
  const lark = await loadLark();
  class LocalClient extends lark.Client {
    constructor(options: ConstructorParameters<typeof lark.Client>[0]) {
      super({ ...options, domain });
    }
  }
  const deps = createFeishuDeps({ ...lark, Client: LocalClient });
  const channel = new FeishuChannel(credentials, deps);
  t.after(() => channel.stop());

  assert.deepEqual(
    await channel.createChat({
      name: "G",
      openId: "ou_1",
      uuid: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    }),
    { kind: "unknown", code: "F6_CREATE_UNCERTAIN" },
  );
  assert.equal(seen.filter(r => r.method === "POST" && r.pathname === "/open-apis/im/v1/chats").length, 1);
  assert.equal(seen.filter(r => r.pathname === "/fixture/chats").length, 0);

  assert.deepEqual(await channel.chatHasMember("oc_1", "ou_1"), { kind: "unknown", code: "F6_MEMBER_UNCONFIRMED" });
  assert.equal(seen.filter(r => r.method === "GET" && r.pathname === "/open-apis/im/v1/chats/oc_1/members").length, 1);
  assert.equal(seen.filter(r => r.pathname === "/fixture/members").length, 0);
});

test("F6b-17 chatHasMember validates next-page cursor before returning present when has_more is true", async t => {
  const { lark, channel } = await httpChannel(t);

  lark.memberResults.push({
    body: { code: 0, data: { has_more: true, items: [{ member_id: "ou_target" }] } },
  });
  assert.deepEqual(await channel.chatHasMember("oc_1", "ou_target"), { kind: "unknown", code: "F6_MEMBER_UNCONFIRMED" });

  lark.memberResults.push(
    { body: { code: 0, data: { has_more: true, page_token: "p2", items: [{ member_id: "ou_other" }] } } },
    { body: { code: 0, data: { has_more: true, page_token: "p2", items: [{ member_id: "ou_target" }] } } },
  );
  assert.deepEqual(await channel.chatHasMember("oc_1", "ou_target"), { kind: "unknown", code: "F6_MEMBER_UNCONFIRMED" });

  lark.memberResults.push({
    body: { code: 0, data: { has_more: false, items: [{ member_id: "ou_target" }] } },
  });
  assert.deepEqual(await channel.chatHasMember("oc_1", "ou_target"), { kind: "present" });

  const lookupsBefore = lark.memberLookups.length;
  lark.memberResults.push(
    { body: { code: 0, data: { has_more: true, page_token: "p_next", items: [{ member_id: "ou_target" }] } } },
    { body: { code: 0, data: { has_more: false, items: [] } } },
  );
  assert.deepEqual(await channel.chatHasMember("oc_1", "ou_target"), { kind: "present" });
  assert.equal(lark.memberLookups.length, lookupsBefore + 1);
});

test("F6b-18 createChat and chatHasMember preserve retry headers on HTTP 200 business rate limits", async t => {
  const { lark, channel, deps } = await httpChannel(t, { now: () => 1000 });
  const input = { name: "Group", openId: "ou_1", uuid: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" };

  lark.createChatResults.push(
    { status: 200, headers: { "x-ogw-ratelimit-reset": "7" }, body: { code: 232019 } },
    { status: 200, headers: { "Retry-After": "Thu, 01 Jan 1970 00:00:10 GMT" }, body: { code: 99991400 } },
  );
  assert.deepEqual(await channel.createChat(input), { kind: "rate_limited", retryAfterMs: 7000 });
  assert.deepEqual(await channel.createChat(input), { kind: "rate_limited", retryAfterMs: 9000 });

  lark.memberResults.push(
    { status: 200, headers: { "x-ogw-ratelimit-reset": "7" }, body: { code: 232019 } },
    { status: 200, headers: { "Retry-After": "3" }, body: { code: 99991400 } },
  );
  assert.deepEqual(await channel.chatHasMember("oc_1", "ou_1"), { kind: "rate_limited", retryAfterMs: 7000 });
  assert.deepEqual(await channel.chatHasMember("oc_1", "ou_1"), { kind: "rate_limited", retryAfterMs: 3000 });

  const createdBefore = lark.createdChats.length;
  lark.token = () => ({ status: 200, headers: { "x-ogw-ratelimit-reset": "5" }, body: { code: 99991400 } });
  const fresh = new FeishuChannel(credentials, deps);
  assert.deepEqual(await fresh.createChat(input), { kind: "rate_limited", retryAfterMs: 5000 });
  assert.equal(lark.createdChats.length, createdBefore);
});

test("F6b-19 unclassified token endpoint business responses resolve to unknown with zero create POSTs", async t => {
  const { lark, deps } = await httpChannel(t);
  const input = { name: "Group", openId: "ou_1", uuid: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee" };

  for (const tokenResp of [
    { status: 200, body: { code: 999999, msg: "unclassified fixture" } },
    { status: 400, body: { code: 999999, msg: "unclassified 400" } },
    { status: 400, body: {} },
  ]) {
    lark.token = () => tokenResp;
    const ch = new FeishuChannel(credentials, deps);
    assert.deepEqual(await ch.createChat(input), { kind: "unknown", code: "F6_CREATE_UNCERTAIN" });
    assert.equal(lark.createdChats.length, 0);
    assert.deepEqual(await ch.chatHasMember("oc_1", "ou_1"), { kind: "unknown", code: "F6_MEMBER_UNCONFIRMED" });
    assert.equal(lark.memberLookups.length, 0);
  }

  lark.token = () => ({ status: 200, body: { code: 10003, msg: "invalid param" } });
  const authCh = new FeishuChannel(credentials, deps);
  assert.deepEqual(await authCh.createChat(input), { kind: "rejected", code: "FEISHU_AUTH" });
  assert.equal(lark.createdChats.length, 0);
});
