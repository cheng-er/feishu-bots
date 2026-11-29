import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as tick, setTimeout as delay } from "node:timers/promises";
import { UserFacingError } from "../../server/core/errors.ts";
import { statusCardUuid } from "../../server/core/status-card.ts";
import type { AgentPort } from "../../server/paseo/agents.ts";
import { createAgentPort } from "../../server/paseo/agents.ts";
import { createRuntime } from "../../server/runtime.ts";
import { FeishuChannel } from "../../server/channel/feishu/feishu-channel.ts";
import { writeAppSecret } from "../../server/store/secret-store.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { en } from "../../shared/i18n/en.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLarkHttp } from "../fakes/fake-lark-http.ts";
import { FakeLark, wireEvent } from "../fakes/fake-lark.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";

const toolCall = (callId = "tc-1") => ({
  type: "tool_call" as const, callId, name: "search",
  detail: { type: "search" as const, query: "q" }, error: null, status: "completed" as const,
});
const msgItem = (text: string) => ({ type: "assistant_message" as const, text });

test("F3-B31 pendingPermissions and AGENT_GONE on missing agent", async () => {
  const paseo = new FakePaseo();
  const after = await paseo.tail("a");
  await paseo.send("a", "user", "k1");

  assert.equal((await paseo.progress("a", after, "k1")).waiting, false);
  paseo.pendingPermissions = null;
  assert.equal((await paseo.progress("a", after, "k1")).waiting, false);
  paseo.pendingPermissions = [];
  assert.equal((await paseo.progress("a", after, "k1")).waiting, false);
  paseo.pendingPermissions = [{ id: "perm-1" }];
  assert.equal((await paseo.progress("a", after, "k1")).waiting, true);

  paseo.missing = true;
  await assert.rejects(paseo.progress("a", after, "k1"), err => err instanceof UserFacingError && err.code === "AGENT_GONE");
});

test("F3-B32 phase tracks last tool_call or assistant_message of matching turn only", async () => {
  const paseo = new FakePaseo();
  paseo.pageSize = 1;
  paseo.append("a", "other-before", { type: "user_message", messageId: "other-1", text: "x" });
  paseo.append("a", "other-before", toolCall("tc-other"));
  paseo.append("a", "other-before", msgItem("other reply"));

  const after = await paseo.tail("a");
  paseo.append("a", "turn-1", { type: "user_message", clientMessageId: "req-1", text: "hi" });
  paseo.append("a", "other-mid", msgItem("noise from other turn"));
  assert.deepEqual(await paseo.progress("a", after, "req-1"), { turnFound: true, phase: "thinking", waiting: false });

  const searchStep = { kind: "tool", action: "search", name: "search", target: "q" };
  paseo.append("a", "turn-1", toolCall("tc-1"));
  paseo.append("a", "other-after", msgItem("other turn assistant"));
  assert.deepEqual(await paseo.progress("a", after, "req-1"), { turnFound: true, phase: "tool", waiting: false, steps: [searchStep] });

  paseo.append("a", "turn-1", msgItem("drafting"));
  paseo.append("a", "other-end", toolCall("tc-other-2"));
  assert.deepEqual(await paseo.progress("a", after, "req-1"), { turnFound: true, phase: "writing", waiting: false, steps: [searchStep] });
});

