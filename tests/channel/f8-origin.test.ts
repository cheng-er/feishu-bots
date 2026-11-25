import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import test, { type TestContext } from "node:test";
import { WebSocketServer } from "ws";
import { readF8Origin } from "../../server/channel/feishu/f8-origin.ts";
import { createFeishuDeps, FeishuChannel } from "../../server/channel/feishu/feishu-channel.ts";
import { loadLark, type LarkModule } from "../../server/channel/feishu/runtime-loader.ts";
import { createRuntime } from "../../server/runtime.ts";

const fixtureSecret = "F8-SYNTHETIC-local";
const credentials = { appId: "cli_f8f8f8f800000001", appSecret: fixtureSecret };
const tokenRoute = "/open-apis/auth/v3/tenant_access_token/internal";
const botRoute = "/open-apis/bot/v3/info";
const discoveryRoute = "/callback/ws/endpoint";
const socketPath = "/ws?service_id=1&device_id=f8";

function environment(t: TestContext, overrides: Record<string, string | undefined>) {
  function set(key: string, value: string | undefined) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const [key, value] of Object.entries(overrides)) {
    const previous = process.env[key];
    set(key, value);
    t.after(() => set(key, previous));
  }
}

async function listener(t: TestContext, respond: (req: IncomingMessage, res: ServerResponse) => void) {
  const routes: string[] = [];
  const upgrades: string[] = [];
  const ws = new WebSocketServer({ noServer: true });
  const server = createServer((req, res) => {
    routes.push(`${req.method} ${req.url?.split("?")[0]}`);
    req.resume();
    respond(req, res);
  });
  server.on("upgrade", (req, socket, head) => {
    upgrades.push(req.url ?? "");
    ws.handleUpgrade(req, socket, head, () => {});
  });
  server.on("connect", (_req, socket) => {
    routes.push("CONNECT");
    socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    for (const socket of ws.clients) socket.terminate();
    ws.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const { port } = server.address() as { port: number };
  return { origin: `http://127.0.0.1:${port}`, port, routes, upgrades };
}

async function setup(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "feishu-f8-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const userHome = join(home, "profile");
  await mkdir(userHome);
  environment(t, { [process.platform === "win32" ? "USERPROFILE" : "HOME"]: userHome });
  const trap = await listener(t, (_req, res) => res.writeHead(502).end());
  // Even the pre-change default Feishu domain can only reach this local proxy.
  environment(t, { HTTP_PROXY: trap.origin, HTTPS_PROXY: trap.origin, NO_PROXY: "" });
  const useOrigin = (origin: string, paseoHome: string | undefined = home) => {
    environment(t, { FEISHU_BOTS_F8_ORIGIN: origin, PASEO_HOME: paseoHome });
  };
  const runtime = createRuntime({ home, root: join(home, "plugin-data", "feishu-bots") });
  t.after(() => runtime.dispose());
  return { home, userHome, trap, useOrigin, runtime };
}

function json(res: ServerResponse, body: unknown) {
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(body));
}

function discovery(url: string) {
  return { code: 0, data: { URL: url, ClientConfig: {
    PingInterval: 5, ReconnectCount: 2, ReconnectInterval: 1, ReconnectNonce: 0,
  } } };
}

test("F8b-01 disabled keeps SDK defaults, HTTP limits and F6 header handling offline", async t => {
  environment(t, { FEISHU_BOTS_F8_ORIGIN: undefined, PASEO_HOME: undefined });
  const lark = await loadLark();
  type ClientOptions = ConstructorParameters<LarkModule["Client"]>[0];
  type SocketOptions = ConstructorParameters<LarkModule["WSClient"]>[0];
  const calls: { url?: string; timeout?: number; signal?: AbortSignal; maxRedirects?: number; $return_headers?: boolean }[] = [];
  const clients: ClientOptions[] = [];
  const sockets: SocketOptions[] = [];
  const sdk = {
    ...lark,
    Client: class extends lark.Client {
      constructor(options: ClientOptions) { super(options); clients.push(options); }
    },
    WSClient: class extends lark.WSClient {
      constructor(options: SocketOptions) { super(options); sockets.push(options); }
    },
    defaultHttpInstance: {
      async post(url, _data, options) {
        calls.push({ url, ...options });
        const data = { code: 0, tenant_access_token: "fixture-token", expire: 7200 };
        return options.$return_headers ? { data, headers: {} } : data;
      },
      async request(options) {
        calls.push(options);
        return options.$return_headers ? { data: { code: 0, data: { chat_id: "chat", external: false } }, headers: {} } : { code: 0 };
      },
    },
  } as LarkModule;
  const deps = createFeishuDeps(sdk);
  const ordinary = { appId: "cli_0000000000000001", appSecret: "ordinary" };
  const signal = new AbortController().signal;
  await deps.createClient(ordinary, signal).request({ method: "GET", url: botRoute });
  const channel = new FeishuChannel(ordinary, deps);
  t.after(() => channel.stop());
  assert.deepEqual(await channel.createChat({ name: "Fixture", openId: "ou_fixture", uuid: "creation" }),
    { kind: "created", chatId: "chat", external: false });
  deps.createWSClient(ordinary).close({ force: true });
  assert.equal(clients.length, 3);
  assert.equal(sockets.length, 1);
  for (const options of [...clients, ...sockets]) assert.equal(Object.hasOwn(options, "domain"), false);
  assert.equal(Object.hasOwn(sockets[0], "httpInstance"), false);
  assert.deepEqual(calls.map(call => call.url), [
    "https://open.feishu.cn" + tokenRoute, "https://open.feishu.cn" + botRoute,
    "https://open.feishu.cn" + tokenRoute, "https://open.feishu.cn/open-apis/im/v1/chats",
  ]);
  for (const call of calls) assert.equal(call.timeout, 15_000);
  for (const call of calls.slice(0, 2)) {
    assert.equal(call.signal, signal);
    assert.equal(call.maxRedirects, undefined);
    assert.equal(call.$return_headers, undefined);
  }
  for (const call of calls.slice(2)) {
    assert.ok(call.signal instanceof AbortSignal);
    assert.equal(call.maxRedirects, 0);
    assert.equal(call.$return_headers, true);
  }
});

for (const [label, origin] of Object.entries({
  empty: "", nonLoopback: "http://127.0.0.2:1234", implicitPort: "http://127.0.0.1",
  path: "http://127.0.0.1:1234/", query: "http://127.0.0.1:1234?x=1", fragment: "http://127.0.0.1:1234#x",
  userInfo: "http://fixture@127.0.0.1:1234", https: "https://127.0.0.1:1234",
  portZero: "http://127.0.0.1:0", portOverflow: "http://127.0.0.1:65536",
  nonCanonicalPort: "http://127.0.0.1:01234", newline: "http://127.0.0.1:1234\n",
})) {
  test(`F8b-02 rejects invalid origin (${label}) before transport`, async t => {
    const f = await setup(t);
    f.useOrigin(origin);
    await assert.rejects(f.runtime.credentials.test(credentials),
      { name: "UserFacingError", code: "INTERNAL", message: "Invalid F8 Feishu origin" });
    assert.deepEqual(f.trap.routes, []);
  });
}

for (const [label, home] of [
  ["missing", () => undefined], ["relative", () => "isolated"],
  ["default", (userHome: string) => join(userHome, ".paseo")],
  ["default alias", (userHome: string) => join(userHome, ".paseo") + sep + "."],
] as const) {
  test(`F8b-03 rejects non-isolated Paseo home (${label}) before transport`, async t => {
    const f = await setup(t);
    environment(t, { FEISHU_BOTS_F8_ORIGIN: f.trap.origin, PASEO_HOME: home(f.userHome) });
    await assert.rejects(f.runtime.credentials.test(credentials),
      { name: "UserFacingError", code: "INTERNAL", message: "F8 Feishu requires an isolated PASEO_HOME" });
    assert.deepEqual(f.trap.routes, []);
  });
}

const invalidSecret = "0123456789abcdef0123456789abcdef";
for (const [label, input] of [
  ["App ID", { ...credentials, appId: "cli_0123456789abcdef" }],
  ["uppercase suffix", { ...credentials, appId: "cli_f8f8f8f80000000A" }],
  ["App Secret", { ...credentials, appSecret: invalidSecret }],
] as const) {
  test(`F8b-04 rejects non-fixture credentials (${label}) for probe and each SDK factory`, async t => {
    const f = await setup(t);
    f.useOrigin(f.trap.origin);
    const expected = { name: "UserFacingError", code: "FEISHU_AUTH", message: "FEISHU_AUTH" };
    await assert.rejects(f.runtime.credentials.test(input), expected);
    const deps = createFeishuDeps(await loadLark());
    assert.throws(() => deps.createClient(input), expected);
    assert.throws(() => deps.createClient(input, undefined, "chatName"), expected);
    assert.throws(() => deps.createStatusClient?.(input), expected);
    assert.throws(() => deps.createClient(input, undefined, "groupCreate"), expected);
    const makeSocket = () => {
      const socket = deps.createWSClient(input);
      socket.close({ force: true });
    };
    assert.throws(makeSocket, expected);
    assert.deepEqual(f.trap.routes, []);
  });
}

test("F8b-05 real SDK uses one origin for probe, all client purposes and WS upgrade", { timeout: 8000 }, async t => {
  const f = await setup(t);
  const local = await listener(t, (req, res) => {
    switch (req.url?.split("?")[0]) {
      case tokenRoute: return json(res, { code: 0, tenant_access_token: "fixture-token", expire: 7200 });
      case botRoute: return json(res, { code: 0, bot: { app_name: "F8 bot", open_id: "ou_bot" } });
      case "/open-apis/im/v1/messages": return json(res, { code: 0, data: { message_id: "om_fixture" } });
      case "/open-apis/im/v1/chats/oc_fixture": return json(res, { code: 0, data: { name: "F8 chat" } });
      case "/open-apis/im/v1/chats": return json(res, { code: 0, data: { chat_id: "oc_fixture", external: false } });
      case "/open-apis/im/v1/chats/oc_fixture/members":
        return json(res, { code: 0, data: { items: [{ member_id: "ou_member" }], has_more: false } });
      case discoveryRoute: return json(res, discovery(`ws://127.0.0.1:${local.port}${socketPath}`));
      default: return res.writeHead(404).end();
    }
  });
  f.useOrigin(local.origin);
  assert.deepEqual(await f.runtime.credentials.test(credentials), { botName: "F8 bot" });
  const deps = createFeishuDeps(await loadLark(), 2000);
  const channel = new FeishuChannel(credentials, deps);
  t.after(() => channel.stop());
  const ready = Promise.withResolvers<void>();
  await channel.start(async () => {}, undefined, state => {
    if (state === "ready") ready.resolve();
    if (state === "failed") ready.reject(new Error("WS failed"));
  });
  await ready.promise;
  assert.deepEqual(await channel.sendCard("oc_fixture", {}, "ordinary"), { kind: "sent", messageId: "om_fixture" });
  assert.deepEqual(await channel.sendCard("oc_fixture", {}, "status", { silent: true }), { kind: "sent", messageId: "om_fixture" });
  assert.equal(await channel.chatName("oc_fixture"), "F8 chat");
  assert.deepEqual(await channel.createChat({ name: "F8 chat", openId: "ou_member", uuid: "creation" }),
    { kind: "created", chatId: "oc_fixture", external: false });
  assert.deepEqual(await channel.chatHasMember("oc_fixture", "ou_member"), { kind: "present" });
  assert.deepEqual(local.routes, [
    "POST " + tokenRoute, "GET " + botRoute,
    "POST " + tokenRoute, "GET " + botRoute, "POST " + discoveryRoute,
    "POST /open-apis/im/v1/messages",
    "POST " + tokenRoute, "POST /open-apis/im/v1/messages",
    "POST " + tokenRoute, "GET /open-apis/im/v1/chats/oc_fixture",
    "POST " + tokenRoute, "POST /open-apis/im/v1/chats", "GET /open-apis/im/v1/chats/oc_fixture/members",
  ]);
  assert.deepEqual(local.upgrades, [socketPath]);
  assert.deepEqual(f.trap.routes, []);
});

test("F8b-06 OpenAPI token and API requests refuse redirects", async t => {
  const f = await setup(t);
  const target = await listener(t, (_req, res) => json(res, { code: 0 }));
  let redirectToken = true;
  const local = await listener(t, (req, res) => {
    if (req.url === tokenRoute && !redirectToken) {
      return json(res, { code: 0, tenant_access_token: "fixture-token", expire: 7200 });
    }
    res.writeHead(307, { Location: target.origin + "/redirected" }).end();
  });
  f.useOrigin(local.origin);
  await assert.rejects(f.runtime.credentials.test(credentials), { code: "FEISHU_UNAVAILABLE" });
  redirectToken = false;
  await assert.rejects(f.runtime.credentials.test(credentials), { code: "FEISHU_UNAVAILABLE" });
  assert.deepEqual(local.routes, ["POST " + tokenRoute, "POST " + tokenRoute, "GET " + botRoute]);
  assert.deepEqual(target.routes, []);
  assert.deepEqual(f.trap.routes, []);
});

for (const label of ["redirect", "cross-port", "cross-host", "wrong protocol", "malformed", "userinfo"]) {
  test(`F8b-07 refuses WS discovery ${label} before dialing`, { timeout: 8000 }, async t => {
    const f = await setup(t);
    const target = await listener(t, (_req, res) =>
      json(res, discovery(`ws://127.0.0.1:${target.port}${socketPath}`)));
    const local = await listener(t, (_req, res) => {
      if (label === "redirect") {
        return res.writeHead(307, { Location: target.origin + discoveryRoute }).end();
      }
      const urls: Record<string, string> = {
        "cross-port": `ws://127.0.0.1:${target.port}${socketPath}`,
        "cross-host": `ws://localhost:${local.port}${socketPath}`,
        "wrong protocol": local.origin + socketPath,
        "malformed": `ws:127.0.0.1:${local.port}${socketPath}`,
        "userinfo": `ws://fixture@127.0.0.1:${local.port}${socketPath}`,
      };
      json(res, discovery(urls[label]));
    });
    f.useOrigin(local.origin);
    const deps = createFeishuDeps(await loadLark());
    const result = Promise.withResolvers<string>();
    // Observe the SDK's first failed attempt without waiting for its retries.
    const options = {
      ...credentials, autoReconnect: false,
      onReady: () => result.resolve("ready"),
      onError: () => result.resolve("failed"),
    };
    const socket = deps.createWSClient(options);
    t.after(() => socket.close({ force: true }));
    await socket.start({ eventDispatcher: deps.createDispatcher() });
    assert.equal(await result.promise, "failed");
    assert.deepEqual(local.routes, ["POST " + discoveryRoute]);
    assert.deepEqual(local.upgrades, []);
    assert.deepEqual(target.upgrades, []);
    assert.deepEqual(target.routes, []);
    assert.deepEqual(f.trap.routes, []);
  });
}

test("F8b-08 rejects a descendant of the default Paseo home", async t => {
  const f = await setup(t);
  const nested = join(f.userHome, ".paseo", "nested");
  await mkdir(nested, { recursive: true });
  const defaultName = process.platform === "win32" ? ".PASEO" : ".paseo";
  f.useOrigin(f.trap.origin, join(f.userHome, defaultName, "nested"));
  assert.throws(readF8Origin,
    { name: "UserFacingError", code: "INTERNAL", message: "F8 Feishu requires an isolated PASEO_HOME" });
});

test("F8b-09 rejects the real target of a linked default Paseo home", async t => {
  const f = await setup(t);
  const target = join(f.home, "paseo-target");
  await mkdir(target);
  await symlink(target, join(f.userHome, ".paseo"), process.platform === "win32" ? "junction" : "dir");
  f.useOrigin(f.trap.origin, target);
  assert.throws(readF8Origin,
    { name: "UserFacingError", code: "INTERNAL", message: "F8 Feishu requires an isolated PASEO_HOME" });
});
