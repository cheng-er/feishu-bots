import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createConnection, Server } from "node:net";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import * as lark from "@larksuiteoapi/node-sdk";
import { WebSocket } from "ws";
import { cardActionHandler } from "../../server/channel/feishu/card-action.ts";
import { normalizeEvent, normalizeMembership } from "../../server/channel/feishu/normalize.ts";
import { startFakeLark } from "./fake-lark-server.mjs";
import {
  buildBotAddedEvent,
  buildBotDeletedEvent,
  buildCardActionEvent,
  buildGroupTextEvent,
  createSyntheticCredentials,
  DEFAULT_SYNTHETIC_CREDENTIALS,
  SAMPLE_PNG_BYTES,
  sampleCard,
} from "./fixtures.mjs";
import {
  buildEventFrame,
  buildPongFrame,
  decodeAckFrame,
  decodeFrame,
  DEFAULT_CLIENT_CONFIG,
  encodeFrame,
  FRAME_METHOD,
  HEADER_KEY,
  headersToMap,
  MESSAGE_TYPE,
} from "./lark-frame.mjs";

const silentLogger = {
  error: () => {},
  warn: () => {},
  info: () => {},
  debug: () => {},
  trace: () => {},
};

function setupNoProxy(t) {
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
}

function makeClient(domain, cred = DEFAULT_SYNTHETIC_CREDENTIALS, cache = new lark.DefaultCache()) {
  return new lark.Client({
    appId: cred.appId,
    appSecret: cred.appSecret,
    domain,
    cache,
    loggerLevel: lark.LoggerLevel.error,
    logger: silentLogger,
  });
}

function makeWsClient(domain, cred = DEFAULT_SYNTHETIC_CREDENTIALS, callbacks = {}) {
  return new lark.WSClient({
    appId: cred.appId,
    appSecret: cred.appSecret,
    domain,
    autoReconnect: false,
    loggerLevel: lark.LoggerLevel.error,
    logger: silentLogger,
    ...callbacks,
  });
}

test("F8a-00 lark-frame protobuf roundtrip encodes and decodes pbbp2 control and data frames", () => {
  const pingBytes = encodeFrame({
    SeqID: 0,
    LogID: 0,
    service: 1,
    method: FRAME_METHOD.CONTROL,
    headers: [{ key: HEADER_KEY.TYPE, value: MESSAGE_TYPE.PING }],
  });
  const ping = decodeFrame(pingBytes);
  assert.equal(ping.SeqID, 0);
  assert.equal(ping.LogID, 0);
  assert.equal(ping.service, 1);
  assert.equal(ping.method, FRAME_METHOD.CONTROL);
  assert.deepEqual(headersToMap(ping.headers), { type: "ping" });

  const pong = buildPongFrame(ping, DEFAULT_CLIENT_CONFIG);
  const decodedPong = decodeFrame(encodeFrame(pong));
  assert.equal(decodedPong.method, FRAME_METHOD.CONTROL);
  assert.deepEqual(headersToMap(decodedPong.headers), { type: "pong" });
  assert.deepEqual(
    JSON.parse(Buffer.from(decodedPong.payload).toString("utf8")),
    DEFAULT_CLIENT_CONFIG,
  );

  const eventPayload = buildGroupTextEvent({ text: "ping frame test" });
  const eventFrame = buildEventFrame({
    seqId: 7,
    serviceId: 1,
    messageId: "msg-frame-7",
    traceId: "trace-frame-7",
    payloadObj: eventPayload,
  });
  const decodedEvent = decodeFrame(encodeFrame(eventFrame));
  assert.equal(decodedEvent.SeqID, 7);
  assert.equal(decodedEvent.LogID, 7);
  assert.equal(decodedEvent.method, FRAME_METHOD.DATA);
  assert.equal(decodedEvent.payloadEncoding, "utf-8");
  assert.equal(decodedEvent.payloadType, "json");
  assert.deepEqual(headersToMap(decodedEvent.headers), {
    type: "event",
    message_id: "msg-frame-7",
    sum: "1",
    seq: "0",
    trace_id: "trace-frame-7",
  });
  assert.deepEqual(JSON.parse(Buffer.from(decodedEvent.payload).toString("utf8")), eventPayload);

  const expectedToast = { toast: { type: "info", content: "acked" } };
  const ackBytes = encodeFrame({
    SeqID: 7,
    LogID: 7,
    service: 1,
    method: FRAME_METHOD.DATA,
    headers: [
      ...decodedEvent.headers,
      { key: HEADER_KEY.BIZ_RT, value: "-4" },
    ],
    payload: Buffer.from(
      JSON.stringify({
        code: 200,
        data: Buffer.from(JSON.stringify(expectedToast)).toString("base64"),
      }),
      "utf8",
    ),
  });
  const ack = decodeAckFrame(ackBytes);
  assert.equal(ack.seqId, 7);
  assert.equal(ack.messageId, "msg-frame-7");
  assert.equal(ack.traceId, "trace-frame-7");
  assert.equal(ack.bizRt, "-4");
  assert.equal(ack.code, 200);
  assert.deepEqual(ack.data, expectedToast);
});

async function assertStartRejects(options, expected) {
  let leakedServer;
  try {
    await assert.rejects(async () => {
      leakedServer = await startFakeLark(options);
    }, expected);
  } finally {
    if (leakedServer) await leakedServer.close();
  }
}

test("F8a-01a server listens only on 127.0.0.1 and rejects non-loopback host", async t => {
  await assertStartRejects({ host: "0.0.0.0" }, /127\.0\.0\.1/);
  await assertStartRejects({ host: "localhost" }, /127\.0\.0\.1/);
  await assertStartRejects({ credentials: { appId: "cli_0000000000000001", appSecret: "bad" } }, /Non-synthetic/i);

  const server = await startFakeLark();
  t.after(() => server.close());
  assert.match(server.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.match(server.wsUrlBase, /^ws:\/\/127\.0\.0\.1:\d+\/ws$/);
});

test("F8a-01b server rejects unregistered HTTP methods and paths with explicit 404", async t => {
  setupNoProxy(t);
  const server = await startFakeLark();
  t.after(() => server.close());

  const client = makeClient(server.origin);
  await assert.rejects(
    () => client.request({ method: "GET", url: "/open-apis/unknown/v1/probe" }),
    err => err?.response?.status === 404 && err?.response?.data?.code === 404,
  );

  const rawDelete = await fetch(`${server.origin}/open-apis/bot/v3/info`, { method: "DELETE" });
  assert.equal(rawDelete.status, 404);
  const body = await rawDelete.json();
  assert.equal(body.code, 404);
  assert.equal(body.msg, "unregistered_endpoint");

  const unregistered = server.getRequests().filter(r => !r.registered);
  assert.equal(unregistered.length, 2);
});

test("F8a-01c server rejects non-synthetic credentials and missing or invalid Bearer tokens", async t => {
  setupNoProxy(t);
  const synth = DEFAULT_SYNTHETIC_CREDENTIALS;
  const server = await startFakeLark({ credentials: synth });
  t.after(() => server.close());

  const badIdClient = makeClient(server.origin, {
    appId: "cli_1111111111111111",
    appSecret: synth.appSecret,
  });
  await assert.rejects(
    () => badIdClient.request({ method: "GET", url: "/open-apis/bot/v3/info" }),
    err => err?.response?.status === 400 && err?.response?.data?.code === 10014,
  );

  const wrongSec = ["bad", "secret", "value"].join("-");
  const badSecClient = makeClient(server.origin, {
    appId: DEFAULT_SYNTHETIC_CREDENTIALS.appId,
    appSecret: wrongSec,
  });
  await assert.rejects(
    () => badSecClient.request({ method: "GET", url: "/open-apis/bot/v3/info" }),
    err => err?.response?.status === 400 && err?.response?.data?.code === 10014,
  );

  const otherSynthClient = makeClient(
    server.origin,
    createSyntheticCredentials("00000002", "0002"),
  );
  await assert.rejects(
    () => otherSynthClient.request({ method: "GET", url: "/open-apis/bot/v3/info" }),
    err => err?.response?.status === 400 && err?.response?.data?.code === 10014,
  );

  const wsBadRes = await fetch(`${server.origin}/callback/ws/endpoint`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ AppID: "cli_1111111111111111", AppSecret: wrongSec }),
  });
  assert.equal(wsBadRes.status, 403);
  assert.equal((await wsBadRes.json()).code, 514);

  const missingAuthRes = await fetch(`${server.origin}/open-apis/bot/v3/info`);
  assert.equal(missingAuthRes.status, 401);
  assert.equal((await missingAuthRes.json()).code, 99991663);

  const badTok = ["invalid", "f8", "token", "9999"].join("_");
  const badAuthRes = await fetch(`${server.origin}/open-apis/bot/v3/info`, {
    headers: { Authorization: ["Bearer", badTok].join(" ") },
  });
  assert.equal(badAuthRes.status, 401);
  assert.equal((await badAuthRes.json()).code, 99991663);
});

