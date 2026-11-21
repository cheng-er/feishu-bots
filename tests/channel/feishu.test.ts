import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createServer } from "node:net";
import type { Socket } from "node:net";
import { createFeishuDeps, FeishuChannel } from "../../server/channel/feishu/feishu-channel.ts";
import { ignoredEventCount, normalizeEvent } from "../../server/channel/feishu/normalize.ts";
import { UserFacingError } from "../../server/core/errors.ts";
import { loadLark } from "../../server/channel/feishu/runtime-loader.ts";
import { FakeLark, wireEvent } from "../fakes/fake-lark.ts";

const credentials = { appId: "cli_0000000000000001", appSecret: "test" };
const text = "  @_user_1 Hello\n@_user_2! ";
function event(type = "text", content: object = { text }) {
  return {
    sender: { sender_id: { open_id: "owner" }, sender_type: "user" },
    message: {
      message_id: "in-1", chat_id: "group-1", chat_type: "group", create_time: "1700000000000",
      message_type: type, content: JSON.stringify(content),
      mentions: [
        { key: "@_user_1", name: "Bot", id: { open_id: "bot" }, mentioned_type: "bot" },
        { key: "@_user_2", mentioned_type: "other" },
        { key: "@_user_3", id: { open_id: "owner" }, mentioned_type: "user" },
      ],
    },
  };
}
function setup() {
  const fake = new FakeLark();
  return { fake, channel: new FeishuChannel(credentials, fake.deps) };
}

test("C1-C2-native-loader-and-real-dependency-constructors", async () => {
  const lark = await loadLark();
  const deps = createFeishuDeps(lark);
  assert.ok(deps.createClient(credentials) instanceof lark.Client);
  assert.ok(deps.createDispatcher() instanceof lark.EventDispatcher);
  const ws = deps.createWSClient(credentials);
  try {
    assert.ok(ws instanceof lark.WSClient);
  } finally {
    await ws.close({ force: true });
  }
});

test("C3-text-and-mentions-preserve-raw-text", () => {
  assert.deepEqual(normalizeEvent(event(), "bot"), {
    messageId: "in-1", chatId: "group-1", chatType: "group", senderOpenId: "owner",
    senderType: "user", createdAt: "1700000000000", text,
    mentions: [
      { key: "@_user_1", name: "Bot", openId: "bot", mentionedType: "bot" },
      { key: "@_user_2", name: null, openId: null, mentionedType: "unknown" },
      { key: "@_user_3", name: null, openId: "owner", mentionedType: "user" },
    ],
  });
});

test("C3-post-paragraphs-and-localized-post", () => {
  const post = { title: "Title", content: [
    [{ tag: "at", user_id: "@_user_1" }, { tag: "text", text: " link " }, { tag: "a", text: "here" }],
    [{ tag: "text", text: "second line" }],
  ] };
  for (const content of [post, { zh_cn: post }]) {
    const raw = { header: { event_type: "im.message.receive_v1" }, event: event("post", content) };
    assert.equal(normalizeEvent(raw, null)?.text, "Title\n@_user_1 link here\nsecond line");
  }
});

test("C3-image-other-event-and-malformed-content", () => {
  assert.equal(normalizeEvent(event("image", { image_key: "key" }), null), null);
  assert.equal(normalizeEvent({ ...event(), event_type: "other" }, null), null);
  const raw = event();
  raw.message.content = "{";
  assert.equal(normalizeEvent(raw, null), null);
});

test("C2-C5-await-handler-before-ack-and-send-card", async () => {
  const { fake, channel } = setup();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  assert.equal(channel.botOpenId(), null);
  await channel.start(async message => {
    assert.equal(message.text, text);
    entered.resolve();
    await release.promise;
    const card = { reply: message.text };
    assert.deepEqual(await channel.sendCard(message.chatId, card, message.messageId), { kind: "sent", messageId: "out-1" });
  });
  assert.equal(channel.botOpenId(), "bot");
  let acked = false;
  const receipt = fake.emit(wireEvent(event())).then(result => { acked = result.acked; return result; });
  await entered.promise;
  await delay(0);
  assert.equal(acked, false);
  assert.deepEqual(fake.sent, []);
  release.resolve();
  assert.deepEqual(await receipt, { acked: true });
  assert.deepEqual(fake.sent, [{ chatId: "group-1", card: { reply: text }, uuid: "in-1" }]);
  await channel.stop();
  assert.equal(fake.closed, 1);
  assert.deepEqual(await fake.emit(wireEvent(event())), { acked: false });
});

test("C2-C5-handler-failure-nacks-and-ignored-image-acks", async () => {
  const { fake, channel } = setup();
  await channel.start(async () => { throw new Error("handler failed"); });
  assert.deepEqual(await fake.emit(wireEvent(event())), { acked: false });
  assert.deepEqual(await fake.emit(wireEvent(event("image"))), { acked: true });
  await channel.stop();
});