test("F3-B33 missing turn, timeline invalidation flags, frozen cursor, and 20 page limit", async () => {
  const paseo = new FakePaseo();
  paseo.pageSize = 1;
  const after = await paseo.tail("a");

  assert.deepEqual(await paseo.progress("a", after, "missing"), { turnFound: false, phase: "thinking", waiting: false });

  paseo.append("a", "t1", { type: "user_message", messageId: "k1", text: "hi" });
  paseo.append("a", "t1", toolCall("tc-1"));
  assert.equal((await paseo.progress("a", after, "k1")).turnFound, true);

  paseo.epoch = "e2";
  assert.deepEqual(await paseo.progress("a", after, "k1"), { turnFound: false, phase: "thinking", waiting: false });
  paseo.epoch = "e";

  for (const flag of ["gap", "reset", "staleCursor", "freezeCursor"] as const) {
    paseo.timelineFlags[flag] = true;
    assert.deepEqual(await paseo.progress("a", after, "k1"), { turnFound: false, phase: "thinking", waiting: false });
    paseo.timelineFlags[flag] = false;
  }

  const twenty = new FakePaseo();
  twenty.pageSize = 1;
  const after20 = await twenty.tail("a");
  twenty.append("a", "t20", { type: "user_message", messageId: "k20", text: "go" });
  for (let i = 0; i < 19; i++) twenty.append("a", "t20", toolCall("tc-" + i));
  assert.deepEqual(await twenty.progress("a", after20, "k20"), {
    turnFound: true,
    phase: "tool",
    waiting: false,
    steps: Array.from({ length: 19 }, () => ({ kind: "tool", action: "search", name: "search", target: "q" })),
  });

  let fetches = 0;
  const origRef = twenty.api.agents.ref;
  const countedApi = {
    ...twenty.api,
    agents: {
      ...twenty.api.agents,
      ref(id: string) {
        const handleRef = origRef(id);
        return {
          ...handleRef,
          timeline: {
            refetch: (opts: Parameters<typeof handleRef.timeline.refetch>[0]) => {
              fetches++;
              return handleRef.timeline.refetch(opts);
            },
          },
        };
      },
    },
  } as typeof twenty.api;
  const counted = createAgentPort({ api: countedApi, receiptsSupported: () => true });
  twenty.append("a", "t20", msgItem("21st page item"));
  assert.deepEqual(await counted.progress("a", after20, "k20"), { turnFound: false, phase: "thinking", waiting: false });
  assert.equal(fetches, 20);
});

test("F3-B34 progress errors do not affect finalReply polling, status code, or replyFailures", async t => {
  const root = await mkdtemp(join(tmpdir(), "feishu-progress-err-"));
  const clock = new FakeClock(), lark = new FakeLark(), paseo = new FakePaseo(clock);
  const store = new StateStore({ root });
  await store.load();
  await store.update(d => { d.bindings.push({ chatId: "chat", agentId: "agent", ownerOpenId: "owner", boundAt: clock.now() }); });
  await store.close();
  await writeAppSecret(root, { appId: "cli_0000000000000001", appSecret: "sec" });
  const warn = t.mock.method(console, "warn", () => {});

  const progressErrors: unknown[] = [
    new Error("ordinary"),
    Object.assign(new Error("lost"), { code: "DAEMON_CONNECTION_LOST" }),
    new UserFacingError("AGENT_GONE"),
    undefined,
  ];
  let progressSettled = 0;
  t.mock.method(paseo, "progress", async () => {
    try {
      if (progressErrors.length) throw progressErrors.shift();
      return { turnFound: true, phase: "thinking" as const, waiting: false };
    } finally {
      progressSettled++;
    }
  });

  // Omit connected() so runtime.status().code exposes internal code directly without masking.
  const portWithoutConnected: AgentPort & { close(): Promise<void> } = {
    receiptsSupported: () => paseo.receiptsSupported(),
    snapshot: (id, s) => paseo.snapshot(id, s),
    tail: (id, s) => paseo.tail(id, s),
    send: (id, text, key, s) => paseo.send(id, text, key, s),
    progress: (id, after, key, s) => paseo.progress(id, after, key, s),
    finalReply: (id, after, key, ms, s) => paseo.finalReply(id, after, key, ms, s),
    close: () => paseo.close(),
  };
  const runtime = createRuntime({ home: root, root, clock, connect: async () => portWithoutConnected,
    channel: cred => new FeishuChannel(cred, lark.deps) });
  t.after(async () => { await runtime.stop(); await rm(root, { recursive: true, force: true }); });
  await runtime.start();

  paseo.finish = "timeout";
  await lark.invoke(wireEvent({
    sender: { sender_id: { open_id: "owner" }, sender_type: "user" },
    message: { message_id: "m1", chat_id: "chat", chat_type: "group", message_type: "text",
      create_time: "1700000000000", content: JSON.stringify({ text: "hi" }) },
  }));

  const until = async (fn: () => boolean) => {
    const end = performance.now() + 3000;
    while (!fn() && performance.now() < end) { clock.advance(0); await tick(); }
    assert.ok(fn());
  };

  await until(() => paseo.waits === 1 && progressSettled === 1 && clock.pending > 0);
  assert.equal(runtime.status().code, null);
  clock.advance(2000);
  await until(() => paseo.waits === 2 && progressSettled === 2 && clock.pending > 0);
  assert.equal(runtime.status().code, null);
  clock.advance(4000);
  await until(() => paseo.waits === 3 && progressSettled === 3 && clock.pending > 0);
  assert.equal(runtime.status().code, null);
  clock.advance(5000);
  await until(() => paseo.waits === 4 && progressSettled === 4 && clock.pending > 0);
  assert.equal(runtime.status().code, null);
  assert.equal(progressErrors.length, 0);

  // 9 non-connection finalReply failures (< 10 cap) prove replyFailures did not count progress errors.
  paseo.finish = "idle";
  paseo.waitErrors = Array.from({ length: 9 }, () => new Error("transient timeline"));
  clock.advance(5000);
  for (const [i, delay] of [1000, 3000, 5000, 10000, 30000, 30000, 30000, 30000, 30000].entries()) {
    await until(() => paseo.waits === 5 + i && clock.pending > 0);
    clock.advance(delay);
  }
  await until(() => runtime.status().pendingJobs === 0);
  const replies = lark.sent.filter(c => c.uuid === "m1:0");
  assert.equal(replies.length, 1);
  assert.match(JSON.stringify(replies[0].card), /reply/);
  assert.equal(warn.mock.callCount(), 0);
});

