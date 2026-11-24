import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import { FeishuChannel } from "../../server/channel/feishu/feishu-channel.ts";
import { loadLark } from "../../server/channel/feishu/runtime-loader.ts";
import { FakeLark } from "../fakes/fake-lark.ts";
import { FakeLarkHttp } from "../fakes/fake-lark-http.ts";

const credentials = { appId: "cli_0000000000000001", appSecret: "test" };

async function httpChannel(t: TestContext) {
  const lark = new FakeLarkHttp();
  const deps = await lark.install(t);
  const channel = new FeishuChannel(credentials, { ...deps, now: () => 1000 });
  return { lark, channel };
}

test("F4b1-01 createCardEntity posts card_json and returns card_1 then card_2", async t => {
  const { lark, channel } = await httpChannel(t);
  const card = { schema: "2.0", body: { elements: [] } };
  // FakeLarkHttp asserts Authorization: Bearer fake-token on every non-token request.
  const body = { type: "card_json", data: "{\"schema\":\"2.0\",\"body\":{\"elements\":[]}}" };

  assert.deepEqual(await channel.createCardEntity(card), { kind: "created", cardId: "card_1" });
  let calls = lark.requests.filter(req => req.method === "POST" && req.path === "/open-apis/cardkit/v1/cards");
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].data, body);

  assert.deepEqual(await channel.createCardEntity(card), { kind: "created", cardId: "card_2" });
  calls = lark.requests.filter(req => req.method === "POST" && req.path === "/open-apis/cardkit/v1/cards");
  assert.equal(calls.length, 2);
  for (const call of calls) assert.deepEqual(call.data, body);
  assert.deepEqual(lark.cardkitCalls, [
    { op: "create", cardId: null, elementId: null, body },
    { op: "create", cardId: null, elementId: null, body },
  ]);
});

test("F4b1-02 createCardEntity without a usable card id is unknown", async t => {
  const { lark, channel } = await httpChannel(t);
  lark.cardkitResults.push(
    { body: { code: 0, data: {} } },
    { body: { code: 0, data: { card_id: "" } } },
    { body: { code: 0 } },
  );
  const card = { schema: "2.0", body: { elements: [] } };
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(await channel.createCardEntity(card), { kind: "unknown" });
  }
});

test("F4b1-03 sendCardEntity posts an interactive card reference", async t => {
  const { lark, channel } = await httpChannel(t);
  assert.deepEqual(await channel.sendCardEntity("oc_1", "card_1", "st:j1"), { kind: "sent", messageId: "out_1" });

  const calls = lark.requests.filter(
    req => req.method === "POST" && req.path.split("?")[0] === "/open-apis/im/v1/messages",
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].data, {
    receive_id: "oc_1",
    msg_type: "interactive",
    content: "{\"type\":\"card\",\"data\":{\"card_id\":\"card_1\"}}",
    uuid: "st:j1",
  });
  assert.deepEqual(lark.sent, [{ chatId: "oc_1", card: { type: "card", data: { card_id: "card_1" } }, uuid: "st:j1" }]);
});

test("F4b1-04 updateCardEntity PUTs the full card and sequence", async t => {
  const { lark, channel } = await httpChannel(t);
  assert.deepEqual(await channel.updateCardEntity("card_1", { a: 1 }, 5), { kind: "ok" });

  const calls = lark.requests.filter(req => req.method === "PUT" && req.path === "/open-apis/cardkit/v1/cards/card_1");
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].data, { card: { type: "card_json", data: "{\"a\":1}" }, sequence: 5 });
  assert.deepEqual(lark.cardkitCalls, [
    { op: "update", cardId: "card_1", elementId: null, body: { card: { type: "card_json", data: "{\"a\":1}" }, sequence: 5 } },
  ]);
});

test("F4b1-05 streamCardContent PUTs element content and sequence", async t => {
  const { lark, channel } = await httpChannel(t);
  assert.deepEqual(await channel.streamCardContent("card_1", "body", "Hi", 6), { kind: "ok" });

  const calls = lark.requests.filter(
    req => req.method === "PUT" && req.path === "/open-apis/cardkit/v1/cards/card_1/elements/body/content",
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].data, { content: "Hi", sequence: 6 });
  assert.deepEqual(lark.cardkitCalls, [
    { op: "content", cardId: "card_1", elementId: "body", body: { content: "Hi", sequence: 6 } },
  ]);
});