test("F8a-01d closing server leaves zero sockets and timers and child process exits 0 naturally", async t => {
  setupNoProxy(t);
  const server = await startFakeLark();
  const client = makeClient(server.origin);
  await client.request({ method: "GET", url: "/open-apis/bot/v3/info" });

  let ready = false;
  const ws = makeWsClient(server.origin, DEFAULT_SYNTHETIC_CREDENTIALS, {
    onReady: () => {
      ready = true;
    },
  });
  await ws.start({
    eventDispatcher: new lark.EventDispatcher({ loggerLevel: lark.LoggerLevel.error, logger: silentLogger }),
  });
  await server.waitForWsOpen(5000);
  while (!ready) await delay(10);

  const beforeClose = server.activeResourceCounts();
  assert.ok(beforeClose.sockets >= 1);
  assert.equal(beforeClose.wsClients, 1);

  ws.close({ force: true });
  await server.close();
  // Calling close twice must be idempotent.
  await server.close();
  assert.deepEqual(server.activeResourceCounts(), { sockets: 0, wsClients: 0, waiters: 0 });

  // Verify in a separate Node process with no process.exit() that closing leaves 0 active handles/timers.
  const serverUrl = new URL("./fake-lark-server.mjs", import.meta.url).href;
  const fixturesUrl = new URL("./fixtures.mjs", import.meta.url).href;
  const script = [
    `import * as lark from "@larksuiteoapi/node-sdk";`,
    `import { startFakeLark } from ${JSON.stringify(serverUrl)};`,
    `import { DEFAULT_SYNTHETIC_CREDENTIALS, buildGroupTextEvent } from ${JSON.stringify(fixturesUrl)};`,
    `process.env.no_proxy = "127.0.0.1";`,
    `process.env.NO_PROXY = "127.0.0.1";`,
    `const server = await startFakeLark();`,
    `const client = new lark.Client({ ...DEFAULT_SYNTHETIC_CREDENTIALS, domain: server.origin, cache: new lark.DefaultCache(), loggerLevel: lark.LoggerLevel.error });`,
    `await client.request({ method: "GET", url: "/open-apis/bot/v3/info" });`,
    `let resolveReady; const ready = new Promise(r => { resolveReady = r; });`,
    `const dispatcher = new lark.EventDispatcher({ loggerLevel: lark.LoggerLevel.error }).register({ "im.message.receive_v1": async () => {} });`,
    `const ws = new lark.WSClient({ ...DEFAULT_SYNTHETIC_CREDENTIALS, domain: server.origin, autoReconnect: false, loggerLevel: lark.LoggerLevel.error, onReady: resolveReady });`,
    `await ws.start({ eventDispatcher: dispatcher });`,
    `await ready;`,
    `await server.emit(buildGroupTextEvent({ text: "clean exit" }));`,
    `ws.close({ force: true });`,
    `await server.close();`,
  ].join("\n");

  const cwd = fileURLToPath(new URL("../../", import.meta.url));
  const exit = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    let stdout = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`Child hung without exiting; stderr=${stderr}`));
    }, 8000);
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });

  assert.equal(exit.code, 0, `expected natural exit 0, got ${exit.code}: ${exit.stderr}`);
  assert.equal(exit.signal, null);
});

test("F8a-02 real Client with empty token cache fetches token, requests bot info, and redacts credentials in evidence", async t => {
  setupNoProxy(t);
  const server = await startFakeLark({
    credentials: DEFAULT_SYNTHETIC_CREDENTIALS,
    bot: { openId: "ou_bot_f8_info", appName: "F8 Smoke Bot" },
  });
  t.after(() => server.close());

  const cache = new lark.DefaultCache();
  const client = makeClient(server.origin, DEFAULT_SYNTHETIC_CREDENTIALS, cache);

  const info = await client.request({ method: "GET", url: "/open-apis/bot/v3/info" });
  assert.deepEqual(info, {
    code: 0,
    msg: "ok",
    bot: { open_id: "ou_bot_f8_info", app_name: "F8 Smoke Bot" },
  });

  const reqs = server.getRequests();
  assert.equal(reqs.length, 2);

  assert.equal(reqs[0].method, "POST");
  assert.equal(reqs[0].path, "/open-apis/auth/v3/tenant_access_token/internal");
  assert.equal(reqs[0].body.app_id, DEFAULT_SYNTHETIC_CREDENTIALS.appId);
  assert.equal(reqs[0].body.app_secret, "[REDACTED]");
  assert.equal(reqs[0].responseStatus, 200);
  assert.ok(typeof reqs[0].responseSummary.tokenFingerprint === "string");
  assert.equal(reqs[0].responseSummary.tokenFingerprint.length, 12);

  assert.equal(reqs[1].method, "GET");
  assert.equal(reqs[1].path, "/open-apis/bot/v3/info");
  assert.deepEqual(reqs[1].query, {});
  assert.deepEqual(reqs[1].auth, {
    present: true,
    scheme: "Bearer",
    valid: true,
    tokenFingerprint: reqs[0].responseSummary.tokenFingerprint,
  });

  // Second request reuses cached token without hitting token endpoint again.
  await client.request({ method: "GET", url: "/open-apis/bot/v3/info" });
  assert.equal(server.getRequests().length, 3);

  const serializedSnapshot = JSON.stringify(server.snapshot());
  assert.equal(serializedSnapshot.includes(DEFAULT_SYNTHETIC_CREDENTIALS.appSecret), false);
  assert.equal(serializedSnapshot.includes("t-f8-"), false);
  assert.equal(/\bBearer\s+[A-Za-z0-9_.~+/=-]{12,}/i.test(serializedSnapshot), false);
});

