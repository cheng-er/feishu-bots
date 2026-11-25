import assert from "node:assert/strict";
import test from "node:test";
import axios from "axios";
import { createFeishuDeps, FeishuChannel } from "../../server/channel/feishu/feishu-channel.ts";
import { loadLark, type LarkModule } from "../../server/channel/feishu/runtime-loader.ts";

const credentials = { appId: "cli_g2review", appSecret: "fixture" };
const messageRoute = "/open-apis/im/v1/messages";
const token = { code: 0, tenant_access_token: "fixture-token", expire: 7200 };
const sent = { code: 0, data: { message_id: "msg-fixture" } };

test("G2-R6.2 refuses a guarded stop receipt on an HTTP instance without a wire guard", async t => {
  const sdk = await loadLark();
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let current = true;
  let posts = 0;
  const warns = t.mock.method(console, "warn", () => {});
  const http = {
    async post() { return token; },
    async request(opts: { url: string }) {
      assert.ok(opts.url.includes(messageRoute));
      entered.resolve();
      await resume.promise;
      posts++;
      return sent;
    },
  };
  const channel = new FeishuChannel(credentials, createFeishuDeps({ ...sdk, defaultHttpInstance: http } as unknown as LarkModule));
  const pending = channel.sendCard("fixture-group", {}, "stop-card", { beforePost: () => current });
  await Promise.race([entered.promise, pending]);
  current = false;
  resume.resolve();
  const result = await pending;
  assert.deepEqual({ posts, result }, { posts: 0, result: { kind: "unknown" } });
  assert.ok(warns.mock.calls.some(call => call.arguments[1] === "SEND_UNCERTAIN"));
  assert.equal((await channel.sendCard("fixture-group", {}, "ordinary-card")).kind, "sent");
  assert.equal(posts, 1);
});

for (const registeredBefore of [true, false]) {
  const order = registeredBefore ? "before" : "after";
  test(`G2-R6.2 checks authorization after an async Axios interceptor registered ${order} channel creation`, async () => {
    const sdk = await loadLark();
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const bodies: unknown[] = [];
    let current = true;
    const http = axios.create({ adapter: async config => {
      const isMessage = config.url?.includes(messageRoute);
      if (isMessage) bodies.push(JSON.parse(config.data));
      return { status: 200, statusText: "OK", headers: {}, config, data: isMessage ? sent : token };
    } });
    function installInterceptor() {
      http.interceptors.request.use(async config => {
        if (config.url?.includes(messageRoute)) {
          entered.resolve();
          await resume.promise;
        }
        return config;
      });
    }
    http.interceptors.response.use(response => response.data);
    if (registeredBefore) installInterceptor();
    const channel = new FeishuChannel(credentials, createFeishuDeps({ ...sdk, defaultHttpInstance: http }));
    if (!registeredBefore) installInterceptor();
    const options = { beforePost: () => current };
    const pending = channel.sendCard("fixture-group", {}, "stop-card", options);
    assert.equal(await Promise.race([entered.promise.then(() => "intercepted"), pending.then(() => "complete")]), "intercepted");
    current = false;
    resume.resolve();
    const result = await pending;
    assert.deepEqual({ bodies, result }, { bodies: [], result: { kind: "rejected", code: "STOPPED" } });
    current = true;
    assert.equal((await channel.sendCard("fixture-group", {}, "stop-card", options)).kind, "sent");
    assert.deepEqual(bodies, [{ receive_id: "fixture-group", msg_type: "interactive", content: "{}", uuid: "stop-card" }]);
  });
}
