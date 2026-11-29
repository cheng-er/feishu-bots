import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as tick, setTimeout as delay } from "node:timers/promises";
import { createRoleRuntime, createRuntime } from "../../server/runtime.ts";
import { FeishuChannel, type FeishuDeps } from "../../server/channel/feishu/feishu-channel.ts";
import { resetReplyFollowUpStateForTest } from "../../server/channel/feishu/follow-up.ts";
import { writeAppSecret } from "../../server/store/secret-store.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { PluginStateSchema, type Job } from "../../shared/state.ts";
import type { Locale } from "../../shared/settings.ts";
import type { PreferenceSource } from "../../server/settings/preferences.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { FakeLark, wireEvent } from "../fakes/fake-lark.ts";
import { readJsonIfPresent } from "../helpers/wait.ts";

type FollowUpCall = {
  messageId: string;
  followUps: { content: string }[];
  signal?: AbortSignal;
};

function attachFollowUpSpy(
  lark: FakeLark,
  onPush?: (call: FollowUpCall) => unknown | Promise<unknown>,
) {
  const calls: FollowUpCall[] = [];
  const baseDeps = lark.deps;
  const deps: FeishuDeps = {
    ...baseDeps,
    createClient: (cred, signal, purpose) => {
      const client = baseDeps.createClient(cred, signal, purpose);
      client.im.v1.message.pushFollowUp = async ({ path, data }) => {
        const call: FollowUpCall = {
          messageId: path.message_id,
          followUps: data.follow_ups.map(entry => ({ content: entry.content })),
          signal,
        };
        calls.push(call);
        if (onPush) return await onPush(call);
        return { code: 0, msg: "success", data: {} };
      };
      return client;
    },
  };
  return { deps, calls };
}

function prefsFor(locale: Locale): PreferenceSource {
  return {
    read: async () => ({ status: "ready", values: { locale } }),
    subscribe: () => () => {},
  } as unknown as PreferenceSource;
}

function msgEvent(opts: {
  id?: string;
  chatId?: string;
  chatType: "p2p" | "group";
  senderOpenId?: string;
  text?: string;
  mentions?: unknown[];
  appId?: string;
}) {
  const raw = wireEvent({
    sender: { sender_id: { open_id: opts.senderOpenId ?? "owner" }, sender_type: "user" },
    message: {
      message_id: opts.id ?? "in-1",
      chat_id: opts.chatId ?? "chat-1",
      chat_type: opts.chatType,
      message_type: "text",
      create_time: "1767225600000",
      content: JSON.stringify({ text: opts.text ?? "hello" }),
      mentions: opts.mentions ?? [],
    },
  });
  return opts.appId ? { ...raw, header: { ...raw.header, app_id: opts.appId } } : raw;
}