test("F3-B35 finalReply handles chunked, cumulative, tool-separated, and interrupted turns", async () => {
  const paseo = new FakePaseo();
  paseo.pageSize = 1;
  paseo.responseItems = [
    { type: "assistant_message", text: "draft" },
    toolCall(),
    { type: "assistant_message", text: "A" },
    { type: "assistant_message", text: "AB" },
  ];
  const after = await paseo.tail("a");
  await paseo.send("a", "user", "k1");
  assert.deepEqual(await paseo.finalReply("a", after, "k1", 100), { kind: "reply", text: "AB" });
});

test("F3-B41 polling retry(true) intervals follow 2000, 4000, 5000, 5000", async t => {
  const root = await mkdtemp(join(tmpdir(), "feishu-poll-cap-"));
  const clock = new FakeClock(), lark = new FakeLark(), paseo = new FakePaseo(clock);
  const store = new StateStore({ root });
  await store.load();
  await store.update(d => { d.bindings.push({ chatId: "chat", agentId: "agent", ownerOpenId: "owner", boundAt: clock.now() }); });
  await store.close();
  await writeAppSecret(root, { appId: "cli_0000000000000001", appSecret: "sec" });
  const runtime = createRuntime({ home: root, root, clock, connect: async () => paseo,
    channel: cred => new FeishuChannel(cred, lark.deps) });
  t.after(async () => { await runtime.stop(); await rm(root, { recursive: true, force: true }); });
  await runtime.start();

  paseo.finish = "timeout";
  await lark.invoke(wireEvent({
    sender: { sender_id: { open_id: "owner" }, sender_type: "user" },
    message: { message_id: "m1", chat_id: "chat", chat_type: "group", message_type: "text",
      create_time: "1700000000000", content: JSON.stringify({ text: "hi" }) },
  }));

  const until = async (fn: () => boolean) => {
    const end = performance.now() + 3000;
    while (!fn() && performance.now() < end) { clock.advance(0); await tick(); }
    assert.ok(fn());
  };

  for (const [index, expectedDelay] of [2000, 4000, 5000, 5000].entries()) {
    await until(() => paseo.waits === index + 1 && clock.pending > 0);
    clock.advance(expectedDelay - 1);
    await tick();
    assert.equal(paseo.waits, index + 1);
    clock.advance(1);
  }
  await until(() => paseo.waits === 5);
});

