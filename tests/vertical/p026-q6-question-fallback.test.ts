import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { cardUuid } from "../../server/core/jobs.ts";
import { createAgentPort } from "../../server/paseo/agents.ts";
import { createRoleRuntime, createRuntime } from "../../server/runtime.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { writeAppSecret } from "../../server/store/secret-store.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { preferences } from "../../shared/settings.ts";
import type { PluginState } from "../../shared/state.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLarkHttp } from "../fakes/fake-lark-http.ts";
import { wireCardAction, wireEvent } from "../fakes/fake-lark.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { FakeSettings } from "../fakes/fake-settings.ts";
import { readJsonIfPresent, waitUntil } from "../helpers/wait.ts";

const AGENT = "agent-q6";
const CHAT = "oc_q6";
const ROOT = "om_q6_root";
const FIRST = "om_q6_first";
const START = "2026-11-29T08:00:00.000Z";
const CHOICE = { questions: [{ question: "选一个颜色", options: ["红", "绿"] }] };
const PRIVATE_HINT = "直接回一条消息作答就行。";
const GROUP_HINT = "在这个话题里 @我 回答就行。";
const COLOR_REPLY = "它想问你：\n1. 选一个颜色：红／绿\n" + PRIVATE_HINT;
const permission = {
  id: "real-question", kind: "question", name: "request_user_input",
  input: { questions: [{ question: "给项目起个名字", options: [] }] },
};
let appSerial = 0;

