import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as tick, setTimeout as delay } from "node:timers/promises";
import axios from "axios";
import { createRoleRuntime, createRuntime } from "../../server/runtime.ts";
import { createFeishuDeps, FeishuChannel, type FeishuDeps } from "../../server/channel/feishu/feishu-channel.ts";
import { resetReplyFollowUpStateForTest } from "../../server/channel/feishu/follow-up.ts";
import { loadLark, type LarkModule } from "../../server/channel/feishu/runtime-loader.ts";
import { writeAppSecret } from "../../server/store/secret-store.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import type { Job } from "../../shared/state.ts";
import type { Locale } from "../../shared/settings.ts";
import type { PreferenceSource } from "../../server/settings/preferences.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { FakeLark, wireEvent } from "../fakes/fake-lark.ts";
import { readJsonIfPresent } from "../helpers/wait.ts";

const larkMod = await loadLark();

type ReplyCall = {
  messageId: string;
  msgType: string;
  content: Record<string, unknown>;
  replyInThread?: boolean;
  uuid?: string;
};

type CreateCall = {
  chatId: string;
  msgType: string;
  content: Record<string, unknown>;
  uuid?: string;
};

function attachThreadSpy(
  lark: FakeLark,
  opts: {
    onReply?: (call: ReplyCall) => unknown | Promise<unknown>;
    onCreate?: (call: CreateCall) => unknown | Promise<unknown>;
  } = {},
) {
  const replies: ReplyCall[] = [];
  const creates: CreateCall[] = [];
  const followUps: Array<{ messageId: string; contents: string[] }> = [];
  const baseDeps = lark.deps;

  const deps: FeishuDeps = {
    ...baseDeps,
    supportsStopGuard: true,
    createClient: (cred, signal, purpose) => {
      const baseClient = baseDeps.createClient(cred, signal, purpose);
      const http = axios.create({
        adapter: async config => {
          const url = String(config.url ?? "");
          const data = typeof config.data === "string" ? JSON.parse(config.data) : (config.data ?? {});
          const replyMatch = /\/open-apis\/im\/v1\/messages\/([^/]+)\/reply$/.exec(url);
          if (replyMatch) {
            const call: ReplyCall = {
              messageId: decodeURIComponent(replyMatch[1]),
              msgType: data.msg_type,
              content: typeof data.content === "string" ? JSON.parse(data.content) : data.content,
              replyInThread: data.reply_in_thread,
              uuid: data.uuid,
            };
            replies.push(call);
            const custom = opts.onReply ? await opts.onReply(call) : undefined;
            const res = custom !== undefined ? custom : { code: 0, data: { message_id: `om_rep_${replies.length}`, thread_id: "omt_1" } };
            return { status: 200, statusText: "OK", headers: {}, config, data: res };
          }
          const call: CreateCall = {
            chatId: data.receive_id,
            msgType: data.msg_type,
            content: typeof data.content === "string" ? JSON.parse(data.content) : data.content,
            uuid: data.uuid,
          };
          creates.push(call);
          const custom = opts.onCreate ? await opts.onCreate(call) : undefined;
          const res = custom !== undefined ? custom : { code: 0, data: { message_id: `om_crt_${creates.length}` } };
          return { status: 200, statusText: "OK", headers: {}, config, data: res };
        },
      });
      http.interceptors.response.use(r => r.data);
      class SpyClient {
        constructor(options: { httpInstance: { request(o: object): Promise<unknown> } }) {
          baseClient.im.v1.message.create = ({ data }) =>
            options.httpInstance.request({ method: "POST", url: "/open-apis/im/v1/messages", data });
          (baseClient.im.v1.message as Record<string, unknown>).reply = ({ path, data }: { path: { message_id: string }; data: object }) =>
            options.httpInstance.request({
              method: "POST",
              url: `/open-apis/im/v1/messages/${encodeURIComponent(path.message_id)}/reply`,
              data,
            });
          baseClient.im.v1.message.pushFollowUp = async ({ path, data }) => {
            followUps.push({ messageId: path.message_id, contents: data.follow_ups.map(f => f.content) });
            return { code: 0, msg: "success", data: {} };
          };
          return baseClient as unknown as SpyClient;
        }
      }
      const sdk = { ...larkMod, Client: SpyClient, defaultHttpInstance: http } as unknown as LarkModule;
      return createFeishuDeps(sdk).createClient(cred, signal, purpose);
    },
  };
  return { deps, replies, creates, followUps };
}