test("F8a-03a real Client OpenAPI covers chat name, send/patch card, image multipart, and CardKit create/update/settings/content", async t => {
  setupNoProxy(t);
  const server = await startFakeLark({
    chats: {
      oc_f8_existing: { name: "F8 Existing Group" },
    },
  });
  t.after(() => server.close());

  const client = makeClient(server.origin);

  const chatRes = await client.im.v1.chat.get({ path: { chat_id: "oc_f8_existing" } });
  assert.deepEqual(chatRes, { code: 0, msg: "ok", data: { chat_id: "oc_f8_existing", name: "F8 Existing Group" } });

  const initialCard = sampleCard("Initial Title", "Initial body");
  const sendRes = await client.im.v1.message.create({
    params: { receive_id_type: "chat_id" },
    data: {
      receive_id: "oc_f8_existing",
      msg_type: "interactive",
      content: JSON.stringify(initialCard),
      uuid: "uuid-msg-1",
    },
  });
  assert.equal(sendRes.code, 0);
  const sentMessageId = sendRes.data.message_id;
  assert.match(sentMessageId, /^om_f8_\d+$/);

  const patchedCard = sampleCard("Patched Title", "Updated body");
  const patchRes = await client.im.v1.message.patch({
    path: { message_id: sentMessageId },
    data: { content: JSON.stringify(patchedCard) },
  });
  assert.equal(patchRes.code, 0);

  const uploadRes = await client.im.v1.image.create({
    data: { image_type: "message", image: Buffer.from(SAMPLE_PNG_BYTES) },
  });
  assert.match(uploadRes.image_key, /^img_f8_\d+$/);
  const uploads = server.getUploads();
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].imageType, "message");
  assert.deepEqual(uploads[0].bytes, SAMPLE_PNG_BYTES);

  const streamCard = sampleCard("Stream Card", "");
  const createEntityRes = await client.cardkit.v1.card.create({
    data: { type: "card_json", data: JSON.stringify(streamCard) },
  });
  assert.equal(createEntityRes.code, 0);
  const cardId = createEntityRes.data.card_id;
  assert.match(cardId, /^card_f8_\d+$/);

  const sendRefRes = await client.im.v1.message.create({
    params: { receive_id_type: "chat_id" },
    data: {
      receive_id: "oc_f8_existing",
      msg_type: "interactive",
      content: JSON.stringify({ type: "card", data: { card_id: cardId } }),
      uuid: "uuid-stream-1",
    },
  });
  assert.equal(sendRefRes.code, 0);
  const streamMessageId = sendRefRes.data.message_id;

  const contentRes = await client.cardkit.v1.cardElement.content({
    path: { card_id: cardId, element_id: "body" },
    data: { content: "Streaming delta 1", sequence: 1 },
  });
  assert.equal(contentRes.code, 0);

  const settingsRes = await client.cardkit.v1.card.settings({
    path: { card_id: cardId },
    data: { settings: JSON.stringify({ config: { streaming_mode: false } }), sequence: 2 },
  });
  assert.equal(settingsRes.code, 0);

  const finalCard = sampleCard("Stream Done", "Final");
  const updateRes = await client.cardkit.v1.card.update({
    path: { card_id: cardId },
    data: { card: { type: "card_json", data: JSON.stringify(finalCard) }, sequence: 3 },
  });
  assert.equal(updateRes.code, 0);

  const byChat = server.getByChatId("oc_f8_existing");
  assert.equal(byChat.messages.length, 2);
  assert.equal(byChat.patches.length, 1);
  assert.equal(byChat.cardkitOps.length, 4);

  const byMsg = server.getByMessageId(sentMessageId);
  assert.equal(byMsg.chatId, "oc_f8_existing");
  assert.equal(byMsg.patches.length, 1);
  assert.deepEqual(byMsg.patches[0].card, patchedCard);

  const byCard = server.getByCardId(cardId);
  assert.deepEqual(byCard.messageIds, [streamMessageId]);
  assert.deepEqual(byCard.chatIds, ["oc_f8_existing"]);
  assert.deepEqual(byCard.ops.map(op => op.op), ["create", "content", "settings", "update"]);
  assert.equal(byCard.ops[0].elementId, null);
  assert.equal(byCard.ops[0].sequence, null);
  assert.deepEqual(byCard.ops[0].card, streamCard);
  assert.equal(byCard.ops[1].elementId, "body");
  assert.equal(byCard.ops[1].sequence, 1);
  assert.equal(byCard.ops[1].content, "Streaming delta 1");
  assert.equal(byCard.ops[2].elementId, null);
  assert.equal(byCard.ops[2].sequence, 2);
  assert.deepEqual(byCard.ops[2].settings, { config: { streaming_mode: false } });
  assert.equal(byCard.ops[2].streamingMode, false);
  assert.equal(byCard.ops[3].elementId, null);
  assert.equal(byCard.ops[3].sequence, 3);
  assert.deepEqual(byCard.ops[3].card, finalCard);

  const sendReq = server.getRequests().find(r => r.path === "/open-apis/im/v1/messages" && r.body.uuid === "uuid-msg-1");
  assert.deepEqual(sendReq.query, { receive_id_type: "chat_id" });
});

test("F8a-03b real Client createChat and chatMembers.get verify query params, pagination, ordering, and unknown endpoint failure", async t => {
  setupNoProxy(t);
  const server = await startFakeLark();
  t.after(() => server.close());

  const client = makeClient(server.origin);
  const groupUuid = "11111111-1111-4111-8111-111111111111";

  const createRes = await client.im.v1.chat.create({
    params: { user_id_type: "open_id", uuid: groupUuid },
    data: {
      name: "F8 Bound Agent Chat",
      user_id_list: ["ou_owner_f8_1", "ou_other_f8_2"],
      chat_mode: "group",
      chat_type: "private",
      group_message_type: "chat",
    },
  });
  assert.equal(createRes.code, 0);
  const chatId = createRes.data.chat_id;
  assert.match(chatId, /^oc_f8_\d+$/);
  assert.equal(createRes.data.external, false);

  const page1 = await client.im.v1.chatMembers.get({
    path: { chat_id: chatId },
    params: { member_id_type: "open_id", page_size: 1 },
  });
  assert.equal(page1.code, 0);
  assert.equal(page1.data.has_more, true);
  assert.ok(page1.data.page_token);
  assert.deepEqual(page1.data.items.map(i => i.member_id), ["ou_owner_f8_1"]);

  const page2 = await client.im.v1.chatMembers.get({
    path: { chat_id: chatId },
    params: { member_id_type: "open_id", page_size: 1, page_token: page1.data.page_token },
  });
  assert.equal(page2.code, 0);
  assert.equal(page2.data.has_more, false);
  assert.deepEqual(page2.data.items.map(i => i.member_id), ["ou_other_f8_2"]);

  const reqs = server.getRequests().filter(r => r.path.startsWith("/open-apis/im/v1/chats"));
  assert.equal(reqs.length, 3);
  assert.ok(reqs[0].seq < reqs[1].seq && reqs[1].seq < reqs[2].seq);
  assert.equal(reqs[0].method, "POST");
  assert.deepEqual(reqs[0].query, { user_id_type: "open_id", uuid: groupUuid });
  assert.equal(reqs[1].method, "GET");
  assert.equal(reqs[1].path, `/open-apis/im/v1/chats/${chatId}/members`);
  assert.deepEqual(reqs[1].query, { member_id_type: "open_id", page_size: "1" });
  assert.equal(reqs[2].method, "GET");
  assert.deepEqual(reqs[2].query, { member_id_type: "open_id", page_size: "1", page_token: page1.data.page_token });

  await assert.rejects(
    () => client.im.v1.chat.delete({ path: { chat_id: chatId } }),
    err => err?.response?.status === 404 && err?.response?.data?.code === 404,
  );
});

test("F8a-03c waitForRequest resolves existing and async matches and rejects past deadline", async t => {
  setupNoProxy(t);
  const server = await startFakeLark();
  t.after(() => server.close());

  const client = makeClient(server.origin);
  await client.request({ method: "GET", url: "/open-apis/bot/v3/info" });

  const existing = await server.waitForRequest(
    r => r.method === "GET" && r.path === "/open-apis/bot/v3/info",
    1000,
  );
  assert.equal(existing.path, "/open-apis/bot/v3/info");

  const pending = server.waitForRequest(
    r => r.method === "POST" && r.path === "/open-apis/im/v1/messages",
    2000,
  );
  setTimeout(() => {
    void client.im.v1.message.create({
      params: { receive_id_type: "chat_id" },
      data: { receive_id: "oc_async", msg_type: "interactive", content: JSON.stringify(sampleCard()), uuid: "u-async" },
    });
  }, 25);
  const matched = await pending;
  assert.equal(matched.body.uuid, "u-async");

  await assert.rejects(
    () => server.waitForRequest(r => r.path === "/open-apis/never/happens", 40),
    /deadline/i,
  );
});