async function setup(t: TestContext, opts: { group?: boolean; provider?: string; legacy?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), "p026-q6-"));
  const appId = "cli_026600000000" + String(++appSerial).padStart(4, "0");
  const clock = new FakeClock(START);
  const paseo = new FakePaseo(clock);
  paseo.responseItems = [];
  const lark = new FakeLarkHttp();
  lark.info = () => ({ body: { code: 0, bot: { open_id: "bot-q6", app_name: "Q6 Bot" } } });
  const feishu = await lark.install(t);
  let activeTurnId: string | null = null;
  let timelines = 0;
  const cancelCalls: string[] = [];
  let cancelGate: Promise<void> | undefined;
  const port = createAgentPort({
    receiptsSupported: () => true,
    api: { ...paseo.api, agents: { ...paseo.api.agents, ref: id => {
      const ref = paseo.api.agents.ref(id);
      return {
        ...ref,
        refresh: async () => {
          const snapshot = await ref.refresh();
          if (snapshot?.agent) return { ...snapshot, agent: { ...snapshot.agent,
            provider: opts.provider ?? "antigravity",
            activeTurn: activeTurnId ? { turnId: activeTurnId } : null } };
          return snapshot;
        },
        send: async (text, options) => {
          await ref.send(text, options);
          activeTurnId = options.messageId;
          paseo.finish = "timeout";
        },
        waitForFinish: async ms => Array.isArray(paseo.pendingPermissions) && paseo.pendingPermissions.length
          ? { status: "permission" } : ref.waitForFinish(ms),
        timeline: { ...ref.timeline, refetch: async params => {
          if (params.direction === "after") timelines++;
          return ref.timeline.refetch(params);
        } },
      } as typeof ref;
    } } },
    cancelAgent: async id => {
      cancelCalls.push(id);
      await cancelGate;
      activeTurnId = null;
      paseo.finish = "idle";
      paseo.pendingPermissions = [];
    },
  }, { clock });

  let storage = assembleStorage(root, appId);
  await storage.secrets.write({ appId, appSecret: "fixture" });
  await storage.state.update(draft => {
    draft.f6AppId = appId;
    draft.verifiedFeishuIdentity = { appId, openId: "owner", verifiedAt: START };
    if (opts.group) draft.bindings.push({ chatId: CHAT, agentId: AGENT, ownerOpenId: "owner", boundAt: START });
  });
  await storage.close();
  if (opts.legacy) {
    const legacy = new StateStore({ root });
    await legacy.load();
    await legacy.update(draft => { draft.bindings.push({ chatId: CHAT, agentId: AGENT, ownerOpenId: "owner", boundAt: START }); });
    await legacy.close();
    await writeAppSecret(root, { appId, appSecret: "fixture" });
  }
  const role = { appId, name: "Q6 Bot", description: "", enabled: true, origin: "import" as const,
    managedBy: { appId: "cli_manager_q6", openId: "owner" },
    target: { agentId: AGENT, ownerOpenId: "owner", boundAt: START, cwd: root } };
  storage = assembleStorage(root, appId);
  const makeRuntime = () => opts.legacy ? createRuntime({
    root, home: root, clock, feishu, connect: async () => ({ ...port, close: async () => {} }),
    preferences: new FakeSettings("zh-CN").registerSettings(preferences),
    approvals: true, claimApplication: async () => async () => {},
  }) : createRoleRuntime(role, storage, {
    home: root, clock, mediaLocale: () => "zh-CN", claimApplication: async () => async () => {},
    feishuForApp: async () => feishu, connectRole: async () => ({ connected: () => true, close: async () => {}, agent: port }),
  });
  let runtime = makeRuntime();
  t.after(async () => {
    await runtime.stop();
    await storage.close();
    await rm(root, { force: true, recursive: true });
  });
  await runtime.start();

  const statePath = opts.legacy ? join(root, "state.json") : join(root, "apps", appId, "state.json");
  const saved = async () => JSON.parse(await readFile(statePath, "utf8")) as PluginState;
  const maybeSaved = () => readJsonIfPresent<PluginState>(statePath);
  const replies = () => lark.sent.filter(s => s.uuid === cardUuid(FIRST, 0));
  const approvals = () => lark.sent.filter(s => s.uuid.startsWith("ap:"));
  async function send(text: string, id = FIRST) {
    const wire = wireEvent({
      sender: { sender_id: { open_id: "owner" }, sender_type: "user" },
      message: { message_id: id, chat_id: CHAT, chat_type: opts.group ? "group" : "p2p", message_type: "text",
        create_time: String(Date.parse(clock.now())), content: JSON.stringify({ text: opts.group ? "@_bot " + text : text }),
        mentions: opts.group ? [{ key: "@_bot", name: "Q6 Bot", id: { open_id: "bot-q6" }, mentioned_type: "bot" }] : [],
        ...(opts.group ? { root_id: ROOT, thread_id: "omt_q6" } : {}) },
    });
    await lark.invoke({ ...wire, header: { ...wire.header, app_id: appId, event_id: "ev-" + id } });
  }
  function tool(id: string, input: unknown, status = "running", name = "ask_question") {
    const item = { type: "tool_call", callId: id, name, status, detail: { type: "unknown", input }, error: null };
    paseo.append(AGENT, paseo.calls[0].messageId, item as Parameters<FakePaseo["append"]>[2]);
  }
  const text = (value: string) => paseo.append(AGENT, paseo.calls[0].messageId, { type: "assistant_message", text: value });
  async function advance(ms: number) {
    for (let left = ms; left > 0; left -= 100) {
      clock.advance(Math.min(left, 100));
      await delay(5);
    }
  }
  async function until(check: () => boolean | Promise<boolean>, message: string) {
    for (let i = 0; i < 65; i++) {
      if (await check()) return;
      await advance(100);
    }
    assert.ok(await check(), message);
  }
  async function start(input: unknown = CHOICE, assistantText?: string, name?: string) {
    await send("问我一个问题");
    await until(() => paseo.calls.length === 1, "first message dispatched");
    tool("ask-1", input, "running", name);
    if (assistantText !== undefined) text(assistantText);
    const before = timelines;
    await until(() => timelines > before, "timeline read after tool call");
  }
  async function fallback(expected = COLOR_REPLY) {
    await until(() => replies().length === 1, "fallback reply delivered");
    assert.deepEqual(cancelCalls, [AGENT]);
    assert.equal((await saved()).jobs.find(job => job.id === FIRST)?.reply?.text, expected);
    assert.equal(approvals().length, 0);
  }
  return { clock, paseo, lark, saved, maybeSaved, replies, approvals, send, tool, text, advance, until, start, fallback, cancelCalls,
    holdCancel(gate: Promise<void>) { cancelGate = gate; },
    replaceActiveTurn() { activeTurnId = "other-turn"; },
    async clickStop() {
      const job = (await saved()).jobs.find(j => j.id === FIRST);
      assert.ok(job?.card?.messageId);
      return lark.invoke(wireCardAction({ action: "stop_job", jobId: FIRST },
        { openId: "owner", chatId: CHAT, messageId: job.card.messageId }));
    },
    async restart() {
      await runtime.stop();
      await storage.close();
      storage = assembleStorage(root, appId);
      runtime = makeRuntime();
      await runtime.start();
    } };
}