function prefsFor(locale: Locale): PreferenceSource {
  return {
    read: async () => ({ status: "ready", values: { locale } }),
    subscribe: () => () => {},
  } as unknown as PreferenceSource;
}

function inboundEvent(opts: {
  id: string;
  chatId: string;
  chatType: "group" | "p2p";
  text: string;
  mentions?: unknown[];
  threadId?: string;
  rootId?: string;
  appId?: string;
}) {
  const raw = wireEvent({
    sender: { sender_id: { open_id: "owner" }, sender_type: "user" },
    message: {
      message_id: opts.id,
      chat_id: opts.chatId,
      chat_type: opts.chatType,
      message_type: "text",
      create_time: "1767225600000",
      content: JSON.stringify({ text: opts.text }),
      mentions: opts.mentions ?? [],
      ...(opts.threadId ? { thread_id: opts.threadId } : {}),
      ...(opts.rootId ? { root_id: opts.rootId } : {}),
    },
  });
  return opts.appId ? { ...raw, header: { ...raw.header, app_id: opts.appId } } : raw;
}

async function singleFixture(
  t: TestContext,
  opts: {
    appId?: string;
    chatId?: string;
    statusCards?: boolean;
    streaming?: boolean;
    approvals?: boolean;
    onReply?: (call: ReplyCall) => unknown | Promise<unknown>;
    onCreate?: (call: CreateCall) => unknown | Promise<unknown>;
    seedJobs?: Job[];
  } = {},
) {
  resetReplyFollowUpStateForTest();
  const appId = opts.appId ?? "cli_0000000000000301";
  const chatId = opts.chatId ?? "oc_group_1";
  const home = await mkdtemp(join(tmpdir(), "p025r-thread-"));
  const root = join(home, "plugin-data", "feishu-bots");
  const clock = new FakeClock("2026-01-01T00:00:00.000Z");
  const lark = new FakeLark();
  const paseo = new FakePaseo(clock);
  paseo.receipts = true;
  const spy = attachThreadSpy(lark, { onReply: opts.onReply, onCreate: opts.onCreate });

  const store = new StateStore({ root });
  await store.load();
  await store.update(draft => {
    draft.bindings.push({ chatId, agentId: "agent-1", ownerOpenId: "owner", boundAt: clock.now() });
    if (opts.seedJobs) draft.jobs.push(...opts.seedJobs);
  });
  await writeAppSecret(root, { appId, appSecret: "example-secret" });

  const runtime = createRuntime({
    home,
    root,
    clock,
    preferences: prefsFor("zh-CN"),
    statusCards: opts.statusCards ?? true,
    streaming: opts.streaming ?? false,
    approvals: opts.approvals ?? false,
    connect: async () => paseo,
    channel: cred => new FeishuChannel(cred, spy.deps),
  });
  t.after(async () => {
    resetReplyFollowUpStateForTest();
    await runtime.stop();
    await rm(home, { recursive: true, force: true });
  });
  await runtime.start();

  async function until(cond: () => boolean, timeoutMs = 15_000) {
    const end = performance.now() + timeoutMs;
    while (!cond() && performance.now() < end) {
      clock.advance(0);
      await tick();
    }
    assert.ok(cond(), "condition did not become true");
  }

  return {
    appId,
    chatId,
    file: join(root, "state.json"),
    clock,
    lark,
    paseo,
    replies: spy.replies,
    creates: spy.creates,
    followUps: spy.followUps,
    runtime,
    until,
    async emit(raw: ReturnType<typeof wireEvent>) {
      assert.deepEqual(await lark.emit(raw), { acked: true });
    },
    async done() {
      await until(() => runtime.status().pendingJobs === 0);
      await tick();
    },
  };
}