test("C2-C5-bot-info-failure-logs-diagnostic", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  for (const result of [new Error("transport"), { code: 1 }, { code: 0, bot: {} }]) {
    const { fake, channel } = setup();
    fake.botInfo = result;
    await channel.start(async () => {});
    assert.equal(channel.botOpenId(), null);
    assert.deepEqual(warn.mock.calls.at(-1)?.arguments.slice(0, 2), ["[feishu-bots]", "FEISHU_UNAVAILABLE"]);
    await channel.stop();
  }
  assert.equal(warn.mock.callCount(), 3);
});

test("C2-stop-bounded-when-close-hangs", { timeout: 1500 }, async t => {
  t.mock.method(console, "warn", () => {});
  const { fake, channel } = setup();
  fake.closeResult = new Promise(() => {});
  await channel.start(async () => {});
  const before = performance.now();
  await channel.stop();
  assert.ok(performance.now() - before < 1500);
  assert.equal(fake.closed, 1);
});

test("C2-terminal-reconnect-and-stop-cancels-retry-M5", async t => {
  t.mock.method(console, "warn", () => {});
  const { fake, channel } = setup();
  fake.deps.reconnectDelaysMs = [1];
  await channel.start(async () => {});
  fake.onError!(new Error("terminal"));
  await delay(25);
  assert.equal(fake.started, 2);
  assert.equal(fake.closed, 1);
  fake.onError!(new Error("terminal"));
  await channel.stop();
  await delay(25);
  assert.equal(fake.started, 2);
});

test("C2-S1-real-dispatcher-delivers", async () => {
  const { fake, channel } = setup();
  const received: unknown[] = [];
  await channel.start(async message => { received.push(message); });
  try {
    assert.deepEqual(await fake.emit(wireEvent(event())), { acked: true });
    assert.deepEqual(received, [normalizeEvent(event(), "bot")]);
    assert.equal(received.length, 1);
  } finally {
    await channel.stop();
  }
});

test("C2-S1-real-dispatcher-propagates-error", async () => {
  const { fake, channel } = setup();
  const failure = new Error("persist failed");
  await channel.start(async () => { throw failure; });
  try {
    await assert.rejects(fake.invoke(wireEvent(event())), err => err === failure);
    assert.deepEqual(await fake.emit(wireEvent(event())), { acked: false });
  } finally {
    await channel.stop();
  }
});

test("C3-S1-G2-ignored-count-and-shape-diagnostics", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  const before = ignoredEventCount();
  assert.equal(normalizeEvent(wireEvent(event(), "other"), null), null);
  const { fake, channel } = setup();
  await channel.start(async () => { assert.fail("unexpected message"); });
  try {
    assert.deepEqual(await fake.emit(wireEvent(event("image"))), { acked: true });
    assert.equal(ignoredEventCount(), before + 2);
    assert.equal(warn.mock.callCount(), 0);
    const raw = event();
    raw.message.chat_type = "topic_group";
    assert.deepEqual(await fake.emit(wireEvent(raw)), { acked: true });
    assert.deepEqual(warn.mock.calls.at(-1)?.arguments, ["[feishu-bots]", "FEISHU_REJECTED", { reason: "chat_type" }]);
    assert.equal(normalizeEvent(null, null), null);
    assert.deepEqual(warn.mock.calls.at(-1)?.arguments, ["[feishu-bots]", "FEISHU_REJECTED", { reason: "event_shape" }]);
    assert.equal(ignoredEventCount(), before + 2);
  } finally {
    await channel.stop();
  }
});

test("C3-G2-optional-mentions-and-malformed-post-node", async () => {
  const { fake, channel } = setup();
  const received: unknown[] = [];
  await channel.start(async m => { received.push([m.text, m.mentions]); });
  try {
    const raw = event("post", { content: [[{ tag: "text", text: "A" }, null, { tag: "text", text: 123 }, { tag: "text", text: "B" }]] });
    const { mentions, ...message } = raw.message;
    for (const msg of [message, { ...message, mentions: null }]) {
      assert.deepEqual(await fake.emit(wireEvent({ ...raw, message: msg })), { acked: true });
    }
    assert.deepEqual(received, [["AB", []], ["AB", []]]);
  } finally {
    await channel.stop();
  }
});

test("C2-G6-duplicate-start-then-restart", async () => {
  const { fake, channel } = setup();
  await channel.start(async () => {});
  await assert.rejects(channel.start(async () => {}), e => e instanceof UserFacingError && e.code === "INTERNAL");
  await channel.stop();
  let delivered = false;
  await channel.start(async () => { delivered = true; });
  assert.deepEqual(await fake.emit(wireEvent(event())), { acked: true });
  assert.ok(delivered);
  assert.equal(fake.started, 2);
  await channel.stop();
});