test("F8a-04 real WSClient discovers endpoint, upgrades local WS, triggers onReady, exchanges ping/pong, and observes WS close", async t => {
  setupNoProxy(t);
  const server = await startFakeLark({
    credentials: DEFAULT_SYNTHETIC_CREDENTIALS,
    clientConfig: { PingInterval: 9, ReconnectCount: 1, ReconnectInterval: 1, ReconnectNonce: 0 },
  });
  t.after(() => server.close());

  let readyCount = 0;
  let resolveReady;
  const readyPromise = new Promise(resolve => { resolveReady = resolve; });

  const traceLogs = [];
  const traceLogger = {
    ...silentLogger,
    trace: msg => {
      traceLogs.push(Array.isArray(msg) ? msg.join(" ") : String(msg));
    },
  };

  const ws = makeWsClient(server.origin, DEFAULT_SYNTHETIC_CREDENTIALS, {
    loggerLevel: lark.LoggerLevel.trace,
    logger: traceLogger,
    onReady: () => {
      readyCount++;
      resolveReady();
    },
  });
  t.after(() => ws.close({ force: true }));

  const dispatcher = new lark.EventDispatcher({ loggerLevel: lark.LoggerLevel.error, logger: silentLogger });
  await ws.start({ eventDispatcher: dispatcher });

  await server.waitForWsOpen(5000);
  await readyPromise;
  assert.equal(readyCount, 1);

  const discoveryReq = await server.waitForRequest(
    r => r.method === "POST" && r.path === "/callback/ws/endpoint",
    2000,
  );
  assert.equal(discoveryReq.body.AppID, DEFAULT_SYNTHETIC_CREDENTIALS.appId);
  assert.equal(discoveryReq.body.AppSecret, "[REDACTED]");
  assert.match(discoveryReq.responseSummary.wsUrl, /^ws:\/\/127\.0\.0\.1:\d+\/ws\?.*ticket=\[REDACTED\]/);

  const pings = await server.waitForPing(1, 3000);
  assert.equal(pings.length, 1);
  assert.equal(pings[0].type, "ping");
  assert.equal(pings[0].service, 1);
  assert.equal(server.snapshot().pongs.length, 1);

  const pongDeadline = Date.now() + 3000;
  while (
    Date.now() < pongDeadline &&
    (!traceLogs.some(line => line.includes("receive pong")) ||
      !traceLogs.some(line => line.includes("update wsConfig with pong data")))
  ) {
    await delay(10);
  }
  assert.ok(traceLogs.some(line => line.includes("receive pong")), "SDK WSClient must receive wire pong frame");
  assert.ok(
    traceLogs.some(line => line.includes("update wsConfig with pong data")),
    "SDK WSClient must apply ClientConfig from wire pong frame",
  );
  assert.equal(ws.wsConfig.getWS("pingInterval"), 9000);

  ws.close({ force: true });
  const closeInfo = await server.waitForWsClose(3000);
  assert.ok(closeInfo.closedAt);
  assert.equal(server.snapshot().ws.openCount, 1);
  assert.equal(server.snapshot().ws.closeCount, 1);
});

test("F8a-05 real WSClient and EventDispatcher deliver group text, bot added, and bot deleted with per-frame event ID ACK matching", async t => {
  setupNoProxy(t);
  const server = await startFakeLark({ credentials: DEFAULT_SYNTHETIC_CREDENTIALS });
  t.after(() => server.close());

  const seenText = [];
  const seenAdded = [];
  const seenDeleted = [];

  const dispatcher = new lark.EventDispatcher({ loggerLevel: lark.LoggerLevel.error, logger: silentLogger }).register({
    "im.message.receive_v1": async raw => {
      seenText.push(raw);
      const normalized = normalizeEvent(raw, "ou_bot_f8");
      assert.ok(normalized);
    },
    "im.chat.member.bot.added_v1": async raw => {
      seenAdded.push(raw);
      const normalized = normalizeMembership(raw);
      assert.equal(normalized?.kind, "bot_added");
    },
    "im.chat.member.bot.deleted_v1": async raw => {
      seenDeleted.push(raw);
      const normalized = normalizeMembership(raw);
      assert.equal(normalized?.kind, "bot_removed");
    },
  });

  let resolveReady;
  const readyPromise = new Promise(resolve => { resolveReady = resolve; });
  const ws = makeWsClient(server.origin, DEFAULT_SYNTHETIC_CREDENTIALS, { onReady: resolveReady });
  t.after(() => ws.close({ force: true }));
  await ws.start({ eventDispatcher: dispatcher });
  await readyPromise;

  const textEvt = buildGroupTextEvent({
    eventId: "evt_f8_txt_101",
    messageId: "om_in_f8_101",
    chatId: "oc_f8_grp_101",
    text: "hello fake lark",
  });
  const addedEvt = buildBotAddedEvent({
    eventId: "evt_f8_add_102",
    chatId: "oc_f8_grp_101",
  });
  const deletedEvt = buildBotDeletedEvent({
    eventId: "evt_f8_del_103",
    chatId: "oc_f8_grp_101",
  });

  const [ack1, ack2, ack3] = await Promise.all([
    server.emit(textEvt),
    server.emit(addedEvt),
    server.emit(deletedEvt),
  ]);

  assert.equal(ack1.ok, true);
  assert.equal(ack1.code, 200);
  assert.equal(ack1.eventId, "evt_f8_txt_101");

  assert.equal(ack2.ok, true);
  assert.equal(ack2.code, 200);
  assert.equal(ack2.eventId, "evt_f8_add_102");

  assert.equal(ack3.ok, true);
  assert.equal(ack3.code, 200);
  assert.equal(ack3.eventId, "evt_f8_del_103");

  assert.notEqual(ack1.seqId, ack2.seqId);
  assert.notEqual(ack2.seqId, ack3.seqId);
  assert.notEqual(ack1.messageId, ack2.messageId);
  assert.notEqual(ack2.messageId, ack3.messageId);

  assert.equal(seenText.length, 1);
  assert.equal(seenText[0].event_id, "evt_f8_txt_101");
  assert.equal(seenText[0].message.message_id, "om_in_f8_101");

  assert.equal(seenAdded.length, 1);
  assert.equal(seenAdded[0].event_id, "evt_f8_add_102");
  assert.equal(seenAdded[0].chat_id, "oc_f8_grp_101");

  assert.equal(seenDeleted.length, 1);
  assert.equal(seenDeleted[0].event_id, "evt_f8_del_103");
  assert.equal(seenDeleted[0].chat_id, "oc_f8_grp_101");

  const byChat = server.getByChatId("oc_f8_grp_101");
  assert.equal(byChat.events.length, 3);
  assert.equal(byChat.acks.length, 3);

  // Also check handler throw yields ACK code 500 for that specific frame.
  dispatcher.register({
    "im.message.receive_v1": async () => {
      throw new Error("handler fail");
    },
  });
  const failedAck = await server.emit(buildGroupTextEvent({
    eventId: "evt_f8_txt_fail",
    messageId: "om_in_f8_fail",
    chatId: "oc_f8_grp_101",
  }));
  assert.equal(failedAck.ok, false);
  assert.equal(failedAck.code, 500);
  assert.equal(failedAck.eventId, "evt_f8_txt_fail");
});