async function roleGroupFixture(
  t: TestContext,
  opts: {
    appId?: string;
    onReply?: (call: ReplyCall) => unknown | Promise<unknown>;
    seedJobs?: Job[];
  } = {},
) {
  resetReplyFollowUpStateForTest();
  const appId = opts.appId ?? "cli_0000000000000308";
  const now = "2026-01-01T00:00:00.000Z";
  const root = await mkdtemp(join(tmpdir(), "p025r-role-thread-"));
  const clock = new FakeClock(now);
  const lark = new FakeLark();
  lark.botInfo = { code: 0, bot: { open_id: "bot-role" } };
  const paseo = new FakePaseo(clock);
  paseo.receipts = true;
  const spy = attachThreadSpy(lark, { onReply: opts.onReply });

  const storage = assembleStorage(root, appId);
  await storage.secrets.write({ appId, appSecret: "example-secret" });
  await storage.state.update(draft => {
    draft.f6AppId = appId;
    draft.verifiedFeishuIdentity = { appId, openId: "owner", verifiedAt: now };
    draft.bindings.push({ chatId: "oc_role_grp", agentId: "agent-role", ownerOpenId: "owner", boundAt: now });
    if (opts.seedJobs) draft.jobs.push(...opts.seedJobs);
  });
  await storage.close();

  const role = {
    appId,
    name: "Role Bot",
    description: "",
    enabled: true,
    origin: "import" as const,
    managedBy: { appId: "cli_00000000000003ff", openId: "owner" },
    target: { agentId: "agent-role", ownerOpenId: "owner", boundAt: now, cwd: root },
  };
  const activeStorage = assembleStorage(root, appId);
  const runtime = createRoleRuntime(role, activeStorage, {
    home: root,
    clock,
    statusCards: true,
    mediaLocale: () => "zh-CN",
    claimApplication: async () => async () => {},
    feishuForApp: async () => spy.deps,
    connectRole: async () => ({
      connected: () => true,
      close: async () => {},
      agent: paseo,
    }),
  });
  t.after(async () => {
    resetReplyFollowUpStateForTest();
    await runtime.stop();
    await activeStorage.close();
    await rm(root, { recursive: true, force: true });
  });
  await runtime.start();

  const file = join(root, "apps", appId, "state.json");
  async function until(cond: () => boolean, timeoutMs = 15_000) {
    const end = performance.now() + timeoutMs;
    while (!cond() && performance.now() < end) {
      clock.advance(0);
      await delay(10);
    }
    assert.ok(cond(), "condition did not become true");
  }
  async function untilSaved(pred: (state: { jobs: Job[] }) => boolean, timeoutMs = 15_000): Promise<{ jobs: Job[] }> {
    const end = performance.now() + timeoutMs;
    let last: { jobs: Job[] } = { jobs: [] };
    while (performance.now() < end) {
      clock.advance(0);
      const next = await readJsonIfPresent<{ jobs: Job[] }>(file);
      if (next) {
        last = next;
        if (pred(last)) return last;
      }
      await delay(10);
    }
    last = JSON.parse(await readFile(file, "utf8")) as { jobs: Job[] };
    assert.ok(pred(last), "saved state condition did not become true");
    return last;
  }

  return {
    appId,
    file,
    clock,
    lark,
    paseo,
    replies: spy.replies,
    creates: spy.creates,
    followUps: spy.followUps,
    runtime,
    until,
    untilSaved,
    async emit(raw: ReturnType<typeof wireEvent>) {
      assert.deepEqual(await lark.emit(raw), { acked: true });
    },
  };
}