test("F4b1-06 setCardStreaming PATCHes settings and sequence", async t => {
  const { lark, channel } = await httpChannel(t);
  const settings = { config: { streaming_mode: false } };
  assert.deepEqual(await channel.setCardStreaming("card_1", settings, 7), { kind: "ok" });

  const calls = lark.requests.filter(
    req => req.method === "PATCH" && req.path === "/open-apis/cardkit/v1/cards/card_1/settings",
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].data, { settings: "{\"config\":{\"streaming_mode\":false}}", sequence: 7 });
  assert.deepEqual(lark.cardkitCalls, [
    { op: "settings", cardId: "card_1", elementId: null, body: { settings: "{\"config\":{\"streaming_mode\":false}}", sequence: 7 } },
  ]);
});

test("F4b1-07 HTTP 200 business codes are rejected", async t => {
  const { lark, channel } = await httpChannel(t);
  lark.cardkitResults.push(
    { body: { code: 300309, msg: "x" } },
    { body: { code: 300309, msg: "x" } },
    { body: { code: 300309, msg: "x" } },
    { body: { code: 99991672, msg: "x" } },
  );
  assert.deepEqual(await channel.updateCardEntity("card_1", { a: 1 }, 1), { kind: "rejected", code: "FEISHU_300309" });
  assert.deepEqual(await channel.streamCardContent("card_1", "body", "Hi", 2), { kind: "rejected", code: "FEISHU_300309" });
  assert.deepEqual(await channel.setCardStreaming("card_1", {}, 3), { kind: "rejected", code: "FEISHU_300309" });
  assert.deepEqual(await channel.createCardEntity({}), { kind: "rejected", code: "FEISHU_99991672" });
});

test("F4b1-08 HTTP 4xx business codes thrown by the SDK are rejected", async t => {
  const { lark, channel } = await httpChannel(t);
  lark.cardkitResults.push(
    { status: 400, body: { code: 300317, msg: "x" } },
    { status: 400, body: { code: 300317, msg: "x" } },
    { status: 400, body: { code: 99991672 } },
  );
  assert.deepEqual(await channel.streamCardContent("card_1", "body", "Hi", 2), { kind: "rejected", code: "FEISHU_300317" });
  assert.deepEqual(await channel.updateCardEntity("card_1", { a: 1 }, 1), { kind: "rejected", code: "FEISHU_300317" });
  assert.deepEqual(await channel.createCardEntity({}), { kind: "rejected", code: "FEISHU_99991672" });
});

test("F4b1-09 rate limits map to rate_limited with the retry delay", async t => {
  const { lark, channel } = await httpChannel(t);
  lark.cardkitResults.push(
    { status: 429, headers: { "retry-after": "2" }, body: {} },
    { body: { code: 99991400 } },
    { status: 429, headers: { "Retry-After": "2" }, body: {} },
    { body: { code: 99991400 } },
  );
  lark.sendResults.push({ status: 429, headers: { "Retry-After": "2" }, body: {} });
  assert.deepEqual(await channel.createCardEntity({}), { kind: "rate_limited", retryAfterMs: 2000 });
  assert.deepEqual(await channel.updateCardEntity("card_1", {}, 1), { kind: "rate_limited", retryAfterMs: null });
  assert.deepEqual(await channel.streamCardContent("card_1", "body", "Hi", 2), { kind: "rate_limited", retryAfterMs: 2000 });
  assert.deepEqual(await channel.setCardStreaming("card_1", {}, 3), { kind: "rate_limited", retryAfterMs: null });
  assert.deepEqual(await channel.sendCardEntity("oc_1", "card_1", "u"), { kind: "rate_limited", retryAfterMs: 2000 });
});

test("F4b1-10a HTTP 500 with a non-JSON body is unknown for every cardkit method", async t => {
  const { lark, channel } = await httpChannel(t);
  const failure = { status: 500, body: "server error" };
  lark.cardkitResults.push(failure, failure, failure, failure);

  assert.deepEqual(await channel.createCardEntity({}), { kind: "unknown" });
  assert.deepEqual(await channel.updateCardEntity("card_1", {}, 1), { kind: "unknown" });
  assert.deepEqual(await channel.streamCardContent("card_1", "body", "Hi", 2), { kind: "unknown" });
  assert.deepEqual(await channel.setCardStreaming("card_1", {}, 3), { kind: "unknown" });
});