async function singleAppFixture(
  t: TestContext,
  options: {
    appId?: string;
    locale?: Locale;
    chatId?: string;
    onPush?: (call: FollowUpCall) => unknown | Promise<unknown>;
    overrideChannelPush?: (channel: FeishuChannel) => void;
    statusCards?: boolean;
    seedJobs?: Job[];
  } = {},
) {
  resetReplyFollowUpStateForTest();
  const appId = options.appId ?? "cli_0000000000000001";
  const chatId = options.chatId ?? "chat-same-format";
  const home = await mkdtemp(join(tmpdir(), "p025r-single-"));
  const root = join(home, "plugin-data", "feishu-bots");
  const clock = new FakeClock("2026-01-01T00:00:00.000Z");
  const lark = new FakeLark();
  const paseo = new FakePaseo(clock);
  paseo.receipts = true;
  const spy = attachFollowUpSpy(lark, options.onPush);
  const store = new StateStore({ root });
  await store.load();
  await store.update(draft => {
    draft.bindings.push({ chatId, agentId: "agent-1", ownerOpenId: "owner", boundAt: clock.now() });
    if (options.seedJobs) draft.jobs.push(...options.seedJobs);
  });
  await writeAppSecret(root, { appId, appSecret: "example-secret" });

  let latestChannel: FeishuChannel | undefined;
  const make = () => createRuntime({
    home,
    root,
    clock,
    preferences: prefsFor(options.locale ?? "zh-CN"),
    statusCards: options.statusCards ?? false,
    connect: async () => paseo,
    channel: cred => {
      const ch = new FeishuChannel(cred, spy.deps);
      options.overrideChannelPush?.(ch);
      latestChannel = ch;
      return ch;
    },
  });
  let runtime = make();
  t.after(async () => {
    resetReplyFollowUpStateForTest();
    await runtime.stop();
    await rm(home, { recursive: true, force: true });
  });
  await runtime.start();

  const file = join(root, "state.json");
  async function until(condition: () => boolean, timeoutMs = 15_000) {
    const end = performance.now() + timeoutMs;
    while (!condition() && performance.now() < end) {
      clock.advance(0);
      await tick();
    }
    assert.ok(condition(), "condition did not become true");
  }
  async function untilSaved(
    pred: (state: { jobs: Job[] }) => boolean,
    opts: { timeoutMs?: number; advanceMs?: number } = {},
  ): Promise<{ jobs: Job[] }> {
    const end = performance.now() + (opts.timeoutMs ?? 15_000);
    let last: { jobs: Job[] } = { jobs: [] };
    while (performance.now() < end) {
      if (opts.advanceMs) clock.advance(opts.advanceMs);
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
    chatId,
    root,
    file,
    clock,
    lark,
    paseo,
    followUps: spy.calls,
    get runtime() { return runtime; },
    get channel() { return latestChannel; },
    replies: () => lark.sent.filter(c => !c.uuid.startsWith("st:") && !c.uuid.startsWith("stop:") && !c.uuid.startsWith("fs-")),
    until,
    untilSaved,
    async emit(raw: ReturnType<typeof wireEvent>) {
      assert.deepEqual(await lark.emit(raw), { acked: true });
    },
    async done() {
      await until(() => runtime.status().pendingJobs === 0);
      await tick();
    },
    async restart() {
      await runtime.stop();
      runtime = make();
      await runtime.start();
    },
  };
}

async function roleFixture(
  t: TestContext,
  options: {
    appId?: string;
    locale?: Locale;
    onPush?: (call: FollowUpCall) => unknown | Promise<unknown>;
    seedJobs?: Job[];
  } = {},
) {
  resetReplyFollowUpStateForTest();
  const appId = options.appId ?? "cli_00000000000000a0";
  const now = "2026-01-01T00:00:00.000Z";
  const root = await mkdtemp(join(tmpdir(), "p025r-role-"));
  const clock = new FakeClock(now);
  const lark = new FakeLark();
  lark.botInfo = { code: 0, bot: { open_id: "bot-role" } };
  const paseo = new FakePaseo(clock);
  paseo.receipts = true;
  const spy = attachFollowUpSpy(lark, options.onPush);

  const storage = assembleStorage(root, appId);
  await storage.secrets.write({ appId, appSecret: "example-secret" });
  await storage.state.update(draft => {
    draft.f6AppId = appId;
    draft.verifiedFeishuIdentity = { appId, openId: "owner", verifiedAt: now };
    draft.bindings.push({ chatId: "group-chat", agentId: "agent-role", ownerOpenId: "owner", boundAt: now });
    if (options.seedJobs) draft.jobs.push(...options.seedJobs);
  });
  await storage.close();

  const role = {
    appId,
    name: "Role Bot",
    description: "",
    enabled: true,
    origin: "import" as const,
    managedBy: { appId: "cli_00000000000000ff", openId: "owner" },
    target: { agentId: "agent-role", ownerOpenId: "owner", boundAt: now, cwd: root },
  };
  let activeStorage = assembleStorage(root, appId);
  const make = () => createRoleRuntime(role, activeStorage, {
    home: root,
    clock,
    statusCards: false,
    mediaLocale: () => options.locale ?? "zh-CN",
    claimApplication: async () => async () => {},
    feishuForApp: async () => spy.deps,
    connectRole: async () => ({
      connected: () => true,
      close: async () => {},
      agent: paseo,
    }),
  });
  let runtime = make();
  t.after(async () => {
    resetReplyFollowUpStateForTest();
    await runtime.stop();
    await activeStorage.close();
    await rm(root, { recursive: true, force: true });
  });
  await runtime.start();

  const file = join(root, "apps", appId, "state.json");
  async function until(condition: () => boolean, timeoutMs = 15_000) {
    const end = performance.now() + timeoutMs;
    while (!condition() && performance.now() < end) {
      clock.advance(0);
      await delay(10);
    }
    assert.ok(condition(), "condition did not become true");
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
    now,
    root,
    file,
    clock,
    lark,
    paseo,
    followUps: spy.calls,
    get runtime() { return runtime; },
    replies: () => lark.sent.filter(c => !c.uuid.startsWith("st:") && !c.uuid.startsWith("stop:")),
    until,
    untilSaved,
    async emit(raw: ReturnType<typeof wireEvent>) {
      assert.deepEqual(await lark.emit(raw), { acked: true });
    },
    async restart() {
      await runtime.stop();
      await activeStorage.close();
      activeStorage = assembleStorage(root, appId);
      runtime = make();
      await runtime.start();
    },
  };
}

test("R-01 private single-page reply pushes 3 Chinese follow-ups strictly after reply succeeds", async t => {
  const timeline: string[] = [];
  const f = await singleAppFixture(t, {
    appId: "cli_0000000000000001",
    locale: "zh-CN",
    onPush: call => {
      timeline.push(`pushFollowUp:${call.messageId}`);
      return { code: 0, msg: "success", data: {} };
    },
  });
  f.paseo.response = "你好，这是回答。";
  f.lark.onSend = req => {
    timeline.push(`sendCard:${req.uuid}`);
    return { code: 0, data: { message_id: "om_reply_single_1" } };
  };

  await f.emit(msgEvent({ id: "m-r01", chatId: f.chatId, chatType: "p2p", text: "问一个问题" }));
  await f.done();
  await f.until(() => f.followUps.length === 1);

  assert.equal(f.replies().length, 1);
  assert.equal(f.followUps.length, 1);
  assert.equal(f.followUps[0].messageId, "om_reply_single_1");
  assert.deepEqual(f.followUps[0].followUps, [
    { content: "继续" },
    { content: "总结一下" },
    { content: "说详细点" },
  ]);
  assert.deepEqual(timeline, ["sendCard:m-r01:0", "pushFollowUp:om_reply_single_1"]);

  // Storage format must remain strictly unchanged (d8a0d05 schema).
  const saved = PluginStateSchema.parse(JSON.parse(await readFile(f.file, "utf8")));
  assert.equal(saved.jobs[0].reply?.state, "sent");
});

test("R-02 private 3-page reply pushes follow-ups once on the 3rd page messageId", async t => {
  const events: string[] = [];
  const f = await singleAppFixture(t, {
    appId: "cli_0000000000000002",
    locale: "zh-CN",
    onPush: call => {
      events.push(`push:${call.messageId}`);
      return { code: 0, data: {} };
    },
  });
  // ~42 KB ASCII splits into exactly 3 cards at the 18 KB card budget.
  f.paseo.response = "a".repeat(42_000);
  let page = 0;
  f.lark.onSend = () => {
    page++;
    const id = `om_page_${page}`;
    events.push(`send:${id}`);
    return { code: 0, data: { message_id: id } };
  };

  await f.emit(msgEvent({ id: "m-r02", chatId: f.chatId, chatType: "p2p", text: "长回答" }));
  await f.done();
  await f.until(() => f.followUps.length === 1);

  assert.equal(f.replies().length, 3);
  assert.equal(f.followUps.length, 1);
  assert.equal(f.followUps[0].messageId, "om_page_3");
  assert.deepEqual(events, ["send:om_page_1", "send:om_page_2", "send:om_page_3", "push:om_page_3"]);
});

test("R-03 group chat reply never pushes follow-ups", async t => {
  const f = await singleAppFixture(t, {
    appId: "cli_0000000000000003",
    locale: "zh-CN",
    chatId: "chat-same-format",
  });
  f.paseo.response = "群里的回答";
  await f.emit(msgEvent({
    id: "m-r03",
    chatId: f.chatId,
    chatType: "group",
    text: "@_bot hello",
    mentions: [{ key: "@_bot", id: { open_id: "bot" }, mentioned_type: "bot" }],
  }));
  await f.done();
  await delay(30);

  assert.equal(f.replies().length, 1);
  assert.equal(f.followUps.length, 0);
});

test("R-04 private interrupted, error, and stopped tasks never push follow-ups", async t => {
  // 1) Interrupted outcome
  {
    const f = await singleAppFixture(t, { appId: "cli_0000000000000041", locale: "zh-CN" });
    f.paseo.finish = "interrupted";
    await f.emit(msgEvent({ id: "m-r04-int", chatId: f.chatId, chatType: "p2p", text: "中断测试" }));
    await f.done();
    await delay(30);
    const saved = JSON.parse(await readFile(f.file, "utf8"));
    assert.equal(saved.jobs[0].reply?.outcome, "interrupted");
    assert.equal(saved.jobs[0].reply?.state, "sent");
    assert.equal(f.followUps.length, 0);
  }

  // 2) Error outcome (archived agent)
  {
    const f = await singleAppFixture(t, { appId: "cli_0000000000000042", locale: "zh-CN" });
    f.paseo.archived = true;
    await f.emit(msgEvent({ id: "m-r04-err", chatId: f.chatId, chatType: "p2p", text: "出错测试" }));
    await f.done();
    await delay(30);
    const saved = JSON.parse(await readFile(f.file, "utf8"));
    assert.equal(saved.jobs[0].reply?.outcome, "error");
    assert.equal(saved.jobs[0].reply?.state, "sent");
    assert.equal(f.followUps.length, 0);
  }

  // 3) Stopped task via stop command ("停止")
  {
    const f = await singleAppFixture(t, { appId: "cli_0000000000000043", locale: "zh-CN" });
    f.paseo.finish = "timeout";
    f.paseo.busy = true;
    await f.emit(msgEvent({ id: "m-r04-stop", chatId: f.chatId, chatType: "p2p", text: "运行中的任务" }));
    await f.until(() => f.paseo.calls.length === 1);
    await f.emit(msgEvent({ id: "m-r04-stop-cmd", chatId: f.chatId, chatType: "p2p", text: "停止" }));
    await f.until(() => {
      const saved = f.lark.sent.filter(c => c.uuid.startsWith("stop:"));
      return saved.length > 0;
    });
    await delay(30);
    assert.equal(f.followUps.length, 0);
  }
});

test("R-05 private 3-page reply failing on page 2 does not push follow-ups", async t => {
  const f = await singleAppFixture(t, { appId: "cli_0000000000000005", locale: "zh-CN" });
  f.paseo.response = "b".repeat(42_000);
  let calls = 0;
  f.lark.onSend = () => {
    calls++;
    if (calls === 1) return { code: 0, data: { message_id: "om_p1" } };
    return { code: 230001, msg: "rejected page 2" };
  };

  await f.emit(msgEvent({ id: "m-r05", chatId: f.chatId, chatType: "p2p", text: "第二页失败" }));
  await f.done();
  await delay(30);

  const saved = JSON.parse(await readFile(f.file, "utf8"));
  assert.equal(saved.jobs[0].reply?.state, "failed");
  assert.equal(saved.jobs[0].reply?.cardsSent, 1);
  assert.equal(f.followUps.length, 0);
});

test("R-06 Feishu business error on push is swallowed, reply stays sent, diagnostic logged once per app", async t => {
  const warnings: unknown[][] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => { warnings.push(args); });

  const f = await singleAppFixture(t, {
    appId: "cli_0000000000000006",
    locale: "zh-CN",
    onPush: () => ({ code: 230001, msg: "message too old" }),
  });

  f.paseo.response = "第一次回答";
  await f.emit(msgEvent({ id: "m-r06-1", chatId: f.chatId, chatType: "p2p", text: "第一问" }));
  await f.done();
  await f.until(() =>
    f.followUps.length === 1 &&
    warnings.some(w => w[0] === "[feishu-bots]" && (w[2] as Record<string, unknown>)?.operation === "reply.followUp"),
  );

  let saved = JSON.parse(await readFile(f.file, "utf8"));
  assert.equal(saved.jobs[0].reply?.state, "sent");
  assert.equal(f.followUps.length, 1);
  const firstLogs = warnings.filter(w => w[0] === "[feishu-bots]" && (w[2] as Record<string, unknown>)?.operation === "reply.followUp");
  assert.equal(firstLogs.length, 1);
  assert.equal(firstLogs[0][1], "FEISHU_REJECTED");

  // Second failure on the same app must NOT add another diagnostic log, and must not retry.
  f.paseo.response = "第二次回答";
  await f.emit(msgEvent({ id: "m-r06-2", chatId: f.chatId, chatType: "p2p", text: "第二问" }));
  await f.done();
  await f.until(() => f.followUps.length === 2);
  await tick();
  await delay(20);

  saved = JSON.parse(await readFile(f.file, "utf8"));
  assert.equal(saved.jobs[1].reply?.state, "sent");
  assert.equal(f.followUps.length, 2);
  const secondLogs = warnings.filter(w => w[0] === "[feishu-bots]" && (w[2] as Record<string, unknown>)?.operation === "reply.followUp");
  assert.equal(secondLogs.length, 1);
});