test("P025-R-G01 group @bot question sends status card (including streaming entity) via reply API with reply_in_thread=true", async t => {
  const f = await singleFixture(t, { appId: "cli_0000000000000301", statusCards: true, streaming: true });
  f.paseo.response = "群里话题回复";
  f.paseo.finish = "timeout";

  await f.emit(inboundEvent({
    id: "om_q_g01",
    chatId: f.chatId,
    chatType: "group",
    text: "@_bot 你好",
    mentions: [{ key: "@_bot", id: { open_id: "bot" }, mentioned_type: "bot" }],
  }));
  await f.until(() => f.replies.some(r => r.uuid?.startsWith("st:")) && f.paseo.waits >= 1 && f.clock.pending >= 1);
  f.paseo.finish = "idle";
  f.clock.advance(2000);
  await f.done();

  const statusReplies = f.replies.filter(r => r.uuid?.startsWith("st:"));
  assert.equal(statusReplies.length, 1);
  assert.equal(statusReplies[0].messageId, "om_q_g01");
  assert.equal(statusReplies[0].replyInThread, true);
  // Streaming card entity sends { type: "card", data: { card_id } } via reply API!
  assert.equal(statusReplies[0].content.type, "card");
  assert.equal(f.creates.length, 0, "group cards must use reply API, never create");
});

test("P025-R-G02 approval card and multi-page reply cards for same group question all reply into the same thread", async t => {
  const f = await singleFixture(t, { appId: "cli_0000000000000302", statusCards: true, approvals: true });
  f.paseo.response = "z".repeat(22_000);
  f.paseo.finish = "permission";
  f.paseo.pendingPermissionsByAgent.set("agent-1", [{
    id: "req-g02",
    kind: "tool",
    name: "Bash",
    title: "Run ls",
    description: "List files",
  }]);

  await f.emit(inboundEvent({
    id: "om_q_g02",
    chatId: f.chatId,
    chatType: "group",
    text: "@_bot 帮我跑命令",
    mentions: [{ key: "@_bot", id: { open_id: "bot" }, mentioned_type: "bot" }],
  }));

  // Wait until approval card is posted into the thread and wait poll is scheduled.
  await f.until(() => f.replies.some(r => r.uuid?.startsWith("ap:")) && f.paseo.waits >= 1 && f.clock.pending >= 1);
  const approvalCall = f.replies.find(r => r.uuid?.startsWith("ap:"))!;
  assert.equal(approvalCall.messageId, "om_q_g02");
  assert.equal(approvalCall.replyInThread, true);

  // Now resolve the permission and complete the turn with the 2-page reply.
  f.paseo.pendingPermissionsByAgent.delete("agent-1");
  f.paseo.finish = "idle";
  f.clock.advance(2000);
  await f.done();

  const replyCardCalls = f.replies.filter(r => r.uuid === "om_q_g02:0" || r.uuid === "om_q_g02:1");
  assert.equal(replyCardCalls.length, 2, "must send 2 reply card pages into the thread");
  for (const call of replyCardCalls) {
    assert.equal(call.messageId, "om_q_g02");
    assert.equal(call.replyInThread, true);
  }
  assert.equal(f.creates.length, 0);
});

test("P025-R-G03 private chat never uses reply API and stays completely unchanged", async t => {
  const f = await singleFixture(t, { appId: "cli_0000000000000303", chatId: "oc_dm_1", statusCards: true });
  f.paseo.response = "私聊回复";

  await f.emit(inboundEvent({
    id: "om_dm_g03",
    chatId: f.chatId,
    chatType: "p2p",
    text: "私聊问题",
  }));
  await f.done();

  assert.equal(f.replies.length, 0, "private chat must never use reply API");
  assert.ok(f.creates.some(c => c.uuid === "om_dm_g03:0"));
});

test("P025-R-G04 follow-up @bot question inside a thread replies to the new message and carries thread_id/root_id", async t => {
  const f = await singleFixture(t, { appId: "cli_0000000000000304", statusCards: true });
  f.paseo.response = "话题里的追问回答";
  f.paseo.finish = "timeout";

  await f.emit(inboundEvent({
    id: "om_in_thread_q2",
    chatId: f.chatId,
    chatType: "group",
    text: "@_bot 接着刚才说",
    mentions: [{ key: "@_bot", id: { open_id: "bot" }, mentioned_type: "bot" }],
    threadId: "omt_existing_99",
    rootId: "om_root_q1",
  }));
  await f.until(() => f.replies.some(r => r.uuid?.startsWith("st:")) && f.paseo.waits >= 1 && f.clock.pending >= 1);
  f.paseo.finish = "idle";
  f.clock.advance(2000);
  await f.done();

  const replyCall = f.replies.find(r => r.uuid === "om_in_thread_q2:0");
  assert.ok(replyCall, "reply card must be sent via reply API");
  assert.equal(replyCall.messageId, "om_in_thread_q2");
  assert.equal(replyCall.replyInThread, true);
  const statusCall = f.replies.find(r => r.uuid?.startsWith("st:"));
  assert.ok(statusCall);
  assert.equal(statusCall.messageId, "om_in_thread_q2");
  assert.equal(statusCall.replyInThread, true);
  assert.equal(f.creates.length, 0);
});