test("P026-Q6-01 私聊宽限期后只取消一次并以等你回答结束", async t => {
  const f = await setup(t);
  await f.start();
  await f.advance(2600);
  assert.deepEqual(f.cancelCalls, []);
  assert.equal(f.replies().length, 0);
  await f.advance(500);
  assert.deepEqual(f.cancelCalls, [AGENT], "cancel at the three-second deadline");
  await f.fallback();
  const job = (await f.saved()).jobs.find(job => job.id === FIRST)!;
  assert.equal(job.stoppedAt, undefined);
  await f.until(() => f.lark.patched.some(p => p.messageId === job.card?.messageId &&
    JSON.stringify(p.card).includes("等你回答") && JSON.stringify(p.card).includes("直接回一条消息作答") &&
    !JSON.stringify(p.card).includes("stop_job")), "final status card without stop button");
  assert.equal(f.lark.sent.filter(s => !s.uuid.startsWith("st:")).length, 1);
  assert.doesNotMatch(JSON.stringify(f.lark.patched), /已停止/);
});

test("P026-Q6-02 宽限期内有正式请求时走 Q", async t => {
  const f = await setup(t);
  await f.start();
  await f.advance(700);
  f.paseo.pendingPermissions = [permission];
  await f.until(() => f.approvals().length === 1, "Q card sent");
  await f.advance(3300);
  assert.match(JSON.stringify(f.approvals()[0].card), /给项目起个名字/);
  assert.deepEqual(f.cancelCalls, []);
  assert.equal(f.replies().length, 0);
});

test("P026-Q6-03 首次失败不触发，第二次仍须等满宽限期", async t => {
  const f = await setup(t);
  await f.start();
  await f.advance(1300);
  f.tool("ask-1", CHOICE, "failed");
  await f.advance(2200);
  assert.deepEqual(f.cancelCalls, []);
  f.tool("ask-2", CHOICE);
  await f.advance(2800);
  assert.deepEqual(f.cancelCalls, []);
  await f.fallback();
});

test("P026-Q6-04 宽限期内的停止口令照常取消并回执", async t => {
  const f = await setup(t);
  await f.start();
  await f.send("停止", "om_q6_stop");
  await f.until(() => f.lark.sent.some(s => JSON.stringify(s.card).includes("已停止。")), "normal stop receipt");
  await f.advance(3300);
  assert.deepEqual(f.cancelCalls, [AGENT]);
  assert.equal(f.replies().length, 0);
});

test("P026-Q6-04 宽限期内点停止按钮也只取消一次", async t => {
  const f = await setup(t);
  await f.start();
  await f.until(async () => !!(await f.maybeSaved())?.jobs.find(j => j.id === FIRST)?.card?.messageId, "stop button ready");
  await f.clickStop();
  await f.until(async () => !!(await f.maybeSaved())?.jobs.find(j => j.id === FIRST)?.stoppedAt, "button stop saved");
  await f.advance(3300);
  assert.deepEqual(f.cancelCalls, [AGENT]);
  assert.equal(f.replies().length, 0);
});

test("P026-Q6-05 群里只向原话题回复", async t => {
  const f = await setup(t, { group: true });
  await f.start();
  await f.fallback(COLOR_REPLY.replace(PRIVATE_HINT, GROUP_HINT));
  const sends = f.lark.requests.filter(request => request.data.uuid === cardUuid(FIRST, 0));
  assert.equal(sends.length, 1);
  assert.equal(sends[0].path, "/open-apis/im/v1/messages/" + FIRST + "/reply");
  assert.equal(sends[0].data.reply_in_thread, true);
  await f.until(() => f.lark.patched.some(p => JSON.stringify(p.card).includes("在这个话题里 @我 回答")), "group final status");
});