test("F8a-06a card.action.trigger via type=event invokes handler and decodes base64 ACK payload", async t => {
  setupNoProxy(t);
  const server = await startFakeLark({ credentials: DEFAULT_SYNTHETIC_CREDENTIALS });
  t.after(() => server.close());

  const expectedCardResp = {
    toast: { type: "info", content: "Allowed in F8" },
    card: {
      type: "raw",
      data: { schema: "2.0", body: { elements: [{ tag: "markdown", content: "Answering..." }] } },
    },
  };
  const seenActions = [];

  const dispatcher = new lark.EventDispatcher({ loggerLevel: lark.LoggerLevel.error, logger: silentLogger }).register({
    "card.action.trigger": cardActionHandler(async action => {
      seenActions.push(action);
      return expectedCardResp;
    }),
  });

  let resolveReady;
  const readyPromise = new Promise(resolve => { resolveReady = resolve; });
  const ws = makeWsClient(server.origin, DEFAULT_SYNTHETIC_CREDENTIALS, { onReady: resolveReady });
  t.after(() => ws.close({ force: true }));
  await ws.start({ eventDispatcher: dispatcher });
  await readyPromise;

  const actionValue = { fb: 1, a: "ap_f8_42", n: "nonce_f8_42", c: "allow" };
  const cardEvent = buildCardActionEvent({
    eventId: "evt_f8_card_42",
    operatorOpenId: "ou_owner_f8_42",
    chatId: "oc_f8_card_chat",
    messageId: "om_f8_card_msg",
    value: actionValue,
  });

  const ack = await server.emit(cardEvent);
  assert.equal(ack.ok, true);
  assert.equal(ack.code, 200);
  assert.equal(ack.eventType, "card.action.trigger");
  assert.equal(ack.eventId, "evt_f8_card_42");
  assert.equal(ack.dataBase64, Buffer.from(JSON.stringify(expectedCardResp), "utf8").toString("base64"));
  assert.deepEqual(ack.data, expectedCardResp);

  assert.deepEqual(seenActions, [
    {
      operatorOpenId: "ou_owner_f8_42",
      chatId: "oc_f8_card_chat",
      messageId: "om_f8_card_msg",
      value: actionValue,
    },
  ]);

  const byMsg = server.getByMessageId("om_f8_card_msg");
  assert.equal(byMsg.cardActions.length, 1);
  assert.equal(byMsg.acks.length, 1);
  assert.deepEqual(byMsg.acks[0].data, expectedCardResp);
});

test("F8a-06b server rejects proxy-style and external-host requests locally with zero outbound forwarding", async t => {
  setupNoProxy(t);
  let externalHitCount = 0;
  const externalTrap = createServer((_req, res) => {
    externalHitCount++;
    res.writeHead(200);
    res.end("should never be hit");
  });
  await new Promise(resolve => externalTrap.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => externalTrap.close(() => resolve())));
  const trapAddr = externalTrap.address();
  const trapTarget = `http://127.0.0.1:${trapAddr.port}/open-apis/bot/v3/info`;

  const server = await startFakeLark();
  t.after(() => server.close());

  // Send an HTTP proxy-style absolute-URI request directly to the fake server socket via raw HTTP.
  const proxyResult = await new Promise((resolve, reject) => {
    const sock = createConnection({ host: "127.0.0.1", port: server.port }, () => {
      sock.write(`GET ${trapTarget} HTTP/1.1\r\nHost: 127.0.0.1:${trapAddr.port}\r\nConnection: close\r\n\r\n`);
    });
    let raw = "";
    sock.on("data", chunk => { raw += chunk.toString("utf8"); });
    sock.on("end", () => resolve(raw));
    sock.on("error", reject);
  });

  assert.match(proxyResult, /^HTTP\/1\.1 400 /);
  assert.match(proxyResult, /outbound_forwarding_disabled/);
  assert.equal(externalHitCount, 0);

  // Also reject requests targeting external Host header.
  const externalHostResult = await new Promise((resolve, reject) => {
    const sock = createConnection({ host: "127.0.0.1", port: server.port }, () => {
      sock.write("GET /open-apis/bot/v3/info HTTP/1.1\r\nHost: open.feishu.cn\r\nConnection: close\r\n\r\n");
    });
    let raw = "";
    sock.on("data", chunk => { raw += chunk.toString("utf8"); });
    sock.on("end", () => resolve(raw));
    sock.on("error", reject);
  });
  assert.match(externalHostResult, /^HTTP\/1\.1 400 /);
  assert.match(externalHostResult, /outbound_forwarding_disabled/);
  assert.equal(externalHitCount, 0);

  // Also reject proxy-style POST carrying synthetic secret without exposing it in observations.
  const synth = DEFAULT_SYNTHETIC_CREDENTIALS;
  const proxySecretPayload = JSON.stringify({ app_id: synth.appId, app_secret: synth.appSecret });
  const proxyPostResult = await new Promise((resolve, reject) => {
    const sock = createConnection({ host: "127.0.0.1", port: server.port }, () => {
      sock.write(
        `POST http://127.0.0.1:${trapAddr.port}/open-apis/auth/v3/tenant_access_token/internal HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${trapAddr.port}\r\n` +
        `Content-Type: application/json\r\n` +
        `Content-Length: ${Buffer.byteLength(proxySecretPayload)}\r\n` +
        `Connection: close\r\n\r\n` +
        proxySecretPayload,
      );
    });
    let raw = "";
    sock.on("data", chunk => { raw += chunk.toString("utf8"); });
    sock.on("end", () => resolve(raw));
    sock.on("error", reject);
  });
  assert.match(proxyPostResult, /^HTTP\/1\.1 400 /);
  assert.equal(externalHitCount, 0);
  assert.equal(JSON.stringify(server.getRequests()).includes(synth.appSecret), false);
  assert.equal(JSON.stringify(server.snapshot()).includes(synth.appSecret), false);
});

function assertLoopbackListenHosts(listenHosts) {
  assert.ok(listenHosts.length >= 1, "Expected at least one listen call");
  for (const host of listenHosts) {
    assert.equal(host, "127.0.0.1");
  }
}

test("F8a-07 I1 listen call and bound socket address strictly target 127.0.0.1", async t => {
  const listenCalls = [];
  const origListen = Server.prototype.listen;
  Server.prototype.listen = function (...args) {
    let hostArg;
    if (typeof args[0] === "object" && args[0] !== null) {
      hostArg = args[0].host;
    } else if (typeof args[1] === "string") {
      hostArg = args[1];
    }
    listenCalls.push(hostArg);
    return origListen.apply(this, args);
  };
  t.after(() => {
    Server.prototype.listen = origListen;
  });

  let server;
  try {
    server = await startFakeLark();
  } finally {
    Server.prototype.listen = origListen;
  }
  t.after(() => server.close());

  assertLoopbackListenHosts(listenCalls);
  assert.equal(server.boundAddress, "127.0.0.1");
});

