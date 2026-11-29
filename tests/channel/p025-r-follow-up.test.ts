import assert from "node:assert/strict";
import test from "node:test";
import axios from "axios";
import { createFeishuDeps, FeishuChannel } from "../../server/channel/feishu/feishu-channel.ts";
import { loadLark, type LarkModule } from "../../server/channel/feishu/runtime-loader.ts";
import { UserFacingError } from "../../server/core/errors.ts";

const credentials = { appId: "cli_0000000000000012", appSecret: "example-secret" };

type CapturedRequest = {
  method: string;
  url: string;
  data: unknown;
  headers: Record<string, unknown>;
  signal?: AbortSignal;
};

async function createRealSdkChannel(
  handler: (req: CapturedRequest) => Promise<{ status?: number; body?: unknown; headers?: Record<string, string>; throwValue?: unknown }>,
) {
  const lark = await loadLark();
  const requests: CapturedRequest[] = [];
  const http = axios.create({
    adapter: async config => {
      const url = String(config.url ?? "");
      const method = String(config.method ?? "GET").toUpperCase();
      const rawData = typeof config.data === "string" ? JSON.parse(config.data) : config.data;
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
        data: rawData,
        headers: (config.headers ?? {}) as Record<string, unknown>,
        signal: config.signal as AbortSignal | undefined,
      };
      requests.push(captured);
      const outcome = await handler(captured);
      if ("throwValue" in outcome) throw outcome.throwValue;
      const status = outcome.status ?? 200;
      const response = {
        status,
        statusText: status >= 400 ? "Error" : "OK",
        headers: outcome.headers ?? {},
        config,
        data: outcome.body ?? { code: 0, msg: "success", data: {} },
      };
      if (status >= 400) {
        const err = Object.assign(new Error(`Request failed with status code ${status}`), {
          isAxiosError: true,
          config,
          response,
        });
        throw err;
      }
      return response;
    },
  });
  http.interceptors.response.use(res => res.data);
  const sdk = { ...lark, defaultHttpInstance: http } as unknown as LarkModule;
  const deps = createFeishuDeps(sdk);
  const channel = new FeishuChannel(credentials, deps);
  return { channel, requests };
}

test("R-12 FeishuChannel.pushFollowUp sends official POST request and maps non-0 codes to error codes", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  const nextResponses: Array<{ status?: number; body?: unknown; headers?: Record<string, string>; throwValue?: unknown }> = [
    { status: 200, body: { code: 0, msg: "success", data: {} } },
    { status: 200, body: { code: 230001, msg: "invalid message" } },
    { status: 400, body: { code: 230002, msg: "message expired" } },
    { status: 200, body: { code: 99991400, msg: "rate limited" } },
    { status: 429, body: { code: 230020, msg: "too many requests" } },
    { status: 200, body: { code: 99991663, msg: "token invalid" } },
    { throwValue: new Error("ECONNRESET") },
    { throwValue: undefined },
    { throwValue: "raw-network-string" },
  ];

  const { channel, requests } = await createRealSdkChannel(async () => nextResponses.shift() ?? { body: { code: 0 } });
  t.after(async () => { await channel.stop(); });

  assert.equal(typeof channel.pushFollowUp, "function", "FeishuChannel must expose pushFollowUp");

  // 1. Success: verify exact official HTTP method, URL path, and JSON body.
  await channel.pushFollowUp("om_msg_123", ["继续", "总结一下", "说详细点"]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, "POST");
  assert.equal(requests[0].url, "https://open.feishu.cn/open-apis/im/v1/messages/om_msg_123/push_follow_up");
  assert.deepEqual(requests[0].data, {
    follow_ups: [
      { content: "继续" },
      { content: "总结一下" },
      { content: "说详细点" },
    ],
  });

  // 2. Non-0 business code on HTTP 200 -> UserFacingError("FEISHU_REJECTED") with Feishu code detail.
  await assert.rejects(
    () => channel.pushFollowUp("om_msg_200_err", ["Continue"]),
    (err: unknown) => err instanceof UserFacingError && err.code === "FEISHU_REJECTED" && err.message === "FEISHU_230001",
  );

  // 3. Non-0 business code on HTTP 4xx Axios error -> UserFacingError("FEISHU_REJECTED").
  await assert.rejects(
    () => channel.pushFollowUp("om_msg_400_err", ["Continue"]),
    (err: unknown) => err instanceof UserFacingError && err.code === "FEISHU_REJECTED" && err.message === "FEISHU_230002",
  );

  // 4. Rate-limit business code -> UserFacingError("FEISHU_RATE_LIMIT").
  await assert.rejects(
    () => channel.pushFollowUp("om_msg_rl_code", ["Continue"]),
    (err: unknown) => err instanceof UserFacingError && err.code === "FEISHU_RATE_LIMIT",
  );

  // 5. HTTP 429 -> UserFacingError("FEISHU_RATE_LIMIT").
  await assert.rejects(
    () => channel.pushFollowUp("om_msg_rl_http", ["Continue"]),
    (err: unknown) => err instanceof UserFacingError && err.code === "FEISHU_RATE_LIMIT",
  );

  // 6. Auth error code -> UserFacingError("FEISHU_AUTH").
  await assert.rejects(
    () => channel.pushFollowUp("om_msg_auth_err", ["Continue"]),
    (err: unknown) => err instanceof UserFacingError && err.code === "FEISHU_AUTH" && err.message === "FEISHU_99991663",
  );

  // 7. Network Error / non-Error throws -> UserFacingError("FEISHU_UNAVAILABLE").
  for (const id of ["om_msg_net", "om_msg_undef", "om_msg_str"]) {
    await assert.rejects(
      () => channel.pushFollowUp(id, ["Continue"]),
      (err: unknown) => err instanceof UserFacingError && err.code === "FEISHU_UNAVAILABLE",
    );
  }

  // 8. Pre-aborted signal -> rejects with STOPPED without sending any HTTP request.
  const countBeforeAbort = requests.length;
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => channel.pushFollowUp("om_msg_aborted", ["Continue"], controller.signal),
    (err: unknown) => err instanceof UserFacingError && err.code === "STOPPED",
  );
  assert.equal(requests.length, countBeforeAbort);

  // 9. Silent client: SDK error logger must not emit diagnostics directly.
  assert.equal(warn.mock.callCount(), 0);
});