test("P025-R-G05 recalled question message falls back to direct group post with 1 diagnostic", async t => {
  const warnings: unknown[][] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => { warnings.push(args); });

  const f = await singleFixture(t, {
    appId: "cli_0000000000000305",
    statusCards: false,
    onReply: () => ({ code: 230011, msg: "message withdrawn" }),
  });
  f.paseo.response = "原消息已撤回但回答照常送达";

  await f.emit(inboundEvent({
    id: "om_recalled_g05",
    chatId: f.chatId,
    chatType: "group",
    text: "@_bot 问个问题",
    mentions: [{ key: "@_bot", id: { open_id: "bot" }, mentioned_type: "bot" }],
  }));
  await f.done();

  assert.equal(f.replies.length, 1);
  assert.equal(f.creates.length, 1);
  assert.equal(f.creates[0].chatId, f.chatId);
  assert.equal(f.creates[0].uuid, "om_recalled_g05:0");
  const saved = JSON.parse(await readFile(f.file, "utf8"));
  assert.equal(saved.jobs[0].reply?.state, "sent");
  const fbLogs = warnings.filter(w => (w[2] as Record<string, unknown>)?.operation === "reply.threadFallback");
  assert.equal(fbLogs.length, 1);
});

test("P025-R-G06 rate limit on reply API retries in-thread without falling back to direct group create", async t => {
  let first = true;
  const f = await singleFixture(t, {
    appId: "cli_0000000000000306",
    statusCards: false,
    onReply: () => {
      if (first) {
        first = false;
        return { code: 230020, msg: "rate limited" };
      }
      return { code: 0, data: { message_id: "om_rl_thread_ok" } };
    },
  });
  f.paseo.response = "限频后仍回进话题";

  await f.emit(inboundEvent({
    id: "om_rl_g06",
    chatId: f.chatId,
    chatType: "group",
    text: "@_bot 限频测试",
    mentions: [{ key: "@_bot", id: { open_id: "bot" }, mentioned_type: "bot" }],
  }));
  await f.until(() => f.replies.length === 1 && f.clock.pending > 0);
  f.clock.advance(1000);
  await f.done();

  assert.equal(f.creates.length, 0, "rate limit must NOT fall back to message.create");
  assert.equal(f.replies.length, 2, "must retry via reply API");
  assert.equal(f.replies[0].messageId, "om_rl_g06");
  assert.equal(f.replies[1].messageId, "om_rl_g06");
  assert.equal(f.replies[1].replyInThread, true);
  const saved = JSON.parse(await readFile(f.file, "utf8"));
  assert.equal(saved.jobs[0].reply?.state, "sent");
});

test("P025-R-G07 restarted plugin with in-flight group job falls back cleanly to direct group post without error", async t => {
  const now = "2026-01-01T00:00:00.000Z";
  const pendingJob: Job = {
    id: "om_restart_g07",
    chatId: "oc_group_1",
    agentId: "agent-1",
    text: "重启前的群提问",
    createdAt: now,
    dispatch: "sent",
    after: { epoch: "e1", seq: 0 },
    reply: {
      text: "重启后照常发到群里",
      state: "pending",
      attempts: 0,
      cardsSent: 0,
      nextAt: now,
      code: null,
      messageId: null,
      outcome: "reply",
    },
    card: null,
    boundAt: now,
    appId: "cli_0000000000000307",
    ownerOpenId: "owner",
  };
  const f = await singleFixture(t, {
    appId: "cli_0000000000000307",
    chatId: "oc_group_1",
    statusCards: true,
    seedJobs: [pendingJob],
  });
  await f.done();

  assert.equal(f.replies.length, 0, "restarted job has no in-memory thread target and must not guess");
  assert.ok(f.creates.some(c => c.uuid === "om_restart_g07:0" && c.chatId === "oc_group_1"));
  const saved = JSON.parse(await readFile(f.file, "utf8"));
  assert.equal(saved.jobs[0].reply?.state, "sent");
});