test("F8a-08 I2 synthetic secret prefix is enforced before fault injection overrides", async t => {
  setupNoProxy(t);
  const synth = DEFAULT_SYNTHETIC_CREDENTIALS;
  const badSec = ["no", "prefix", "secret"].join("-");

  // Start-time pinned credentials with valid appId and non-prefixed secret must reject.
  await assertStartRejects({ credentials: { appId: synth.appId, appSecret: badSec } }, /Non-synthetic/i);

  // Unpinned server: default rejection and override bypass prevention.
  const server = await startFakeLark();
  t.after(() => server.close());

  const tokRes1 = await fetch(`${server.origin}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ app_id: synth.appId, app_secret: badSec }),
  });
  assert.equal(tokRes1.status, 400);
  assert.equal((await tokRes1.json()).code, 10014);

  const wsRes1 = await fetch(`${server.origin}/callback/ws/endpoint`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ AppID: synth.appId, AppSecret: badSec }),
  });
  assert.equal(wsRes1.status, 403);
  assert.equal((await wsRes1.json()).code, 514);

  // Queue fault injection overrides on token, ws discovery, and bot info.
  server.queueResponse("POST /open-apis/auth/v3/tenant_access_token/internal", {
    status: 200,
    body: { code: 0, msg: "injected_after_auth", tenant_access_token: "t-f8-injected001", expire: 60 },
  });
  server.queueResponse("POST /callback/ws/endpoint", {
    status: 200,
    body: { code: 0, msg: "injected_ws_after_auth", data: { URL: `${server.wsUrlBase}?f8=1`, ClientConfig: DEFAULT_CLIENT_CONFIG } },
  });
  server.queueResponse("GET /open-apis/bot/v3/info", {
    status: 200,
    body: { code: 0, bot: { open_id: "ou_override", app_name: "Injected" } },
  });

  // Invalid credentials MUST still fail and NOT consume the queued overrides.
  const tokRes2 = await fetch(`${server.origin}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ app_id: synth.appId, app_secret: badSec }),
  });
  assert.equal(tokRes2.status, 400);
  assert.equal((await tokRes2.json()).code, 10014);

  const wsRes2 = await fetch(`${server.origin}/callback/ws/endpoint`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ AppID: synth.appId, AppSecret: badSec }),
  });
  assert.equal(wsRes2.status, 403);
  assert.equal((await wsRes2.json()).code, 514);

  const infoUnauth = await fetch(`${server.origin}/open-apis/bot/v3/info`);
  assert.equal(infoUnauth.status, 401);
  assert.equal((await infoUnauth.json()).code, 99991663);

  // Valid credentials DO reach and consume the queued overrides.
  const tokValid = await fetch(`${server.origin}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ app_id: synth.appId, app_secret: synth.appSecret }),
  });
  assert.equal(tokValid.status, 200);
  const tokValidJson = await tokValid.json();
  assert.equal(tokValidJson.msg, "injected_after_auth");

  const wsValid = await fetch(`${server.origin}/callback/ws/endpoint`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ AppID: synth.appId, AppSecret: synth.appSecret }),
  });
  assert.equal(wsValid.status, 200);
  assert.equal((await wsValid.json()).msg, "injected_ws_after_auth");
});

test("F8a-09 I3 rejects malformed Bearer auth headers with issued token", async t => {
  setupNoProxy(t);
  const synth = DEFAULT_SYNTHETIC_CREDENTIALS;
  const server = await startFakeLark({ credentials: synth });
  t.after(() => server.close());

  const tokRes = await fetch(`${server.origin}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ app_id: synth.appId, app_secret: synth.appSecret }),
  });
  assert.equal(tokRes.status, 200);
  const tok = (await tokRes.json()).tenant_access_token;

  const okRes = await fetch(`${server.origin}/open-apis/bot/v3/info`, {
    headers: { Authorization: ["Bearer", tok].join(" ") },
  });
  assert.equal(okRes.status, 200);

  const malformedHeaders = [
    ["Bearer", tok, "extra"].join(" "),
    ["Bearer", "", tok].join(" "),
    ["Basic", tok].join(" "),
    tok,
    "Bearer",
  ];
  for (const authValue of malformedHeaders) {
    const res = await fetch(`${server.origin}/open-apis/bot/v3/info`, {
      headers: { Authorization: authValue },
    });
    assert.equal(res.status, 401);
    assert.equal((await res.json()).code, 99991663);
  }

  const reqJson = JSON.stringify(server.getRequests());
  const snapJson = JSON.stringify(server.snapshot());
  assert.equal(reqJson.includes(tok), false);
  assert.equal(snapJson.includes(tok), false);
});

test("F8a-10 I4 redacts secrets and tokens across proxy rejections, non-JSON bodies, and unknown endpoints", async t => {
  setupNoProxy(t);
  const synth = DEFAULT_SYNTHETIC_CREDENTIALS;
  const sec = synth.appSecret;
  const server = await startFakeLark({ credentials: synth });
  t.after(() => server.close());

  const tokRes = await fetch(`${server.origin}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ app_id: synth.appId, app_secret: sec }),
  });
  const tok = (await tokRes.json()).tenant_access_token;

  // 1. Absolute-URI proxy request with non-JSON body containing raw secret & token.
  const rawBody = `app_id=${synth.appId}&app_secret=${sec}&tok=${tok}`;
  const absRes = await new Promise((resolve, reject) => {
    const sock = createConnection({ host: "127.0.0.1", port: server.port }, () => {
      sock.write(
        `POST http://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal HTTP/1.1\r\n` +
        `Host: open.feishu.cn\r\n` +
        `Authorization: Bearer ${tok}\r\n` +
        `Content-Type: text/plain\r\n` +
        `Content-Length: ${Buffer.byteLength(rawBody)}\r\n` +
        `Connection: close\r\n\r\n` +
        rawBody,
      );
    });
    let out = "";
    sock.on("data", c => { out += c.toString("utf8"); });
    sock.on("end", () => resolve(out));
    sock.on("error", reject);
  });
  assert.match(absRes, /^HTTP\/1\.1 400 /);

  // 2. Unknown endpoint with secret in query string and JSON body.
  const unkRes = await fetch(`${server.origin}/open-apis/unknown/v1/echo?secret=${encodeURIComponent(sec)}`, {
    method: "POST",
    headers: { "content-type": "application/json", Authorization: ["Bearer", tok].join(" ") },
    body: JSON.stringify({ app_secret: sec, raw: sec, token: tok }),
  });
  assert.equal(unkRes.status, 404);

  const reqJson = JSON.stringify(server.getRequests());
  const snapJson = JSON.stringify(server.snapshot());
  assert.equal(reqJson.includes(sec), false);
  assert.equal(snapJson.includes(sec), false);
  assert.equal(reqJson.includes(tok), false);
  assert.equal(snapJson.includes(tok), false);
});

async function connectRawWs(server, cred = DEFAULT_SYNTHETIC_CREDENTIALS) {
  const res = await fetch(`${server.origin}/callback/ws/endpoint`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ AppID: cred.appId, AppSecret: cred.appSecret }),
  });
  assert.equal(res.status, 200);
  const json = await res.json();
  const ws = new WebSocket(json.data.URL);
  await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  return ws;
}

test("F8a-11a I5 rejects cross-connection ACK spoofing and resolves only from target connection", async t => {
  setupNoProxy(t);
  const server = await startFakeLark({ credentials: DEFAULT_SYNTHETIC_CREDENTIALS });
  t.after(() => server.close());

  const ws1 = await connectRawWs(server);
  t.after(() => ws1.terminate());
  const ws2 = await connectRawWs(server);
  t.after(() => ws2.terminate());
  await server.waitForWsOpen(3000, 2);

  // Case 1: event sent to ws1, ACK sent ONLY by ws2 -> emit must time out.
  ws1.once("message", raw => {
    const frame = decodeFrame(raw);
    const ackFrame = {
      ...frame,
      headers: [...frame.headers, { key: HEADER_KEY.BIZ_RT, value: "0" }],
      payload: Buffer.from(JSON.stringify({ code: 200 }), "utf8"),
    };
    ws2.send(encodeFrame(ackFrame));
  });
  await assert.rejects(
    () => server.emit(buildGroupTextEvent({ eventId: "evt_cross_1" }), { connectionIndex: 0, timeoutMs: 250 }),
    /Timed out/i,
  );

  // Case 2: ws2 sends spoofed ACK first, then ws1 sends real ACK -> must resolve from ws1 (connectionId=1).
  ws1.once("message", raw => {
    const frame = decodeFrame(raw);
    const ackFrame = {
      ...frame,
      headers: [...frame.headers, { key: HEADER_KEY.BIZ_RT, value: "0" }],
      payload: Buffer.from(JSON.stringify({ code: 200 }), "utf8"),
    };
    const encoded = encodeFrame(ackFrame);
    ws2.send(encoded);
    setTimeout(() => {
      if (ws1.readyState === WebSocket.OPEN) ws1.send(encoded);
    }, 30);
  });
  const ack = await server.emit(buildGroupTextEvent({ eventId: "evt_cross_2" }), { connectionIndex: 0, timeoutMs: 1000 });
  assert.equal(ack.connectionId, 1);
  assert.equal(ack.matched, true);
  assert.equal(ack.eventId, "evt_cross_2");
});