test("F4b1-10b a cardkit handler that throws a network error is unknown for every method", async t => {
  const { lark, channel } = await httpChannel(t);
  const network = () => { throw Object.assign(new Error("socket closed"), { code: "ECONNRESET" }); };
  lark.cardkit = network;
  lark.send = network;

  assert.deepEqual(await channel.createCardEntity({}), { kind: "unknown" });
  assert.deepEqual(await channel.updateCardEntity("card_1", {}, 1), { kind: "unknown" });
  assert.deepEqual(await channel.streamCardContent("card_1", "body", "Hi", 2), { kind: "unknown" });
  assert.deepEqual(await channel.setCardStreaming("card_1", {}, 3), { kind: "unknown" });
  assert.deepEqual(await channel.sendCardEntity("oc_1", "card_1", "u"), { kind: "unknown" });
});

test("F4b1-11 stop resolves hung calls as unknown", async t => {
  const { lark, channel } = await httpChannel(t);
  const allEntered = Promise.withResolvers<void>();
  let entered = 0;
  const hang = (signal: AbortSignal) => {
    entered++;
    if (entered === 5) allEntered.resolve();
    return new Promise<never>((_, reject) => {
      const aborted = () => reject(Object.assign(Error("aborted"), { code: "ERR_CANCELED" }));
      if (signal.aborted) aborted();
      else signal.addEventListener("abort", aborted, { once: true });
    });
  };
  lark.cardkit = req => hang(req.signal);
  lark.send = req => hang(req.signal);

  const pending = [
    channel.createCardEntity({}),
    channel.sendCardEntity("oc_1", "card_1", "u"),
    channel.updateCardEntity("card_1", {}, 1),
    channel.streamCardContent("card_1", "body", "Hi", 2),
    channel.setCardStreaming("card_1", {}, 3),
  ];
  await allEntered.promise;
  await channel.stop();
  assert.deepEqual(await Promise.all(pending), Array(5).fill({ kind: "unknown" }));
});

test("F4b1-12 cardkit and entity calls stay silent on failures", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  const { lark, channel } = await httpChannel(t);
  const failure = { status: 500, body: { msg: "server error" } };
  lark.cardkitResults.push(failure, failure, failure, failure);
  lark.sendResults.push(failure);

  assert.deepEqual(await channel.createCardEntity({}), { kind: "unknown" });
  assert.deepEqual(await channel.updateCardEntity("card_1", {}, 1), { kind: "unknown" });
  assert.deepEqual(await channel.streamCardContent("card_1", "body", "Hi", 2), { kind: "unknown" });
  assert.deepEqual(await channel.setCardStreaming("card_1", {}, 3), { kind: "unknown" });
  assert.deepEqual(await channel.sendCardEntity("oc_1", "card_1", "u"), { kind: "unknown" });

  const beforeControl = warn.mock.callCount();
  for (const call of warn.mock.calls) {
    assert.ok(!call.arguments.includes("FEISHU_UNAVAILABLE"), "silent client must not emit FEISHU_UNAVAILABLE");
  }

  lark.sendResults.push(failure);
  assert.deepEqual(await channel.sendCard("oc_1", {}, "u"), { kind: "unknown" });
  assert.ok(
    warn.mock.calls.slice(beforeControl).some(call => call.arguments[1] === "FEISHU_UNAVAILABLE"),
    "non-silent sendCard must emit FEISHU_UNAVAILABLE",
  );
});