test("P025-R-G08 both single-app bound group and multi-bot role group reply in thread", async t => {
  // 1) Single-app bound group
  {
    const f = await singleFixture(t, { appId: "cli_0000000000000381", statusCards: true });
    f.paseo.response = "单应用群话题";
    f.paseo.finish = "timeout";
    await f.emit(inboundEvent({
      id: "om_g08_single",
      chatId: f.chatId,
      chatType: "group",
      text: "@_bot 单应用测试",
      mentions: [{ key: "@_bot", id: { open_id: "bot" }, mentioned_type: "bot" }],
    }));
    await f.until(() => f.replies.some(r => r.uuid?.startsWith("st:")) && f.paseo.waits >= 1 && f.clock.pending >= 1);
    f.paseo.finish = "idle";
    f.clock.advance(2000);
    await f.done();
    assert.ok(f.replies.some(r => r.uuid?.startsWith("st:") && r.messageId === "om_g08_single" && r.replyInThread === true));
    assert.ok(f.replies.some(r => r.uuid === "om_g08_single:0" && r.messageId === "om_g08_single" && r.replyInThread === true));
    assert.equal(f.creates.length, 0);
  }

  // 2) Multi-bot role group
  {
    const f = await roleGroupFixture(t, { appId: "cli_0000000000000382" });
    f.paseo.response = "多机器人角色群话题";
    f.paseo.finish = "timeout";
    await f.emit(inboundEvent({
      id: "om_g08_role",
      chatId: "oc_role_grp",
      chatType: "group",
      text: "@_bot 角色测试",
      mentions: [{ key: "@_bot", id: { open_id: "bot-role" }, mentioned_type: "bot" }],
      appId: f.appId,
    }));
    await f.until(() => f.replies.some(r => r.uuid?.startsWith("st:")) && f.clock.pending >= 1);
    f.paseo.finish = "idle";
    f.clock.advance(1000);
    await f.untilSaved(s => s.jobs[0]?.reply?.state === "sent");
    assert.ok(f.replies.some(r => r.uuid?.startsWith("st:") && r.messageId === "om_g08_role" && r.replyInThread === true));
    assert.ok(f.replies.some(r => r.uuid === "om_g08_role:0" && r.messageId === "om_g08_role" && r.replyInThread === true));
    assert.equal(f.creates.length, 0);
  }
});

test("P025-R-G10 group threaded reply still triggers 0 Stage 1 follow-up pushes", async t => {
  const f = await singleFixture(t, { appId: "cli_0000000000000310", statusCards: false });
  f.paseo.response = "群话题里不推跟随气泡";

  await f.emit(inboundEvent({
    id: "om_g10_grp",
    chatId: f.chatId,
    chatType: "group",
    text: "@_bot 群里问",
    mentions: [{ key: "@_bot", id: { open_id: "bot" }, mentioned_type: "bot" }],
  }));
  await f.done();
  await delay(30);

  assert.equal(f.replies.length, 1);
  assert.equal(f.replies[0].replyInThread, true);
  assert.equal(f.followUps.length, 0);
});