test("F8a-11b I5 rejects same-connection ACK with mismatched message_id", async t => {
  setupNoProxy(t);
  const server = await startFakeLark({ credentials: DEFAULT_SYNTHETIC_CREDENTIALS });
  t.after(() => server.close());

  const ws = await connectRawWs(server);
  t.after(() => ws.terminate());
  await server.waitForWsOpen(3000, 1);

  // Case 1: same connection returns same SeqID but wrong message_id -> emit must reject.
  ws.once("message", raw => {
    const frame = decodeFrame(raw);
    const wrongHeaders = frame.headers.map(h =>
      h.key === HEADER_KEY.MESSAGE_ID ? { key: HEADER_KEY.MESSAGE_ID, value: "wrong_msg_id" } : h,
    );
    ws.send(encodeFrame({
      ...frame,
      headers: [...wrongHeaders, { key: HEADER_KEY.BIZ_RT, value: "0" }],
      payload: Buffer.from(JSON.stringify({ code: 200 }), "utf8"),
    }));
  });
  await assert.rejects(
    () => server.emit(buildGroupTextEvent({ eventId: "evt_bad_msgid_1" }), { timeoutMs: 250 }),
    /Timed out/i,
  );
  const unmatched = server.snapshot().acks.find(a => a.messageId === "wrong_msg_id");
  assert.equal(unmatched?.matched, false);
  assert.equal(unmatched?.eventId, null);

  // Case 2: wrong message_id first, then real message_id -> resolves only on real message_id.
  ws.once("message", raw => {
    const frame = decodeFrame(raw);
    const wrongHeaders = frame.headers.map(h =>
      h.key === HEADER_KEY.MESSAGE_ID ? { key: HEADER_KEY.MESSAGE_ID, value: "wrong_msg_id_2" } : h,
    );
    ws.send(encodeFrame({
      ...frame,
      headers: [...wrongHeaders, { key: HEADER_KEY.BIZ_RT, value: "0" }],
      payload: Buffer.from(JSON.stringify({ code: 200 }), "utf8"),
    }));
    setTimeout(() => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(encodeFrame({
          ...frame,
          headers: [...frame.headers, { key: HEADER_KEY.BIZ_RT, value: "0" }],
          payload: Buffer.from(JSON.stringify({ code: 200 }), "utf8"),
        }));
      }
    }, 30);
  });
  const matchedAck = await server.emit(buildGroupTextEvent({ eventId: "evt_bad_msgid_2" }), { timeoutMs: 1000 });
  assert.equal(matchedAck.matched, true);
  assert.equal(matchedAck.eventId, "evt_bad_msgid_2");
});

test("F8a-12 I6 client peer receives wire protobuf pong frame matching ClientConfig", async t => {
  setupNoProxy(t);
  const customCfg = { PingInterval: 7, ReconnectCount: 3, ReconnectInterval: 2, ReconnectNonce: 1 };
  const server = await startFakeLark({
    credentials: DEFAULT_SYNTHETIC_CREDENTIALS,
    clientConfig: customCfg,
  });
  t.after(() => server.close());

  const ws = await connectRawWs(server);
  t.after(() => ws.terminate());

  const pongPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for wire pong")), 2000);
    ws.once("message", data => {
      clearTimeout(timer);
      resolve(decodeFrame(data));
    });
  });

  ws.send(encodeFrame({
    SeqID: 42,
    LogID: 99,
    service: 1,
    method: FRAME_METHOD.CONTROL,
    headers: [{ key: HEADER_KEY.TYPE, value: MESSAGE_TYPE.PING }],
  }));

  const pong = await pongPromise;
  assert.equal(pong.SeqID, 42);
  assert.equal(pong.LogID, 99);
  assert.equal(pong.service, 1);
  assert.equal(pong.method, FRAME_METHOD.CONTROL);
  assert.equal(headersToMap(pong.headers).type, MESSAGE_TYPE.PONG);
  assert.deepEqual(JSON.parse(Buffer.from(pong.payload).toString("utf8")), customCfg);
});

async function sendRawHttpRequest(port, rawRequest) {
  return new Promise((resolve, reject) => {
    const sock = createConnection({ host: "127.0.0.1", port }, () => {
      sock.write(rawRequest);
    });
    let out = "";
    sock.on("data", chunk => { out += chunk.toString("utf8"); });
    sock.on("end", () => resolve(out));
    sock.on("error", reject);
  });
}