test("P026-Q6-05 管家绑定的群沿用原话题和终态", async t => {
  const f = await setup(t, { group: true, legacy: true });
  await f.start();
  await f.fallback(COLOR_REPLY.replace(PRIVATE_HINT, GROUP_HINT));
  const send = f.lark.requests.find(request => request.data.uuid === cardUuid(FIRST, 0));
  assert.equal(send?.path, "/open-apis/im/v1/messages/" + FIRST + "/reply");
  assert.equal(send?.data.reply_in_thread, true);
  await f.until(() => f.lark.patched.some(p => JSON.stringify(p.card).includes("等你回答")), "manager group final status");
});

test("P026-Q6-06 下一条消息作为普通新任务发送", async t => {
  const f = await setup(t);
  await f.start();
  await f.fallback();
  await f.send("绿", "om_q6_answer");
  await f.until(() => f.paseo.calls.length === 2, "ordinary task dispatched");
  assert.equal(f.paseo.calls[1].id, AGENT);
  assert.equal(f.paseo.calls[1].messageId, (await f.saved()).jobs.find(j => j.id === "om_q6_answer")?.requestKey);
  assert.match(f.paseo.calls[1].text, /\n绿$/);
  assert.deepEqual(f.paseo.responds, []);
});

test("P026-Q6-07 已排队任务在兜底后接着开始", async t => {
  const f = await setup(t);
  await f.start();
  await f.send("排队的消息", "om_q6_queued");
  await waitUntil(async () => (await f.maybeSaved())?.jobs.some(j => j.id === "om_q6_queued" && j.dispatch === "pending") ?? false, "queued job");
  await f.fallback();
  await f.until(() => f.paseo.calls.length === 2, "queued task dispatched");
  const queued = (await f.saved()).jobs.find(j => j.id === "om_q6_queued");
  assert.equal(f.paseo.calls[1].messageId, queued?.requestKey);
  assert.equal(queued?.stoppedAt, undefined);
});

test("P026-Q6-08 优先用结构化单选、多选、开放题", async t => {
  const f = await setup(t);
  await f.start({ questions: [
    { question: "请选择一个颜色：", options: [{ label: "(Recommended) 红" }, "绿", "蓝", "Other"] },
    { question: "请选择水果", allowMultiple: true, options: ["(Recommended) 苹果", "香蕉", "橙子", "葡萄", "Other (please specify)"] },
    { question: "你想给这个项目起什么名字？" },
  ] }, "不该使用这段文字");
  await f.fallback("它想问你：\n1. 请选择一个颜色：红（推荐）／绿／蓝\n2. 请选择水果（可多选）：苹果（推荐）／香蕉／橙子／葡萄\n3. 你想给这个项目起什么名字？\n" + PRIVATE_HINT);
});

test("P026-Q6-09 缺结构化输入时使用已累积的回答文字", async t => {
  const f = await setup(t);
  await f.start({}, "\n请选择一个颜色：\n- [1] (Recommended) 红\n- [2] 绿\n- [3] 蓝\n\n请选择水果（可多选）：\n- [1] (Recommended) 苹果\n- [2] 香蕉\n- [3] 橙子\n- [4] 葡萄\n\n你想给这个项目起什么名字？\n- [1] (Recommended) 自定义输入\n- [2] 暂不命名\n");
  await f.fallback("它想问你：\n1. 请选择一个颜色：红（推荐）／绿／蓝\n2. 请选择水果（可多选）：苹果（推荐）／香蕉／橙子／葡萄\n3. 你想给这个项目起什么名字？\n" + PRIVATE_HINT);
});

test("P026-Q6-10 没有题目时用约定的缺省正文", async t => {
  const f = await setup(t);
  await f.start({});
  await f.fallback("它想问你问题，但题目没传过来。直接告诉它你的想法就行。");
});

