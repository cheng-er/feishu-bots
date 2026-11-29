import assert from "node:assert/strict";
import test from "node:test";
import axios from "axios";
import {
  createFeishuDeps,
  FeishuChannel,
  sendReplyWithLongFileSupport,
} from "../../server/channel/feishu/feishu-channel.ts";
import { createThreadDestinationMap } from "../../server/channel/feishu/thread-reply.ts";
import { loadLark, type LarkModule } from "../../server/channel/feishu/runtime-loader.ts";
import { applyCardResult } from "../../server/core/jobs.ts";
import { extractReplySummary } from "../../server/core/render.ts";
import { zhCN } from "../../shared/i18n/zh-CN.ts";
import type { Job } from "../../shared/state.ts";

const credentials = { appId: "cli_0000000000000309", appSecret: "example-secret" };
const now = "2026-11-29T14:33:00.000Z";
const richLong = "甲".repeat(23000) + "（尾）";

type CapturedRequest = {
  method: string;
  url: string;
  params: Record<string, unknown>;
  data: Record<string, unknown>;
};

async function createRealSdkChannel(
  handler: (req: CapturedRequest) => Promise<{ status?: number; body?: Record<string, unknown> }>,
) {
  const lark = await loadLark();
  const requests: CapturedRequest[] = [];
  const http = axios.create({
    adapter: async config => {
      const url = String(config.url ?? "");
      const method = String(config.method ?? "GET").toUpperCase();
      const data = typeof config.data === "string"
        ? JSON.parse(config.data) as Record<string, unknown>
        : (config.data ?? {}) as Record<string, unknown>;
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
        params: (config.params ?? {}) as Record<string, unknown>,
        data,
      };
      requests.push(captured);
      const outcome = await handler(captured);
      const status = outcome.status ?? 200;
      const response = {
        status,
        statusText: status >= 400 ? "Error" : "OK",
        headers: {},
        config,
        data: outcome.body ?? { code: 0, data: { message_id: `om_out_${requests.length}` } },
      };
      if (status >= 400) {
        throw Object.assign(new Error(`Request failed with status code ${status}`), {
          isAxiosError: true,
          config,
          response,
        });
      }
      return response;
    },
  });
  http.interceptors.response.use(res =>
    (res.config as Record<string, unknown>).$return_headers ? res : res.data,
  );
  const sdk = { ...lark, defaultHttpInstance: http } as unknown as LarkModule;
  const channel = new FeishuChannel(credentials, createFeishuDeps(sdk));
  return { channel, requests };
}

function makeLongJob(id: string, chatId: string): Job {
  return {
    id,
    chatId,
    agentId: "agent_mock",
    text: "p",
    createdAt: now,
    dispatch: "sent",
    after: { epoch: "e1", seq: 0 },
    card: null,
    reply: {
      text: richLong,
      outcome: "reply",
      cardsSent: 0,
      nextAt: now,
      attempts: 0,
      messageId: null,
      code: null,
      state: "pending",
    },
  };
}

function toTrace(requests: readonly CapturedRequest[]) {
  return requests.map(r => [
    r.method,
    r.url.replace(/^https:\/\/open\.feishu\.cn\/open-apis/, ""),
    (r.data.msg_type as string | undefined) ?? null,
    (r.data.reply_in_thread as boolean | undefined) ?? null,
    (r.data.receive_id as string | undefined) ?? null,
  ]);
}

test("ZR-04-R2-01 真实 SDK 群话题正常路径：首卡与文件在同一话题 /reply 后原地 PATCH 首卡", async t => {
  const { channel, requests } = await createRealSdkChannel(async () => ({}));
  t.after(() => channel.stop());
  channel.uploadMedia = async input => {
    assert.equal(Buffer.from(input.bytes).toString("utf8"), richLong);
    return { kind: "uploaded", key: "file-key-local" };
  };

  const id = "om_question_1";
  const chatId = "oc_group_1";
  const map = createThreadDestinationMap();
  map.remember(id, { chatId, chatType: "group", messageId: id, threadId: "omt_1", rootId: "om_root" });
  const signal = new AbortController().signal;
  const cursors: Array<[number, string]> = [];
  let job = makeLongJob(id, chatId);

  const result = await sendReplyWithLongFileSupport({
    channel,
    job,
    texts: zhCN,
    now,
    signal,
    beforePost: () => true,
    replyTo: () => map.get(id),
    canSendFile: () => true,
    persist: async next => {
      job = next;
      cursors.push([next.reply!.cardsSent, next.reply!.state]);
    },
  });

  const trace = toTrace(requests);
  assert.deepEqual(trace, [
    ["POST", `/im/v1/messages/${id}/reply`, "interactive", true, null],
    ["POST", `/im/v1/messages/${id}/reply`, "file", true, null],
    ["PATCH", "/im/v1/messages/om_out_1", null, null, null],
  ]);
  assert.deepEqual(cursors, [[1, "pending"], [4, "sent"]]);
  assert.equal(result.settled?.reply?.state, "sent");
});