test("C2-G7-reconnect-bounded-when-close-hangs", { timeout: 1500 }, async t => {
  t.mock.method(console, "warn", () => {});
  const { fake, channel } = setup();
  fake.deps.reconnectDelaysMs = [0];
  fake.closeResult = new Promise(() => {});
  await channel.start(async () => {});
  fake.onError!(new Error("terminal"));
  const deadline = performance.now() + 1450;
  while (fake.started === 1 && performance.now() < deadline) await delay(10);
  assert.equal(fake.started, 2);
  assert.equal(fake.closed, 1);
  fake.closeResult = undefined;
  await channel.stop();
});

test("C2-C4-G1-real-client-local-tcp-timeouts", { timeout: 3500 }, async t => {
  const warn = t.mock.method(console, "warn", () => {});
  const noProxy = process.env.no_proxy;
  process.env.no_proxy = "127.0.0.1";
  t.after(() => {
    if (noProxy === undefined) delete process.env.no_proxy;
    else process.env.no_proxy = noProxy;
  });
  const requests: string[] = [];
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.once("data", chunk => requests.push(chunk.toString().split("\r\n")[0]));
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const domain = `http://127.0.0.1:${address.port}`;
  const lark = await loadLark();
  class LocalClient extends lark.Client {
    constructor(options: ConstructorParameters<typeof lark.Client>[0]) {
      super({ ...options, domain, cache: { get: async () => "local-token", set: async () => true } });
    }
  }
  const fake = new FakeLark();
  const real = createFeishuDeps({ ...lark, Client: LocalClient }, 120);
  const channel = new FeishuChannel(credentials, { ...fake.deps, createClient: real.createClient });
  try {
    const before = performance.now();
    await channel.start(async () => {});
    assert.equal(channel.botOpenId(), null);
    assert.ok(warn.mock.calls.some(call => call.arguments[1] === "FEISHU_UNAVAILABLE"));
    assert.deepEqual(await channel.sendCard("group-1", {}, "id"), { kind: "unknown" });
    assert.ok(performance.now() - before < 2500);
    assert.equal(requests.length, 2);
    assert.match(requests[0], /^GET \/open-apis\/bot\/v3\/info /);
    assert.match(requests[1], /^POST \/open-apis\/im\/v1\/messages\?/);
  } finally {
    await channel.stop();
  }
});

function http(status: number, data: unknown, headers: object = {}) {
  return Object.assign(new Error("http"), { response: { status, data, headers } });
}
const cases = [
  ["0-message-id", { code: 0, data: { message_id: "out" } }, { kind: "sent", messageId: "out" }],
  ["0-missing-id", { code: 0, data: {} }, { kind: "unknown" }],
  ["230020", { code: 230020 }, { kind: "rate_limited", retryAfterMs: null }],
  ["99991400", http(400, { code: 99991400 }, { "x-ogw-ratelimit-reset": "3" }), { kind: "rate_limited", retryAfterMs: 3000 }],
  ["429-with-delay", http(429, {}, { "Retry-After": "2" }), { kind: "rate_limited", retryAfterMs: 2000 }],
  ["429-date", http(429, {}, { "retry-after": "Thu, 01 Jan 1970 00:00:10 GMT" }), { kind: "rate_limited", retryAfterMs: 9000 }],
  ["429-without-delay", http(429, { code: 99 }), { kind: "rate_limited", retryAfterMs: null }],
  ["other-business-code", { code: 42 }, { kind: "rejected", code: "FEISHU_42" }],
  ["other-http-business-code", http(403, { code: 42 }), { kind: "rejected", code: "FEISHU_42" }],
  ["timeout", Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }), { kind: "unknown" }],
  ["network-error", Object.assign(new Error("socket closed"), { code: "ECONNRESET" }), { kind: "unknown" }],
] as const;

for (const [name, response, expected] of cases) {
  test(`C4-send-${name}-M5`, async () => {
    const { fake, channel } = setup();
    fake.deps.now = () => 1000;
    fake.sendResults.push(response);
    assert.deepEqual(await channel.sendCard("chat", {}, "id"), expected);
  });
}

test("C5-programmable-send-sequence-records-every-attempt", async () => {
  const { fake, channel } = setup();
  fake.sendResults.push({ code: 230020 }, { code: 0, data: { message_id: "out" } });
  const attempt = () => channel.sendCard("chat", { body: [] }, "stable-id");
  assert.deepEqual(await attempt(), { kind: "rate_limited", retryAfterMs: null });
  assert.deepEqual(await attempt(), { kind: "sent", messageId: "out" });
  assert.deepEqual(fake.sent, Array(2).fill({ chatId: "chat", card: { body: [] }, uuid: "stable-id" }));
});