for (const provider of ["codex", "terminal-claude"]) {
  test("P026-Q6-11 " + provider + " 跳过兜底且正式提问照常出卡", async t => {
    const f = await setup(t, { provider });
    await f.start();
    await f.advance(3500);
    assert.deepEqual(f.cancelCalls, []);
    f.tool("native", {}, "running", provider === "codex" ? "request_user_input" : "AskUserQuestion");
    f.paseo.pendingPermissions = [permission];
    await f.until(() => f.approvals().length === 1, "native question card");
    assert.equal(f.replies().length, 0);
  });
}

test("P026-Q6-11 Gemini 的其他工具名不触发兜底", async t => {
  const f = await setup(t);
  await f.start(CHOICE, undefined, "request_user_input");
  await f.advance(3900);
  assert.deepEqual(f.cancelCalls, []);
  assert.equal(f.replies().length, 0);
});

test("P026-Q6-12 宽限期中重启后仍可正常停止，旧任务不补发", async t => {
  const f = await setup(t);
  await f.start();
  await f.advance(1100);
  await f.restart();
  await f.advance(4500);
  assert.deepEqual(f.cancelCalls, []);
  assert.equal((await f.saved()).jobs.find(j => j.id === FIRST)?.reply, null);
  await f.send("停止", "om_q6_stop");
  await f.until(() => f.lark.sent.some(s => JSON.stringify(s.card).includes("已停止。")), "recovered stop");
  assert.deepEqual(f.cancelCalls, [AGENT]);
  assert.equal(f.replies().length, 0);
});

test("P026-Q6-13 特殊字符保留，长回复沿用回复分页", async t => {
  const f = await setup(t);
  const question = '看 __proto__ 和 "引号"\n下一行 🙂';
  const long = "长".repeat(12000);
  await f.start({ questions: [{ question, options: ["__proto__", long] }] });
  const expected = "它想问你：\n1. " + question + "：__proto__／" + long + "\n" + PRIVATE_HINT;
  await f.until(async () => (await f.maybeSaved())?.jobs.find(j => j.id === FIRST)?.reply?.state === "sent", "long reply sent");
  const job = (await f.saved()).jobs.find(j => j.id === FIRST)!;
  assert.equal(job.reply?.text.replaceAll("&#95;", "_") === expected, true, "escaped reply decodes to the original question");
  assert.ok((job.reply?.cardsSent ?? 0) > 1);
  for (let i = 0; i < job.reply!.cardsSent; i++) {
    const card = f.lark.sent.find(item => item.uuid === cardUuid(FIRST, i));
    assert.ok(card && Buffer.byteLength(JSON.stringify(card.card), "utf8") <= 28672);
    if (i === 0) assert.match(JSON.stringify(card.card), /&#95;&#95;proto&#95;&#95;/);
  }
});

test("P026-Q6-14 取消发出后迟来的正式请求不出卡", async t => {
  const f = await setup(t);
  const cancel = Promise.withResolvers<void>();
  f.holdCancel(cancel.promise);
  t.after(() => cancel.resolve());
  await f.start();
  await f.until(() => f.cancelCalls.length > 0, "cancel requested");
  f.paseo.pendingPermissions = [permission];
  await f.advance(1700);
  assert.equal(f.approvals().length, 0);
  cancel.resolve();
  await f.fallback();
  f.paseo.pendingPermissions = [permission];
  await f.advance(4100);
  assert.equal(f.approvals().length, 0);
  assert.deepEqual((await f.saved()).approvals, []);
});

test("P026-Q6-01 取消返回不确定时同一任务仍只尝试一次", async t => {
  const f = await setup(t);
  const cancel = Promise.withResolvers<void>();
  f.holdCancel(cancel.promise);
  await f.start();
  await f.until(() => f.cancelCalls.length > 0, "cancel requested");
  cancel.reject(Error("DAEMON_CONNECTION_LOST"));
  await f.advance(5100);
  assert.deepEqual(f.cancelCalls, [AGENT]);
  assert.equal(f.replies().length, 0);
});

test("P026-Q6-03 宽限期内切到别的回合，不取消当前 agent", async t => {
  const f = await setup(t);
  await f.start();
  f.replaceActiveTurn();
  await f.advance(4100);
  assert.deepEqual(f.cancelCalls, []);
  assert.equal(f.replies().length, 0);
});