test("R-07 non-Error throws (undefined and string) during follow-up push are swallowed and logged once per app", async t => {
  const warnings: unknown[][] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => { warnings.push(args); });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => { process.off("unhandledRejection", onUnhandled); });

  let attempt = 0;
  const f = await singleAppFixture(t, {
    appId: "cli_0000000000000007",
    locale: "zh-CN",
    overrideChannelPush: ch => {
      ch.pushFollowUp = async () => {
        attempt++;
        if (attempt === 1) throw undefined;
        throw "raw string rejection";
      };
    },
  });

  f.paseo.response = "回答1";
  await f.emit(msgEvent({ id: "m-r07-1", chatId: f.chatId, chatType: "p2p", text: "问题1" }));
  await f.done();
  await f.until(() =>
    attempt === 1 &&
    warnings.some(w => w[0] === "[feishu-bots]" && (w[2] as Record<string, unknown>)?.operation === "reply.followUp"),
  );

  let saved = JSON.parse(await readFile(f.file, "utf8"));
  assert.equal(saved.jobs[0].reply?.state, "sent");
  const logs1 = warnings.filter(w => w[0] === "[feishu-bots]" && (w[2] as Record<string, unknown>)?.operation === "reply.followUp");
  assert.equal(logs1.length, 1);

  f.paseo.response = "回答2";
  await f.emit(msgEvent({ id: "m-r07-2", chatId: f.chatId, chatType: "p2p", text: "问题2" }));
  await f.done();
  await f.until(() => attempt === 2);
  await tick();
  await delay(20);

  saved = JSON.parse(await readFile(f.file, "utf8"));
  assert.equal(saved.jobs[1].reply?.state, "sent");
  const logs2 = warnings.filter(w => w[0] === "[feishu-bots]" && (w[2] as Record<string, unknown>)?.operation === "reply.followUp");
  assert.equal(logs2.length, 1);
  assert.equal(unhandled.length, 0);
});