test("F3-B36 progress query hang does not delay finalReply or formal reply", async t => {
  async function runScenario(st: Parameters<Parameters<typeof test>[1]>[0], hangProgress: boolean) {
    const root = await mkdtemp(join(tmpdir(), "feishu-progress-hang-"));
    const clock = new FakeClock();
    const paseo = new FakePaseo(clock);
    const lark = new FakeLarkHttp();
    const feishu = await lark.install(st);
    const store = new StateStore({ root });
    await store.load();
    await store.update(d => {
      d.bindings.push({ chatId: "chat", agentId: "agent", ownerOpenId: "owner", boundAt: clock.now() });
    });
    await store.close();
    await writeAppSecret(root, { appId: "cli_0000000000000001", appSecret: "sec" });

    const gate = Promise.withResolvers<void>();
    st.after(() => gate.resolve());
    let progressCalls = 0;
    let progressEntered = false;
    let progressCompleted = 0;
    const underlying = paseo.progress.bind(paseo);
    paseo.progress = async (...args) => {
      progressCalls++;
      progressEntered = true;
      if (hangProgress) paseo.refreshGate = gate.promise;
      try {
        const res = await underlying(...args);
        progressCompleted++;
        return res;
      } finally {
        if (hangProgress) paseo.refreshGate = undefined;
      }
    };

    let replyAt: string | null = null;
    lark.send = req => {
      if (req.data.uuid === statusCardUuid("m1")) {
        return { body: { code: 0, data: { message_id: "card_1" } } };
      }
      replyAt = clock.now();
      return { body: { code: 0, data: { message_id: "reply_1" } } };
    };

    paseo.finish = "timeout";
    paseo.response = "identical formal reply";
    const runtime = createRuntime({ home: root, root, clock, connect: async () => paseo, feishu });
    st.after(async () => { await runtime.stop(); await rm(root, { recursive: true, force: true }); });
    await runtime.start();

    await lark.invoke(wireEvent({
      sender: { sender_id: { open_id: "owner" }, sender_type: "user" },
      message: {
        message_id: "m1", chat_id: "chat", chat_type: "group", message_type: "text",
        create_time: "1700000000000", content: JSON.stringify({ text: "hi" }),
      },
    }));

    const until = async (fn: () => boolean) => {
      const end = performance.now() + 3000;
      while (!fn() && performance.now() < end) { clock.advance(0); await tick(); }
      assert.ok(fn(), "condition timed out");
    };

    await until(() => progressEntered && paseo.waits === 1 && clock.pending >= 1);
    if (!hangProgress) await until(() => progressCompleted === 1);

    clock.advance(2000);
    await until(() => paseo.waits === 2 && clock.pending >= 1);
    if (hangProgress) assert.equal(progressCalls, 1);
    else await until(() => progressCompleted === 2);

    paseo.finish = "idle";
    paseo.append("agent", "m1", { type: "tool_call", callId: "tc-late", name: "s",
      detail: { type: "search", query: "q" }, error: null, status: "completed" });
    clock.advance(4000);
    await until(() => replyAt !== null && paseo.waits === 3 && runtime.status().pendingJobs === 0);

    const replies = lark.sent.filter(c => c.uuid === "m1:0");
    if (hangProgress) {
      gate.resolve();
      await until(() => progressCompleted === 1);
      await delay(20);
      clock.advance(2000);
      await until(() => lark.patched.some(p => JSON.stringify(p.card).includes(en.cardDone)));
      assert.equal(lark.patched.filter(p => !JSON.stringify(p.card).includes(en.cardDone)).length, 0);
    }
    return { waits: paseo.waits, replyAt, replies };
  }

  let control!: Awaited<ReturnType<typeof runScenario>>;
  await t.test("control", async st => { control = await runScenario(st, false); });
  await t.test("progress-hang", async st => {
    const hung = await runScenario(st, true);
    assert.deepEqual(hung, control);
  });
});