test("F8a-13 I4 value-based redaction scrubs secrets and tokens from rejected keys, query names, and CardKit views", async t => {
  setupNoProxy(t);
  const cred = createSyntheticCredentials("abcd1001", "rework2pinned");
  const sec = cred.appSecret;
  const server = await startFakeLark({ credentials: cred });
  t.after(() => server.close());

  const tokRes = await fetch(`${server.origin}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ app_id: cred.appId, app_secret: sec }),
  });
  assert.equal(tokRes.status, 200);
  const tok = (await tokRes.json()).tenant_access_token;
  assert.equal(typeof tok, "string");

  const wsEpRes = await fetch(`${server.origin}/callback/ws/endpoint`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ AppID: cred.appId, AppSecret: sec }),
  });
  assert.equal(wsEpRes.status, 200);
  const wsEpJson = await wsEpRes.json();
  const wsQueryStr = wsEpJson.data.URL.split("?")[1] ?? "";
  const ticket = new URLSearchParams(wsQueryStr).get("ticket");
  assert.ok(ticket && ticket.length > 0);

  // P9: rejected proxy request carrying secret, token, and ticket inside JSON key names, query param names, and URL path.
  const rejectedBody = JSON.stringify({
    app_secret: sec,
    [sec]: "in-key",
    [tok]: "in-key-tok",
    nested: { [sec]: tok, [tok]: sec, arr: [sec, tok] },
  });
  const bearerHeader = ["Bearer", tok].join(" ");
  const rejectedPath =
    `http://127.0.0.1:${server.port}/open-apis/im/v1/messages/${encodeURIComponent(sec)}` +
    `?${encodeURIComponent(tok)}=q1&${encodeURIComponent(sec)}=q2&ticket=${encodeURIComponent(ticket)}`;
  const absRes = await sendRawHttpRequest(
    server.port,
    `POST ${rejectedPath} HTTP/1.1\r\n` +
    `Host: evil.example\r\n` +
    `Authorization: ${bearerHeader}\r\n` +
    `Content-Type: application/json\r\n` +
    `Content-Length: ${Buffer.byteLength(rejectedBody)}\r\n` +
    `Connection: close\r\n\r\n` +
    rejectedBody,
  );
  assert.match(absRes, /^HTTP\/1\.1 400 /);

  // P10: CardKit + IM correlated views embedding secret/token in markdown content, keys, settings, and message payloads.
  const authHeaders = { "content-type": "application/json", Authorization: bearerHeader };
  const ckCreateRes = await fetch(`${server.origin}/open-apis/cardkit/v1/cards`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      type: "card_json",
      data: JSON.stringify({
        schema: "2.0",
        [sec]: tok,
        body: { elements: [{ tag: "markdown", content: `card ${sec} ${tok} ${ticket}` }] },
      }),
    }),
  });
  assert.equal(ckCreateRes.status, 200);
  const cardId = (await ckCreateRes.json()).data.card_id;

  const ckUpdateRes = await fetch(`${server.origin}/open-apis/cardkit/v1/cards/${cardId}`, {
    method: "PUT",
    headers: authHeaders,
    body: JSON.stringify({
      card: {
        type: "card_json",
        data: JSON.stringify({
          schema: "2.0",
          [tok]: sec,
          body: { elements: [{ tag: "markdown", content: `upd ${sec} ${tok}` }] },
        }),
      },
      sequence: 2,
    }),
  });
  assert.equal(ckUpdateRes.status, 200);

  const ckSettingsRes = await fetch(`${server.origin}/open-apis/cardkit/v1/cards/${cardId}/settings`, {
    method: "PATCH",
    headers: authHeaders,
    body: JSON.stringify({
      settings: JSON.stringify({ config: { streaming_mode: true }, [sec]: "cfg", leakTok: tok }),
      sequence: 3,
    }),
  });
  assert.equal(ckSettingsRes.status, 200);

  const ckContentRes = await fetch(`${server.origin}/open-apis/cardkit/v1/cards/${cardId}/elements/el_1/content`, {
    method: "PUT",
    headers: authHeaders,
    body: JSON.stringify({ content: `stream ${sec} ${tok}`, sequence: 4 }),
  });
  assert.equal(ckContentRes.status, 200);

  server.setChat("oc_rework2", { name: "r2", members: ["ou_u1"] });
  const cardMsgRes = await fetch(`${server.origin}/open-apis/im/v1/messages?receive_id_type=chat_id`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      receive_id: "oc_rework2",
      msg_type: "interactive",
      content: JSON.stringify({ type: "card", data: { card_id: cardId, [sec]: tok } }),
    }),
  });
  assert.equal(cardMsgRes.status, 200);
  const cardMsgId = (await cardMsgRes.json()).data.message_id;

  const textMsgRes = await fetch(
    `${server.origin}/open-apis/im/v1/messages?receive_id_type=chat_id&${encodeURIComponent(sec)}=${encodeURIComponent(tok)}`,
    {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        receive_id: "oc_rework2",
        msg_type: "text",
        content: JSON.stringify({ text: `msg ${sec} ${tok}`, [tok]: sec }),
      }),
    },
  );
  assert.equal(textMsgRes.status, 200);
  const textMsgId = (await textMsgRes.json()).data.message_id;

  const patchRes = await fetch(`${server.origin}/open-apis/im/v1/messages/${textMsgId}`, {
    method: "PATCH",
    headers: authHeaders,
    body: JSON.stringify({ content: JSON.stringify({ text: `patch ${sec} ${tok}` }) }),
  });
  assert.equal(patchRes.status, 200);

  const memRes = await fetch(
    `${server.origin}/open-apis/im/v1/chats/oc_rework2/members?${encodeURIComponent(sec)}=${encodeURIComponent(tok)}`,
    { headers: { Authorization: bearerHeader } },
  );
  assert.equal(memRes.status, 200);

  // Also trigger WS emit timeout error with secret/token embedded in eventId.
  const ws = new WebSocket(wsEpJson.data.URL);
  t.after(() => ws.terminate());
  await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  await server.waitForWsOpen(3000, 1);
  let emitErr = null;
  try {
    await server.emit(
      buildGroupTextEvent({ chatId: "oc_rework2", eventId: `evt_${sec}_${tok}` }),
      { timeoutMs: 80 },
    );
  } catch (err) {
    emitErr = err;
  }

  const surfaces = {
    requests: server.getRequests(),
    waitedReq: await server.waitForRequest(r => r.routeKey === "POST /open-apis/cardkit/v1/cards"),
    byCard: server.getByCardId(cardId),
    byChat: server.getByChatId("oc_rework2"),
    byCardMsg: server.getByMessageId(cardMsgId),
    byTextMsg: server.getByMessageId(textMsgId),
    snapshot: server.snapshot(),
  };

  for (const [name, obj] of Object.entries(surfaces)) {
    const serialized = JSON.stringify(obj);
    assert.equal(serialized.includes(sec), false, `${name} leaked raw secret`);
    assert.equal(serialized.includes(tok), false, `${name} leaked raw token`);
    assert.equal(serialized.includes(ticket), false, `${name} leaked raw ticket`);
  }

  assert.ok(emitErr instanceof Error);
  assert.equal(emitErr.message.includes(sec), false, "emit error leaked raw secret");
  assert.equal(emitErr.message.includes(tok), false, "emit error leaked raw token");
  assert.equal(emitErr.message.includes("<redacted:secret>"), true);
  assert.equal(emitErr.message.includes("<redacted:token>"), true);

  const reqs = surfaces.requests;
  const rejectedReq = reqs.find(r => r.responseStatus === 400);
  assert.ok(rejectedReq);
  const rejJson = JSON.stringify(rejectedReq);
  assert.equal(rejJson.includes("<redacted:secret>"), true);
  assert.equal(rejJson.includes("<redacted:token>"), true);
  assert.equal(rejectedReq.body.app_secret, "[REDACTED]");

  const tokenReq = reqs.find(r => r.routeKey === "POST /open-apis/auth/v3/tenant_access_token/internal");
  const wsReq = reqs.find(r => r.routeKey === "POST /callback/ws/endpoint");
  assert.equal(tokenReq.body.app_secret, "[REDACTED]");
  assert.equal(wsReq.body.AppSecret, "[REDACTED]");
  assert.match(wsReq.responseSummary.wsUrl, /^ws:\/\/127\.0\.0\.1:\d+\/ws\?.*ticket=\[REDACTED\]/);

  const cardJson = JSON.stringify(surfaces.byCard);
  assert.equal(cardJson.includes("<redacted:secret>"), true);
  assert.equal(cardJson.includes("<redacted:token>"), true);

  // Unpinned startFakeLark() mode must also scrub seen secrets and issued tokens.
  const cred2 = createSyntheticCredentials("abcd1002", "rework2unpin");
  const server2 = await startFakeLark();
  t.after(() => server2.close());
  const tok2Res = await fetch(`${server2.origin}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ app_id: cred2.appId, app_secret: cred2.appSecret }),
  });
  const tok2 = (await tok2Res.json()).tenant_access_token;
  const rej2Body = JSON.stringify({ [cred2.appSecret]: tok2 });
  await sendRawHttpRequest(
    server2.port,
    `POST http://127.0.0.1:${server2.port}/open-apis/cardkit/v1/cards?${encodeURIComponent(cred2.appSecret)}=1 HTTP/1.1\r\n` +
    `Host: evil.example\r\n` +
    `Content-Type: application/json\r\n` +
    `Content-Length: ${Buffer.byteLength(rej2Body)}\r\n` +
    `Connection: close\r\n\r\n` +
    rej2Body,
  );
  const snap2Json = JSON.stringify(server2.snapshot());
  assert.equal(snap2Json.includes(cred2.appSecret), false, "unpinned snapshot leaked raw secret");
  assert.equal(snap2Json.includes(tok2), false, "unpinned snapshot leaked raw token");
  assert.equal(snap2Json.includes("<redacted:secret>"), true);
  assert.equal(snap2Json.includes("<redacted:token>"), true);
});

test("F8a-14a retries an allocated port blocked by fetch", async t => {
  setupNoProxy(t);
  const originalListen = Server.prototype.listen;
  const listenHosts = [];
  let firstBindClosed = false;
  t.mock.method(Server.prototype, "listen", function (port, host, onListening) {
    assert.equal(port, 0);
    if (listenHosts.length === 0) {
      // Simulate the assigned port while binding a real ephemeral socket.
      const originalAddress = this.address;
      t.mock.method(this, "address", function () {
        return { ...originalAddress.call(this), port: 6000 };
      }, { times: 1 });
      this.once("close", () => { firstBindClosed = true; });
    } else {
      assert.ok(firstBindClosed);
    }
    listenHosts.push(host);
    return originalListen.call(this, port, host, onListening);
  });

  const server = await startFakeLark({ port: 0 });
  t.after(() => server.close());
  assert.notEqual(new URL(server.origin).port, "6000");
  assert.ok(listenHosts.length >= 2);
  assertLoopbackListenHosts(listenHosts);
  assert.equal(server.boundAddress, "127.0.0.1");

  const { appId, appSecret } = DEFAULT_SYNTHETIC_CREDENTIALS;
  const response = await fetch(`${server.origin}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).code, 0);
});

test("F8a-14b rejects an explicitly requested port blocked by fetch before binding", async t => {
  const originalListen = Server.prototype.listen;
  const listen = t.mock.method(Server.prototype, "listen", function (_port, host, onListening) {
    // Keep the failure path independent of whether port 6000 is available.
    return originalListen.call(this, 0, host, onListening);
  });

  await assertStartRejects({ port: 6000 }, /port 6000.*blocked by fetch/i);
  assert.equal(listen.mock.callCount(), 0);
});