test("P025-R-RV01 restarted legacy partial reply resumes without duplicating accepted code", async t => {
  const { renderReply } = await import("../../server/core/render.ts");
  const now = "2026-01-01T00:00:00.000Z";
  const appId = "cli_0000000000000494";
  const chatId = "oc_group_1";
  const marker = "ALREADY_DELIVERED_CODE";
  const fence = "`".repeat(3);
  const code = [fence + "python", marker, ...Array.from({ length: 29 }, (_, i) => `step_${i} = ${i}`), fence].join("\n");
  const text = "A".repeat(17200) + "\n\n" + code + "\n\n" + "Z".repeat(17500) + "TAIL";
  const old = renderReply(text, { foldCode: false });
  assert.equal(old.length, 2);
  assert.ok(JSON.stringify(old[0]).includes(marker));

  const seed: Job = {
    id: "om_partial_old",
    chatId,
    agentId: "agent-1",
    text: "question",
    createdAt: now,
    dispatch: "sent",
    after: { epoch: "e1", seq: 0 },
    reply: {
      text,
      state: "pending",
      attempts: 0,
      cardsSent: 1,
      nextAt: now,
      code: null,
      messageId: "om_already_sent",
      outcome: "reply",
    },
    card: null,
    boundAt: now,
    appId,
    ownerOpenId: "owner",
  };
  const f = await singleFixture(t, { appId, chatId, statusCards: false, seedJobs: [seed] });
  await f.done();

  const cards = f.creates.filter(c => c.uuid?.startsWith(seed.id + ":"));
  assert.equal(f.replies.length, 0);
  assert.equal(cards.length, 1, "resumed reply must only deliver the unsent legacy tail");
  assert.equal(cards[0].uuid, "om_partial_old:1");
  assert.ok(!JSON.stringify(cards[0].content).includes(marker), "must not duplicate already-delivered code");
  assert.ok(JSON.stringify(cards[0].content).includes("TAIL"), "must deliver unsent tail");
});

test("P025-R-RV02 recalled group question falls back once across status card and multi-page replies with 1 diagnostic", async t => {
  const warnings: unknown[][] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => { warnings.push(args); });

  const f = await singleFixture(t, {
    appId: "cli_0000000000000492",
    statusCards: true,
    onReply: call =>
      call.messageId === "om_recalled_all_pages"
        ? { code: 230011, msg: "message withdrawn" }
        : undefined,
  });
  f.paseo.response = "z".repeat(22_000);
  f.paseo.finish = "timeout";

  await f.emit(inboundEvent({
    id: "om_recalled_all_pages",
    chatId: f.chatId,
    chatType: "group",
    text: "@_bot reply",
    mentions: [{ key: "@_bot", id: { open_id: "bot" }, mentioned_type: "bot" }],
  }));
  await f.until(() => f.creates.some(c => c.uuid === "st:om_recalled_all_pages") && f.paseo.waits >= 1 && f.clock.pending >= 1);
  f.paseo.finish = "idle";
  f.clock.advance(2000);
  await f.done();

  const saved = JSON.parse(await readFile(f.file, "utf8"));
  const logs = warnings.filter(w => (w[2] as Record<string, unknown>)?.operation === "reply.threadFallback");
  assert.equal(saved.jobs[0].reply?.state, "sent");
  assert.equal(f.replies.filter(r => r.messageId === "om_recalled_all_pages").length, 1, "must stop hitting /reply after first business error on same job");
  assert.deepEqual(
    f.creates.filter(c => c.uuid === "st:om_recalled_all_pages" || c.uuid?.startsWith("om_recalled_all_pages:")).map(c => c.uuid).sort(),
    ["om_recalled_all_pages:0", "om_recalled_all_pages:1", "st:om_recalled_all_pages"],
  );
  assert.equal(logs.length, 1, "must log reply.threadFallback only once for the same recalled job");

  // A subsequent new question in the same group must STILL use /reply (fallback decision is per-job only).
  f.paseo.response = "正常新问题回进话题";
  await f.emit(inboundEvent({
    id: "om_fresh_group_q",
    chatId: f.chatId,
    chatType: "group",
    text: "@_bot next",
    mentions: [{ key: "@_bot", id: { open_id: "bot" }, mentioned_type: "bot" }],
  }));
  await f.done();
  assert.ok(f.replies.some(r => r.messageId === "om_fresh_group_q" && r.uuid === "om_fresh_group_q:0" && r.replyInThread === true));
  assert.equal(f.creates.filter(c => c.uuid?.startsWith("om_fresh_group_q:")).length, 0);
});