test("R-08 plugin restart replaying or resuming pending reply pushes 0 follow-ups", async t => {
  // 1) Single-app path: restart while reply is queued on disk (reply.state === "pending").
  {
    const now = "2026-01-01T00:00:00.000Z";
    const pendingJob: Job = {
      id: "m-r08-replay",
      chatId: "chat-same-format",
      agentId: "agent-1",
      text: "重启前的问题",
      createdAt: now,
      dispatch: "sent",
      after: { epoch: "e1", seq: 0 },
      reply: {
        text: "重启后补发的回复",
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
      appId: "cli_0000000000000008",
      ownerOpenId: "owner",
    };
    const f = await singleAppFixture(t, {
      appId: "cli_0000000000000008",
      locale: "zh-CN",
      seedJobs: [pendingJob],
    });
    await f.done();
    await delay(30);
    const saved = JSON.parse(await readFile(f.file, "utf8"));
    assert.equal(f.replies().length, 1);
    assert.equal(saved.jobs[0].reply?.state, "sent");
    assert.equal(f.followUps.length, 0);
  }

  // 2) Role path: restart while reply is pending on disk -> 0 follow-ups.
  {
    const now = "2026-01-01T00:00:00.000Z";
    const rolePending: Job = {
      id: "m-r08-role-replay",
      chatId: "dm-private",
      agentId: "agent-role",
      text: "重启前的私聊",
      createdAt: now,
      dispatch: "sent",
      after: { epoch: "e1", seq: 0 },
      reply: {
        text: "角色重启后补发的回复",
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
      appId: "cli_0000000000000088",
      ownerOpenId: "owner",
      requestKey: "fb-role:seed-1",
    };
    const f = await roleFixture(t, {
      appId: "cli_0000000000000088",
      locale: "zh-CN",
      seedJobs: [rolePending],
    });
    const saved = await f.untilSaved(s => s.jobs[0]?.reply?.state === "sent");
    await tick();
    assert.equal(f.replies().length, 1);
    assert.equal(saved.jobs[0].reply?.state, "sent");
    assert.equal(f.followUps.length, 0);
  }
});

test("R-09 English locale pushes Continue / Summarize / More detail", async t => {
  const f = await singleAppFixture(t, {
    appId: "cli_0000000000000009",
    locale: "en",
  });
  f.paseo.response = "Here is the answer.";
  await f.emit(msgEvent({ id: "m-r09", chatId: f.chatId, chatType: "p2p", text: "question" }));
  await f.done();
  await f.until(() => f.followUps.length === 1);

  assert.deepEqual(f.followUps[0].followUps, [
    { content: "Continue" },
    { content: "Summarize" },
    { content: "More detail" },
  ]);
});

test("R-10 both reply paths (single-app binding and multi-bot role) wire private chat follow-ups without blocking next message", async t => {
  // 1) Single-app binding path: hung follow-up does NOT block status card closing or a second message.
  {
    const firstPush = Promise.withResolvers<void>();
    const f = await singleAppFixture(t, {
      appId: "cli_0000000000000010",
      locale: "zh-CN",
      statusCards: true,
      onPush: async call => {
        if (call.messageId === "out-reply-1") await firstPush.promise;
        return { code: 0, data: {} };
      },
    });
    let replyCount = 0;
    f.lark.onSend = req => {
      if (req.uuid.startsWith("st:")) return { code: 0, data: { message_id: `st_${f.lark.sent.length}` } };
      return { code: 0, data: { message_id: `out-reply-${++replyCount}` } };
    };
    f.paseo.response = "第一条回复";
    await f.emit(msgEvent({ id: "m-r10-s1", chatId: f.chatId, chatType: "p2p", text: "一" }));
    await f.done();
    await f.until(() => f.followUps.length === 1);
    // Status card must reach done/closed even while pushFollowUp is still hanging.
    const savedCard = await f.untilSaved(
      s => s.jobs[0]?.card?.closed === true && s.jobs[0]?.card?.shown?.kind === "done",
      { advanceMs: 1000 },
    );
    assert.equal(savedCard.jobs[0]?.card?.closed, true, "status card must close without waiting for in-flight follow-up push");

    // While first push is still hanging, send a second message — it must complete without waiting!
    f.paseo.response = "第二条回复";
    await f.emit(msgEvent({ id: "m-r10-s2", chatId: f.chatId, chatType: "p2p", text: "二" }));
    await f.done();
    await f.until(() => f.followUps.length === 2);
    assert.equal(f.replies().length, 2);
    assert.equal(f.followUps[1].messageId, "out-reply-2");
    firstPush.resolve();
  }

  // 2) Multi-bot role path: private p2p 3-page reply pushes on page 3, group chat pushes 0.
  {
    const f = await roleFixture(t, {
      appId: "cli_0000000000000110",
      locale: "zh-CN",
    });
    f.paseo.response = "c".repeat(42_000);
    let page = 0;
    f.lark.onSend = () => ({ code: 0, data: { message_id: `role_out_${++page}` } });

    await f.emit(msgEvent({ id: "m-r10-role-dm", chatId: "role-dm", chatType: "p2p", text: "角色私聊", appId: f.appId }));
    await f.until(() => f.followUps.length === 1);
    assert.equal(f.replies().length, 3);
    assert.equal(f.followUps[0].messageId, "role_out_3");
    assert.deepEqual(f.followUps[0].followUps, [
      { content: "继续" },
      { content: "总结一下" },
      { content: "说详细点" },
    ]);

    // Group message on the same role must NOT push follow-ups.
    f.paseo.response = "角色群聊回复";
    await f.emit(msgEvent({
      id: "m-r10-role-grp",
      chatId: "group-chat",
      chatType: "group",
      text: "@_bot hi",
      mentions: [{ key: "@_bot", id: { open_id: "bot-role" }, mentioned_type: "bot" }],
      appId: f.appId,
    }));
    await f.untilSaved(s => s.jobs.some(j => j.id === "m-r10-role-grp" && j.reply?.state === "sent"));
    await tick();
    assert.equal(f.replies().length, 4);
    assert.equal(f.followUps.length, 1);
  }
});

test("R-11 stop or rebind while follow-up push is in-flight causes no unhandled rejection and no state mutation", async t => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => { process.off("unhandledRejection", onUnhandled); });

  const warnings: unknown[][] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => { warnings.push(args); });

  // 1) Stop while push is in-flight
  {
    const gate = Promise.withResolvers<unknown>();
    let observedSignal: AbortSignal | undefined;
    const f = await singleAppFixture(t, {
      appId: "cli_0000000000000011",
      locale: "zh-CN",
      onPush: async call => {
        observedSignal = call.signal;
        return await gate.promise;
      },
    });
    f.paseo.response = "停机前回答";
    await f.emit(msgEvent({ id: "m-r11-stop", chatId: f.chatId, chatType: "p2p", text: "你好" }));
    await f.done();
    await f.until(() => f.followUps.length === 1);

    // Stop while pushFollowUp is still pending.
    await f.runtime.stop();
    assert.equal(observedSignal?.aborted, true, "in-flight follow-up signal must be aborted on stop");
    const stateBeforeLate = await readFile(f.file, "utf8");

    // Late rejection after stop must not cause unhandledRejection, state mutation, or diagnostics.
    gate.reject(new Error("late failure after stop"));
    await delay(30);

    const stateAfterLate = await readFile(f.file, "utf8");
    assert.equal(stateAfterLate, stateBeforeLate);
    assert.equal(unhandled.length, 0);
    const followLogs = warnings.filter(w => (w[2] as Record<string, unknown>)?.operation === "reply.followUp");
    assert.equal(followLogs.length, 0);
  }

  // 2) Rebind / unbind while push is in-flight
  {
    const gate = Promise.withResolvers<unknown>();
    const f = await singleAppFixture(t, {
      appId: "cli_0000000000000111",
      locale: "zh-CN",
      onPush: async () => await gate.promise,
    });
    f.paseo.response = "换绑前回答";
    await f.emit(msgEvent({ id: "m-r11-rebind", chatId: f.chatId, chatType: "p2p", text: "你好" }));
    await f.done();
    await f.until(() => f.followUps.length === 1);

    // Unbind chat while pushFollowUp is still in-flight.
    const removed = await f.runtime.pairing.remove(f.chatId);
    assert.equal(removed.removed, true);
    const stateBeforeLate = await readFile(f.file, "utf8");

    // Late business error after unbind must not cause unhandledRejection, state change, or diagnostic.
    gate.resolve({ code: 230001, msg: "late business error" });
    await delay(30);

    const stateAfterLate = await readFile(f.file, "utf8");
    assert.equal(stateAfterLate, stateBeforeLate);
    assert.equal(unhandled.length, 0);
    const followLogs = warnings.filter(w => (w[2] as Record<string, unknown>)?.operation === "reply.followUp");
    assert.equal(followLogs.length, 0);
  }

  // 3) Role runtime stop while push is in-flight
  {
    const gate = Promise.withResolvers<unknown>();
    let observedSignal: AbortSignal | undefined;
    const f = await roleFixture(t, {
      appId: "cli_0000000000000211",
      locale: "zh-CN",
      onPush: async call => {
        observedSignal = call.signal;
        return await gate.promise;
      },
    });
    f.paseo.response = "角色停机前回答";
    await f.emit(msgEvent({ id: "m-r11-role-stop", chatId: "role-dm", chatType: "p2p", text: "你好", appId: f.appId }));
    await f.until(() => f.followUps.length === 1);

    await f.runtime.stop();
    assert.equal(observedSignal?.aborted, true, "role in-flight follow-up signal must be aborted on stop");
    const stateBeforeLate = await readFile(f.file, "utf8");

    gate.reject(new Error("late role failure after stop"));
    await delay(30);

    const stateAfterLate = await readFile(f.file, "utf8");
    assert.equal(stateAfterLate, stateBeforeLate);
    assert.equal(unhandled.length, 0);
    const followLogs = warnings.filter(w => (w[2] as Record<string, unknown>)?.operation === "reply.followUp");
    assert.equal(followLogs.length, 0);
  }
});