test("ZR-04-R2-02 真实 SDK 群话题拒收附件（230011）：禁止改发群主会话，照常在原话题续发第 2..n 页", async t => {
  const { channel, requests } = await createRealSdkChannel(async req => {
    if (req.data.msg_type === "file" && req.url.endsWith("/reply")) {
      return { body: { code: 230011, msg: "thread reply rejected" } };
    }
    return {};
  });
  t.after(() => channel.stop());
  channel.uploadMedia = async input => {
    assert.equal(Buffer.from(input.bytes).toString("utf8"), richLong);
    return { kind: "uploaded", key: "file-key-local" };
  };

  const id = "om_question_1";
  const chatId = "oc_group_1";
  const map = createThreadDestinationMap();
  map.remember(id, { chatId, chatType: "group", messageId: id, threadId: "omt_1", rootId: "om_root" });
  const signal = new AbortController().signal;
  const cursors: Array<[number, string]> = [];
  let job = makeLongJob(id, chatId);

  const persist = async (next: Job) => {
    job = next;
    cursors.push([next.reply!.cardsSent, next.reply!.state]);
  };

  while (job.reply!.state === "pending") {
    const res = await sendReplyWithLongFileSupport({
      channel,
      job,
      texts: zhCN,
      now,
      signal,
      beforePost: () => true,
      replyTo: () => map.get(id),
      canSendFile: () => true,
      persist,
    });
    if (!res.settled) {
      await persist(applyCardResult(job, job.reply!.cardsSent, res.totalCards, res.result, now));
    }
  }

  const trace = toTrace(requests);
  assert.equal(
    trace.filter(r => r[1] === "/im/v1/messages").length,
    0,
    `must never fall back to main group chat POST, got ${JSON.stringify(trace)}`,
  );
  assert.deepEqual(trace, [
    ["POST", `/im/v1/messages/${id}/reply`, "interactive", true, null],
    ["POST", `/im/v1/messages/${id}/reply`, "file", true, null],
    ["POST", `/im/v1/messages/${id}/reply`, "interactive", true, null],
    ["POST", `/im/v1/messages/${id}/reply`, "interactive", true, null],
    ["POST", `/im/v1/messages/${id}/reply`, "interactive", true, null],
  ]);
  assert.deepEqual(cursors, [[1, "pending"], [2, "pending"], [3, "pending"], [4, "sent"]]);
});

test("ZR-04-R2-03 卡片续发在原话题消息被撤回后仍沿用 P025-R 现有规则退回群主会话，文件不单独改投", async t => {
  let cardReplyCalls = 0;
  const { channel, requests } = await createRealSdkChannel(async req => {
    if (req.data.msg_type === "file" && req.url.endsWith("/reply")) {
      return { body: { code: 230011, msg: "file reply rejected" } };
    }
    if (req.data.msg_type === "interactive" && req.url.endsWith("/reply")) {
      cardReplyCalls++;
      if (cardReplyCalls >= 2) {
        return { body: { code: 230011, msg: "root withdrawn before page 2" } };
      }
    }
    return {};
  });
  t.after(() => channel.stop());
  channel.uploadMedia = async () => ({ kind: "uploaded", key: "file-key-local" });

  const id = "om_question_withdrawn";
  const chatId = "oc_group_1";
  const map = createThreadDestinationMap();
  map.remember(id, { chatId, chatType: "group", messageId: id, threadId: "omt_1", rootId: "om_root" });
  const signal = new AbortController().signal;
  let job = makeLongJob(id, chatId);

  const persist = async (next: Job) => { job = next; };
  while (job.reply!.state === "pending") {
    const res = await sendReplyWithLongFileSupport({
      channel,
      job,
      texts: zhCN,
      now,
      signal,
      beforePost: () => true,
      replyTo: () => map.get(id),
      canSendFile: () => true,
      persist,
    });
    if (!res.settled) {
      await persist(applyCardResult(job, job.reply!.cardsSent, res.totalCards, res.result, now));
    }
  }

  const trace = toTrace(requests);
  assert.equal(
    trace.filter(r => r[2] === "file" && r[1] === "/im/v1/messages").length,
    0,
    "Z4 file must never be posted to main group chat",
  );
  assert.equal(
    trace.filter(r => r[2] === "interactive" && r[1] === "/im/v1/messages").length,
    3,
    "cards 2..4 still follow existing P025-R card fallback once thread reply is rejected for cards",
  );
});

test("ZR-08-R2-01 摘要用函数还原行内代码：$& / $1 / $$ 原样保留不被展开", () => {
  assert.equal(extractReplySummary("运行 `x $& y`。"), "运行 x $& y。");
  assert.equal(extractReplySummary("模板 `` $1 $$ $' $` ``。"), "模板 $1 $$ $' $`。");
});

test("ZR-08-R2-02 摘要原样保留行内代码内部连续空格，仅折叠代码外连续空白", () => {
  assert.equal(extractReplySummary("运行 `a  b`。"), "运行 a  b。");
  assert.equal(extractReplySummary("运行   `a   b`   与  **重点**。"), "运行 a   b 与 重点。");
});

test("ZR-08-R2-03 摘要按同长度完整反引号串配对：双反引号包反引号与内含更长反引号串均原样保留", () => {
  assert.equal(extractReplySummary("运行 `` `foo` ``。"), "运行 `foo`。");
  assert.equal(extractReplySummary("运行 ``a `foo` b``。"), "运行 a `foo` b。");
  assert.equal(extractReplySummary("运行 ``a ``` b``。"), "运行 a ``` b。");
});