test("F4b1-13 light fake clients support cardkit", async () => {
  const lark = new FakeLark();
  const channel = new FeishuChannel(credentials, lark.deps);

  assert.deepEqual(await channel.createCardEntity({ a: 1 }), { kind: "created", cardId: "card_1" });
  assert.deepEqual(await channel.sendCardEntity("oc_1", "card_1", "st:j1"), { kind: "sent", messageId: "out-1" });
  assert.deepEqual(await channel.updateCardEntity("card_1", { a: 1 }, 1), { kind: "ok" });
  assert.deepEqual(await channel.streamCardContent("card_1", "body", "Hi", 2), { kind: "ok" });
  assert.deepEqual(await channel.setCardStreaming("card_1", { config: { streaming_mode: false } }, 3), { kind: "ok" });

  assert.deepEqual(lark.cardkitCalls, [
    { op: "create", cardId: null, elementId: null, body: { type: "card_json", data: "{\"a\":1}" } },
    { op: "update", cardId: "card_1", elementId: null, body: { card: { type: "card_json", data: "{\"a\":1}" }, sequence: 1 } },
    { op: "content", cardId: "card_1", elementId: "body", body: { content: "Hi", sequence: 2 } },
    { op: "settings", cardId: "card_1", elementId: null, body: { settings: "{\"config\":{\"streaming_mode\":false}}", sequence: 3 } },
  ]);

  lark.cardkitResults.push(new Error("x"));
  assert.deepEqual(await channel.updateCardEntity("card_1", { a: 1 }, 4), { kind: "unknown" });
});

test("F4b1-15 cardkit dispatch wins over a query string that looks like an IM chat path", async t => {
  const lark = new FakeLarkHttp();
  const deps = await lark.install(t);
  const sdk = await loadLark();
  const rewrite = sdk.defaultHttpInstance.interceptors.request.use(config => {
    const url = config.url;
    if (typeof url === "string" && url.includes("/open-apis/cardkit/v1/cards/") && url.endsWith("/content")) {
      config.url = url + "?trace=/im/v1/chats/demo";
    }
    return config;
  });
  t.after(() => sdk.defaultHttpInstance.interceptors.request.eject(rewrite));
  let chatCalls = 0;
  lark.chat = async () => { chatCalls++; return { body: { code: 0 } }; };
  const channel = new FeishuChannel(credentials, deps);

  assert.deepEqual(await channel.streamCardContent("card_1", "body", "Hi", 1), { kind: "ok" });
  assert.equal(chatCalls, 0, "cardkit request must not be routed to the IM chat handler");
  assert.deepEqual(lark.cardkitCalls, [
    { op: "content", cardId: "card_1", elementId: "body", body: { content: "Hi", sequence: 1 } },
  ]);
});

test("F4b1-16 a throwing response getter during classification resolves to unknown", async () => {
  const cases: [string, (channel: FeishuChannel) => Promise<unknown>][] = [
    ["create", channel => channel.createCardEntity({ a: 1 })],
    ["update", channel => channel.updateCardEntity("card_1", { a: 1 }, 2)],
    ["content", channel => channel.streamCardContent("card_1", "body", "Hi", 3)],
    ["settings", channel => channel.setCardStreaming("card_1", { config: {} }, 4)],
    ["send", channel => channel.sendCardEntity("oc_1", "card_1", "id")],
  ];
  for (const [op, call] of cases) {
    const lark = new FakeLark();
    const channel = new FeishuChannel(credentials, lark.deps);
    const error = Object.defineProperty(new Error("client request failed"), "response", {
      get() { throw new Error("response getter failed"); },
    });
    (op === "send" ? lark.sendResults : lark.cardkitResults).push(error);
    assert.deepEqual(await call(channel), { kind: "unknown" }, op);
  }
});

test("F4b1-17 the cardkit handler receives the op and ids that were recorded", async t => {
  const { lark, channel } = await httpChannel(t);
  const seen: [string, string | null, string | null][] = [];
  lark.cardkit = (req, op, ids) => {
    assert.deepEqual(lark.cardkitCalls.at(-1), { op, cardId: ids.cardId, elementId: ids.elementId, body: req.data });
    seen.push([op, ids.cardId, ids.elementId]);
    return { body: { code: 0, data: { card_id: "card_from_handler" } } };
  };

  assert.deepEqual(await channel.createCardEntity({ a: 1 }), { kind: "created", cardId: "card_from_handler" });
  assert.deepEqual(await channel.updateCardEntity("card_1", { a: 1 }, 2), { kind: "ok" });
  assert.deepEqual(await channel.streamCardContent("card_1", "body", "Hi", 3), { kind: "ok" });
  assert.deepEqual(await channel.setCardStreaming("card_1", { config: {} }, 4), { kind: "ok" });
  assert.deepEqual(seen, [
    ["create", null, null],
    ["update", "card_1", null],
    ["content", "card_1", "body"],
    ["settings", "card_1", null],
  ]);
});
