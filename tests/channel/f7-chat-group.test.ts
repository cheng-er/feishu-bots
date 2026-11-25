import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { Socket } from "node:net";
import test from "node:test";
import type { TestContext } from "node:test";
import { createFeishuDeps, FeishuChannel } from "../../server/channel/feishu/feishu-channel.ts";
import { loadLark } from "../../server/channel/feishu/runtime-loader.ts";
import { UserFacingError } from "../../server/core/errors.ts";
import type { F7ChannelPort } from "../../server/core/types.ts";
import { FakeLark } from "../fakes/fake-lark.ts";
import { FakeLarkHttp } from "../fakes/fake-lark-http.ts";

const credentials = { appId: "cli_0000000000000001", appSecret: "s3cr3t" };

async function httpChannel(t: TestContext, timeoutMs?: number) {
  const lark = new FakeLarkHttp();
  const deps = await lark.install(t, timeoutMs);
  const channel = new FeishuChannel(credentials, deps);
  return { lark, channel };
}

test("F7b-01a isCardGroup accepts only code=0 with chat_mode=\"group\" through real SDK wire parsing", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  const { lark, channel } = await httpChannel(t);
  const port: F7ChannelPort = channel;

  lark.chat = req => {
    const id = req.path.split("/").pop();
    if (id === "oc_group") {
      return { body: { code: 0, data: { chat_mode: "group", name: "Ops Group" } } };
    }
    return { body: { code: 0, data: { name: id } } };
  };

  assert.equal(await port.isCardGroup("oc_group"), true);
  const chatReq = lark.requests.find(r => r.path.split("?")[0] === "/open-apis/im/v1/chats/oc_group");
  assert.ok(chatReq);
  assert.equal(chatReq.method, "GET");
  assert.equal(chatReq.timeout, 15_000);
  assert.equal(lark.sent.length, 0);

  const negatives: Array<() => unknown> = [
    () => ({ body: { code: 0, data: { chat_mode: "p2p", name: "DM" } } }),
    () => ({ body: { code: 0, data: { chat_mode: "topic" } } }),
    () => ({ body: { code: 0, data: { chat_mode: "GROUP" } } }),
    () => ({ body: { code: 0, data: { name: "No Mode" } } }),
    () => ({ body: { code: 0, data: null } }),
    () => ({ body: { code: 0 } }),
    () => ({ status: 200, body: { code: 230001, data: { chat_mode: "group", name: "Nonzero Group" } } }),
    () => ({ status: 200, body: { data: { chat_mode: "group", name: "Missing Code Group" } } }),
    () => ({ status: 200, body: { code: "0", data: { chat_mode: "group", name: "String Zero Group" } } }),
    () => ({ status: 200, body: { code: 99991672, msg: "no scope" } }),
    () => ({ status: 403, body: { code: 99991672, msg: "no scope" } }),
    () => ({ status: 400, body: { code: 232001, msg: "bad param" } }),
    () => ({ status: 500, body: "Internal Server Error" }),
    () => { throw Object.assign(new Error("reset"), { code: "ECONNRESET" }); },
    () => { throw Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }); },
    () => { throw Object.assign(new Error("aborted"), { code: "ECONNABORTED" }); },
  ];
  for (const [index, reply] of negatives.entries()) {
    lark.chat = () => reply() as ReturnType<FakeLarkHttp["chat"]>;
    assert.equal(await port.isCardGroup(`oc_neg_${index}`), false, `case ${index}`);
  }
  assert.equal(lark.sent.length, 0);

  const entered = Promise.withResolvers<void>();
  let aborted = false;
  lark.chat = req => new Promise((_, reject) => {
    entered.resolve();
    req.signal.addEventListener("abort", () => {
      aborted = true;
      reject(Object.assign(new Error("aborted"), { code: "ERR_CANCELED" }));
    }, { once: true });
  });
  const pending = port.isCardGroup("oc_abort");
  await entered.promise;
  await channel.stop();
  assert.equal(await pending, false);
  assert.equal(aborted, true);

  const requestsAfterStop = lark.requests.length;
  assert.equal(await port.isCardGroup("oc_after_stop"), false);
  assert.equal(lark.requests.length, requestsAfterStop);

  const light = new FakeLark();
  const lightChannel = new FeishuChannel(credentials, light.deps);
  assert.equal(await lightChannel.isCardGroup("oc_light"), false);
  assert.equal(warn.mock.callCount(), 0);
});

test("F7b-01b isCardGroup honors SDK HTTP timeout against hanging local TCP server", { timeout: 3500 }, async t => {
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

  const requests: string[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((req, res) => {
    const pathname = (req.url ?? "/").split("?")[0];
    requests.push(`${req.method ?? ""} ${pathname}`);
    if (req.method === "POST" && pathname === "/open-apis/auth/v3/tenant_access_token/internal") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: 0, tenant_access_token: "local-tok", expire: 7200 }));
    }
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
      super({ ...options, domain, cache: { get: async () => "local-token", set: async () => true } });
    }
  }
  const real = createFeishuDeps({ ...lark, Client: LocalClient }, 120);
  const channel = new FeishuChannel(credentials, real);
  t.after(() => channel.stop());

  const before = performance.now();
  assert.equal(await channel.isCardGroup("oc_hang"), false);
  assert.ok(performance.now() - before < 2500);
  assert.deepEqual(requests, ["GET /open-apis/im/v1/chats/oc_hang"]);
});

test("F7b-01c chatName continues working alongside isCardGroup and shares the chat client", async t => {
  const { lark, channel } = await httpChannel(t);
  const clientsBefore = lark.clients.length;
  lark.chat = req => {
    const id = req.path.split("/").pop();
    if (id === "oc_alpha") return { body: { code: 0, data: { chat_mode: "group", name: "Alpha Group" } } };
    if (id === "oc_blank") return { body: { code: 0, data: { chat_mode: "group", name: "   " } } };
    return { body: { code: 42, msg: "rejected" } };
  };

  assert.equal(await channel.isCardGroup("oc_alpha"), true);
  assert.equal(await channel.chatName("oc_alpha"), "Alpha Group");
  assert.equal(lark.clients.length, clientsBefore + 1);
  assert.equal(await channel.chatName("oc_blank"), null);
  await assert.rejects(
    channel.chatName("oc_err"),
    err => err instanceof UserFacingError && err.code === "FEISHU_REJECTED",
  );
});
