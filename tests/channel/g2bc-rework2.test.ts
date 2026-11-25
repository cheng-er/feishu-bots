import assert from "node:assert/strict";
import test from "node:test";
import { createFeishuDeps, FeishuChannel } from "../../server/channel/feishu/feishu-channel.ts";
import { loadLark, type LarkModule } from "../../server/channel/feishu/runtime-loader.ts";
import { FakeLark } from "../fakes/fake-lark.ts";

const credentials = { appId: "cli_rework2", appSecret: "fixture" };

test("V1 missing Axios capability refuses reply before POST", async () => {
  const sdk = await loadLark();
  let posts = 0;
  const http = {
    async post() { return { code: 0, tenant_access_token: "token", expire: 7200 }; },
    async request() { posts++; return { code: 0, data: { message_id: "msg" } }; },
  };
  const channel = new FeishuChannel(credentials, createFeishuDeps({ ...sdk, defaultHttpInstance: http } as unknown as LarkModule));
  const result = await channel.sendCard("group", {}, "reply", { guard: "reply", beforePost: () => false });
  assert.equal(posts, 0);
  assert.equal(result.kind, "rejected");
});

test("V1 advertised capability without registered client refuses reply before POST", async () => {
  const fake = new FakeLark();
  const channel = new FeishuChannel(credentials, { ...fake.deps, supportsStopGuard: true,
    createClient: (...args) => ({ ...fake.deps.createClient(...args) }) });
  const result = await channel.sendCard("group", {}, "reply", { guard: "reply", beforePost: () => false });
  assert.equal(fake.sent.length, 0);
  assert.equal(result.kind, "rejected");
});

test("V1 lightweight fake enforces the guard and permits an authorized reply", async () => {
  const fake = new FakeLark();
  const channel = new FeishuChannel(credentials, fake.deps);
  assert.equal((await channel.sendCard("group", {}, "blocked", { guard: "reply", beforePost: () => false })).kind, "rejected");
  assert.equal(fake.sent.length, 0);
  assert.equal((await channel.sendCard("group", {}, "allowed", { guard: "reply", beforePost: () => true })).kind, "sent");
  assert.deepEqual(fake.sent.map(row => row.uuid), ["allowed"]);
});
