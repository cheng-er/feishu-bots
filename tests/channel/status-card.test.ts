import assert from "node:assert/strict";
import test from "node:test";
import { FeishuChannel } from "../../server/channel/feishu/feishu-channel.ts";
import { FakeLarkHttp } from "../fakes/fake-lark-http.ts";

const credentials = { appId: "cli_0000000000000001", appSecret: "test" };

test("F3-B21 patchCard classifies all responses and hits PATCH endpoint", async t => {
  const http = new FakeLarkHttp();
  const deps = await http.install(t);
  let nowMs = 1000;
  const channel = new FeishuChannel(credentials, { ...deps, now: () => nowMs });
  const card = { schema: "2.0", body: { elements: [{ tag: "markdown", content: "hi" }] } };

  const cases: readonly [string, unknown, object][] = [
    ["code-0-no-data", { body: { code: 0 } }, { kind: "sent", messageId: "om_target" }],
    ["code-230020", { body: { code: 230020 } }, { kind: "rate_limited", retryAfterMs: null }],
    ["http-429-retry-after", { status: 429, headers: { "retry-after": "3" }, body: {} }, { kind: "rate_limited", retryAfterMs: 3000 }],
    ["http-500-with-code", { status: 500, body: { code: 99991672 } }, { kind: "unknown" }],
    ["http-400-rate-code", { status: 400, body: { code: 230020 } }, { kind: "rate_limited", retryAfterMs: null }],
    ["code-99991672", { body: { code: 99991672 } }, { kind: "rejected", code: "FEISHU_99991672" }],
    ["network-error", Object.assign(new Error("socket closed"), { code: "ECONNRESET" }), { kind: "unknown" }],
    ["missing-code", { body: { data: { ok: true } } }, { kind: "unknown" }],
  ];

  for (const [, response, expected] of cases) {
    http.patchResults.push(response);
    assert.deepEqual(await channel.patchCard("om_target", card), expected);
  }

  const patchReqs = http.requests.filter(r => r.method === "PATCH");
  assert.equal(patchReqs.length, cases.length);
  for (const req of patchReqs) {
    assert.equal(req.path, "/open-apis/im/v1/messages/om_target");
    assert.equal(req.data.content, JSON.stringify(card));
  }
});

test("F3-B22 uploadImage parses multipart response and never throws", async t => {
  const http = new FakeLarkHttp();
  const deps = await http.install(t);
  const channel = new FeishuChannel(credentials, deps);
  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0xff, 0xfe, 0x00, 0x42]);

  http.uploadResults.push(
    { body: { code: 0, data: { image_key: "img_x" } } },
    { body: { code: 0 } },
    { body: { code: 0, data: { image_key: "" } } },
    { body: { code: 230001, msg: "bad" } },
    { status: 500, body: { msg: "server error" } },
    Object.assign(new Error("network failure"), { code: "ECONNRESET" }),
  );

  assert.equal(await channel.uploadImage(bytes, "sample.png"), "img_x");
  for (let i = 0; i < 5; i++) {
    assert.equal(await channel.uploadImage(bytes, "sample.png"), null);
  }

  assert.equal(http.uploaded.length, 6);
  for (const item of http.uploaded) {
    assert.equal(item.imageType, "message");
    assert.deepEqual(item.bytes, bytes);
  }
});
