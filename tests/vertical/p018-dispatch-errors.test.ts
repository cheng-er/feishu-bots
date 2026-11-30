import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as tick, setTimeout as delay } from "node:timers/promises";
import { FeishuChannel } from "../../server/channel/feishu/feishu-channel.ts";
import { UserFacingError } from "../../server/core/errors.ts";
import type { StopSnapshot } from "../../server/commands/stop.ts";
import type { AgentPort } from "../../server/paseo/agents.ts";
import { createRoleRuntime, createRuntime } from "../../server/runtime.ts";
import { assembleStorage } from "../../server/store/paths.ts";
import { writeAppSecret } from "../../server/store/secret-store.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { en } from "../../shared/i18n/en.ts";
import { zhCN } from "../../shared/i18n/zh-CN.ts";
import { preferences, type Locale } from "../../shared/settings.ts";
import type { Job, PluginState } from "../../shared/state.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLark, wireEvent } from "../fakes/fake-lark.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { FakeSettings } from "../fakes/fake-settings.ts";

const APP_ID = "cli_0000000000000018";
const BACKOFF_SEQUENCE = [1000, 3000, 5000, 10000, 30000, 30000, 30000, 30000] as const;

function msgEvent(id = "in", chat = "chat", owner = "owner", text = "@_bot hello", createdMs = "1700000000000") {
  return wireEvent({
    sender: { sender_id: { open_id: owner }, sender_type: "user" },
    message: {
      message_id: id,
      chat_id: chat,
      chat_type: "group",
      message_type: "text",
      create_time: createdMs,
      content: JSON.stringify({ text }),
      mentions: [{ key: "@_bot", id: { open_id: "bot" }, mentioned_type: "bot" }],
    },
  });
}

async function fixture(
  t: TestContext,
  options: {
    locale?: Locale;
    extraBindings?: Array<{ chatId: string; agentId: string }>;
    seedJobs?: (now: string) => Job[];
    decoratePort?: (port: AgentPort & { close(): Promise<void> }, paseo: FakePaseo) => AgentPort & { close(): Promise<void> };
    deferStart?: boolean;
  } = {},
) {
  const home = await mkdtemp(join(tmpdir(), "feishu-p018f-"));
  const root = join(home, "plugin-data", "feishu-bots");
  const clock = new FakeClock();
  const lark = new FakeLark();
  const paseo = new FakePaseo(clock);
  const settings = new FakeSettings(options.locale ?? "en");

  const store = new StateStore({ root });
  await store.load();
  await store.update(draft => {
    draft.bindings.push({ chatId: "chat", agentId: "agent", ownerOpenId: "owner", boundAt: clock.now() });
    for (const extra of options.extraBindings ?? []) {
      draft.bindings.push({ chatId: extra.chatId, agentId: extra.agentId, ownerOpenId: "owner", boundAt: clock.now() });
    }
    if (options.seedJobs) draft.jobs.push(...options.seedJobs(clock.now()));
  });
  await store.close();
  await writeAppSecret(root, { appId: APP_ID, appSecret: "fixture-secret" });

  const port: AgentPort & { close(): Promise<void> } = options.decoratePort
    ? options.decoratePort(paseo, paseo)
    : paseo;

  const make = () =>
    createRuntime({
      home,
      root,
      clock,
      preferences: settings.registerSettings(preferences),
      connect: async () => port,
      channel: cred => new FeishuChannel(cred, lark.deps),
      statusCards: false,
    });
  let runtime = make();
  t.after(async () => {
    await runtime.stop();
    await rm(home, { recursive: true, force: true });
  });
  if (!options.deferStart) await runtime.start();

  async function until(condition: () => boolean | Promise<boolean>, label = "condition did not become true") {
    const end = performance.now() + 4000;
    while (performance.now() < end) {
      clock.advance(0);
      if (await condition()) return;
      await tick();
    }
    assert.ok(await condition(), label);
  }

  return {
    home,
    root,
    file: join(root, "state.json"),
    clock,
    lark,
    paseo,
    until,
    get runtime() {
      return runtime;
    },
    replies: () => lark.sent.filter(c => !c.uuid.startsWith("st:") && !c.uuid.startsWith("fs-") && !c.uuid.startsWith("stop:")),
    stopNotices: () => lark.sent.filter(c => c.uuid.startsWith("stop:")),
    async restart() {
      await runtime.stop();
      runtime = make();
      await runtime.start();
    },
    async emit(raw = msgEvent()) {
      assert.deepEqual(await lark.emit(raw), { acked: true });
    },
    async done() {
      await until(() => runtime.status().pendingJobs === 0, "pendingJobs did not reach 0");
    },
    async state(): Promise<PluginState> {
      return JSON.parse(await readFile(join(root, "state.json"), "utf8")) as PluginState;
    },
  };
}

function dispatchWarnings(warnSpy: ReturnType<TestContext["mock"]["method"]>) {
  return warnSpy.mock.calls
    .filter(c => c.arguments[0] === "[feishu-bots]" && c.arguments[1] === "AGENT_UNAVAILABLE")
    .map(c => c.arguments[2] as Record<string, unknown>);
}

test("P018F-S1-tail-non-connection-error-diagnoses-backs-off-and-updates-status", async t => {
  const f = await fixture(t);
  const warnings = t.mock.method(console, "warn", () => {});
  let tailCalls = 0;
  const origTail = f.paseo.tail;
  t.mock.method(f.paseo, "tail", async (id: string, signal?: AbortSignal) => {
    tailCalls++;
    if (tailCalls === 1) throw new Error("provider opencode unavailable");
    return origTail(id, signal);
  });

  await f.emit(msgEvent("s1"));
  await f.until(() => tailCalls === 1 && f.clock.pending > 0, "first tail failure scheduled");

  const diag = dispatchWarnings(warnings);
  assert.equal(diag.length, 1);
  assert.deepEqual(diag[0], { operation: "dispatch", stage: "tail", attempt: 1, errorName: "Error" });
  assert.equal(f.runtime.status().code, "AGENT_UNAVAILABLE");

  // Must wait 1000ms (core.backoff(0)), not fixed 2000ms.
  f.clock.advance(999);
  await tick();
  assert.equal(tailCalls, 1);
  f.clock.advance(1);
  await f.done();

  assert.equal(tailCalls, 2);
  assert.equal(f.runtime.status().code, null);
  assert.equal(f.replies().length, 1);
  assert.match(JSON.stringify(f.replies()[0].card), /reply/);
});

test("P018F-S2-snapshot-non-connection-error-diagnoses-backs-off-and-updates-status", async t => {
  const f = await fixture(t);
  const warnings = t.mock.method(console, "warn", () => {});
  let snapCalls = 0;
  const origSnapshot = f.paseo.snapshot;
  t.mock.method(f.paseo, "snapshot", async (id: string, signal?: AbortSignal) => {
    snapCalls++;
    if (snapCalls <= 2) throw new TypeError("provider opencode snapshot error");
    return origSnapshot(id, signal);
  });

  await f.emit(msgEvent("s2"));
  await f.until(() => snapCalls === 1 && f.clock.pending > 0, "first snapshot failure");
  assert.equal(f.runtime.status().code, "AGENT_UNAVAILABLE");

  // First backoff: 1000ms
  f.clock.advance(999);
  await tick();
  assert.equal(snapCalls, 1);
  f.clock.advance(1);
  await f.until(() => snapCalls === 2 && f.clock.pending > 0, "second snapshot failure");

  // Second backoff: 3000ms
  f.clock.advance(2999);
  await tick();
  assert.equal(snapCalls, 2);
  f.clock.advance(1);
  await f.done();

  const diag = dispatchWarnings(warnings);
  assert.deepEqual(diag, [
    { operation: "dispatch", stage: "snapshot", attempt: 1, errorName: "TypeError" },
    { operation: "dispatch", stage: "snapshot", attempt: 2, errorName: "TypeError" },
  ]);
  assert.equal(f.runtime.status().code, null);
  assert.equal(f.replies().length, 1);
  assert.match(JSON.stringify(f.replies()[0].card), /reply/);
});

test("P018F-S3-consecutive-failures-exhaust-failDispatch-and-unblock-next-job", async t => {
  for (const locale of ["en", "zh-CN"] as const) {
    await t.test(`locale=${locale}`, async st => {
      const f = await fixture(st, { locale });
      const warnings = st.mock.method(console, "warn", () => {});
      let tailCalls = 0;
      const origTail = f.paseo.tail;
      st.mock.method(f.paseo, "tail", async (id: string, signal?: AbortSignal) => {
        tailCalls++;
        if (tailCalls <= BACKOFF_SEQUENCE.length + 1) {
          throw new Error("provider opencode unavailable");
        }
        return origTail(id, signal);
      });

      await f.emit(msgEvent("m1", "chat"));
      await f.emit(msgEvent("m2", "chat"));

      for (const [i, waitMs] of BACKOFF_SEQUENCE.entries()) {
        await f.until(() => tailCalls === i + 1 && f.clock.hasTimerAt(Date.parse(f.clock.now()) + waitMs), `wait step ${i}`);
        // Reverse assertion: before reaching the cap, m1 has not failed and m2 has not dispatched.
        assert.equal(f.replies().length, 0, "must not fail before reaching DISPATCH_MAX_ATTEMPTS");
        assert.equal(f.paseo.calls.length, 0);
        f.clock.advance(waitMs - 1);
        await tick();
        assert.equal(tailCalls, i + 1, `must wait full ${waitMs}ms backoff`);
        f.clock.advance(1);
      }

      await f.done();

      // m1 failed on the 9th attempt, sent localized failure reply, and m2 proceeded immediately!
      assert.equal(tailCalls, BACKOFF_SEQUENCE.length + 2);
      assert.equal(f.paseo.calls.length, 1);
      assert.equal(f.paseo.calls[0].messageId, "m2");
      assert.equal(f.replies().length, 2);

      const expectedText = locale === "en"
        ? (en as Record<string, string>).dispatchAgentUnavailable
        : (zhCN as Record<string, string>).dispatchAgentUnavailable;
      assert.ok(expectedText, "dispatchAgentUnavailable i18n key must exist");
      assert.ok(JSON.stringify(f.replies()[0].card).includes(expectedText));
      assert.match(JSON.stringify(f.replies()[1].card), /reply/);

      const saved = await f.state();
      const job1 = saved.jobs.find(j => j.id === "m1")!;
      const job2 = saved.jobs.find(j => j.id === "m2")!;
      assert.equal(job1.dispatch, "failed");
      assert.equal(job1.reply?.outcome, "error");
      assert.equal(job1.reply?.state, "sent");
      assert.equal(job2.dispatch, "sent");
      assert.equal(job2.reply?.state, "sent");
      assert.equal(dispatchWarnings(warnings).length, BACKOFF_SEQUENCE.length + 1);
      // m2 succeeded so status code is cleared.
      assert.equal(f.runtime.status().code, null);
    });
  }
});

test("P018F-S4-recovery-clears-counter-and-status-code", async t => {
  const f = await fixture(t);
  t.mock.method(console, "warn", () => {});
  let failUntil = 4;
  let tailCalls = 0;
  const origTail = f.paseo.tail;
  t.mock.method(f.paseo, "tail", async (id: string, signal?: AbortSignal) => {
    tailCalls++;
    if (tailCalls <= failUntil) throw new Error("provider temporarily unavailable");
    return origTail(id, signal);
  });

  await f.emit(msgEvent("m1"));
  for (const [i, waitMs] of [1000, 3000, 5000, 10000].entries()) {
    await f.until(() => tailCalls === i + 1 && f.clock.pending > 0);
    assert.equal(f.runtime.status().code, "AGENT_UNAVAILABLE");
    f.clock.advance(waitMs);
  }
  await f.done();
  assert.equal(f.runtime.status().code, null);
  assert.equal(f.replies().length, 1);
  assert.match(JSON.stringify(f.replies()[0].card), /reply/);

  // Counter must have been cleared: a second job failing 6 times (< limit) must start from 1000ms and succeed.
  failUntil = tailCalls + 6;
  const startCalls = tailCalls;
  await f.emit(msgEvent("m2"));
  for (const [i, waitMs] of [1000, 3000, 5000, 10000, 30000, 30000].entries()) {
    await f.until(() => tailCalls === startCalls + i + 1 && f.clock.pending > 0);
    f.clock.advance(waitMs);
  }
  await f.done();
  assert.equal(f.replies().length, 2);
  assert.match(JSON.stringify(f.replies()[1].card), /reply/);
});

test("P018F-S5-connection-errors-unchanged-and-never-fail-after-20-attempts", async t => {
  const f = await fixture(t);
  const warnings = t.mock.method(console, "warn", () => {});
  const connErrors = [
    Object.assign(new Error("lost"), { code: "DAEMON_CONNECTION_LOST" }),
    Object.assign(new Error("refused"), { code: "ECONNREFUSED" }),
    new Error("Timeout waiting for message (timeline)"),
    new Error("Daemon client closed"),
  ];
  let tailCalls = 0;
  const origTail = f.paseo.tail;
  t.mock.method(f.paseo, "tail", async (id: string, signal?: AbortSignal) => {
    tailCalls++;
    if (tailCalls <= 20) throw connErrors[(tailCalls - 1) % connErrors.length];
    return origTail(id, signal);
  });

  await f.emit(msgEvent("s5"));
  for (let i = 0; i < 20; i++) {
    await f.until(() => tailCalls === i + 1 && f.clock.pending > 0, `conn attempt ${i + 1}`);
    assert.equal(f.runtime.status().pendingJobs, 1);
    assert.equal(f.replies().length, 0);
    f.clock.advance(2000);
  }
  await f.done();

  assert.equal(tailCalls, 21);
  assert.equal(dispatchWarnings(warnings).length, 0);
  assert.ok(warnings.mock.calls.some(c => c.arguments[1] === "PASEO_UNAVAILABLE"));
  assert.equal(f.runtime.status().code, null);
  assert.equal(f.replies().length, 1);
  assert.match(JSON.stringify(f.replies()[0].card), /reply/);
});

test("P018F-S6-user-facing-error-unchanged", async t => {
  const f = await fixture(t);
  const warnings = t.mock.method(console, "warn", () => {});
  let tailCalls = 0;
  const origTail = f.paseo.tail;
  t.mock.method(f.paseo, "tail", async (id: string, signal?: AbortSignal) => {
    tailCalls++;
    if (tailCalls <= 2) throw new UserFacingError("AGENT_GONE");
    return origTail(id, signal);
  });

  await f.emit(msgEvent("s6"));
  await f.until(() => tailCalls === 1 && f.clock.pending > 0);
  assert.equal(warnings.mock.calls[0]?.arguments[1], "AGENT_GONE");
  assert.equal(dispatchWarnings(warnings).length, 0);
  f.clock.advance(2000);
  await f.until(() => tailCalls === 2 && f.clock.pending > 0);
  f.clock.advance(2000);
  await f.done();

  assert.equal(f.replies().length, 1);
  assert.match(JSON.stringify(f.replies()[0].card), /reply/);
});

test("P018F-S7-sending-stage-timeline-and-snapshot-errors-never-fail-job", async t => {
  let submittedCalls = 0;
  let snapshotCalls = 0;
  const f = await fixture(t, {
    seedJobs: now => [
      {
        id: "pred",
        chatId: "chat",
        agentId: "agent",
        text: "earlier",
        createdAt: now,
        dispatch: "sent",
        after: { epoch: "e", seq: 0 },
        reply: {
          text: "done",
          state: "sent",
          attempts: 0,
          cardsSent: 1,
          nextAt: now,
          code: null,
          messageId: "om_pred",
          outcome: "reply",
        },
        card: null,
      },
      {
        id: "sending-job",
        chatId: "chat",
        agentId: "agent",
        text: "follow-up",
        createdAt: now,
        dispatch: "sending",
        after: { epoch: "e", seq: 1 },
        reply: null,
        card: null,
        interruptOf: "pred",
        sendStartedAt: now,
      },
    ],
    decoratePort: (base, paseo) => Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
      submitted: async () => {
        submittedCalls++;
        if (submittedCalls <= 12) throw new Error("timeline refetch failed during sending");
        return "absent" as const;
      },
      snapshot: async (id: string, signal?: AbortSignal) => {
        snapshotCalls++;
        // After submitted recovers, fail snapshot 10 more times in sending stage.
        if (snapshotCalls <= 10) throw new Error("snapshot failed during sending");
        return paseo.snapshot(id, signal);
      },
    }),
    deferStart: true,
  });

  const warnings = t.mock.method(console, "warn", () => {});

  await f.runtime.start();

  // First 12 errors in submitted() (total 22 non-connection errors in sending stage across submitted + snapshot).
  const expectedBackoffs = [1000, 3000, 5000, 10000, 30000];
  for (let i = 0; i < 12; i++) {
    await f.until(() => submittedCalls === i + 1 && f.clock.pending > 0, `submitted err ${i + 1}`);
    const delayMs = expectedBackoffs[Math.min(i, expectedBackoffs.length - 1)];
    f.clock.advance(delayMs - 1);
    await tick();
    assert.equal(submittedCalls, i + 1, "must honor backoff delay in sending submitted stage");
    f.clock.advance(1);
  }

  for (let i = 0; i < 10; i++) {
    await f.until(() => snapshotCalls === i + 1 && f.clock.pending > 0, `snapshot err ${i + 1}`);
    const delayMs = expectedBackoffs[Math.min(12 + i, expectedBackoffs.length - 1)];
    f.clock.advance(delayMs - 1);
    await tick();
    assert.equal(snapshotCalls, i + 1, "must honor backoff delay in sending snapshot stage");
    f.clock.advance(1);
  }

  await f.done();

  // Reverse assertion: 22 consecutive errors in sending stage NEVER failed the job; it completed normally!
  assert.equal(f.replies().length, 1);
  assert.match(JSON.stringify(f.replies()[0].card), /reply/);
  const diag = dispatchWarnings(warnings);
  assert.equal(diag.length, 22);
  assert.deepEqual(diag[0], { operation: "dispatch", stage: "submitted", attempt: 1, errorName: "Error" });
  assert.deepEqual(diag[12], { operation: "dispatch", stage: "snapshot", attempt: 13, errorName: "Error" });
  assert.equal(f.runtime.status().code, null);
});

test("P018F-S8-stop-and-interrupt-never-emit-spurious-failure-reply", async t => {
  await t.test("S8a: /stop while sending-stage snapshot fails does not send failure reply", async st => {
    const gate = Promise.withResolvers<void>();
    const stopSnap: StopSnapshot = { archived: false, busy: true, activeTurnId: "turn-1" };
    let cancelled = false;
    let snapCalls = 0;
    const f = await fixture(st, {
      seedJobs: now => [
        {
          id: "job-stop",
          chatId: "chat",
          agentId: "agent",
          text: "work",
          createdAt: now,
          dispatch: "sending",
          after: { epoch: "e", seq: 0 },
          reply: null,
          card: null,
          sendStartedAt: now,
        },
      ],
      decoratePort: base => Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
        snapshot: async () => {
          snapCalls++;
          await gate.promise;
          throw new Error("provider unavailable");
        },
        stopSnapshot: async () => (cancelled ? { archived: false, busy: false, activeTurnId: null } : stopSnap),
        turnOf: async () => "turn-1",
        cancelAgent: async () => {
          cancelled = true;
        },
      }),
      deferStart: true,
    });
    st.mock.method(console, "warn", () => {});

    await f.runtime.start();
    await f.until(() => snapCalls === 1, "snapshot entered");
    await f.emit(msgEvent("stop-cmd", "chat", "owner", "停止", String(Date.parse(f.clock.now()))));
    await f.until(() => f.stopNotices().length === 1, "stop settled");

    gate.resolve();
    await tick();
    await delay(20);
    assert.equal(f.replies().length, 0);
    const saved = await f.state();
    const job = saved.jobs.find(j => j.id === "job-stop")!;
    assert.ok(job.stoppedAt);
    assert.equal(job.reply, null);
  });

  await t.test("S8b: failing interrupt successor does not supersede or fail predecessor", async st => {
    const f = await fixture(st);
    st.mock.method(console, "warn", () => {});
    f.paseo.finish = "timeout";

    await f.emit(msgEvent("m1"));
    await f.until(() => f.paseo.waits === 1 && f.clock.hasTimerAt(Date.parse(f.clock.now()) + 2000), "m1 waiting");

    let m2TailFails = 0;
    const origTail = f.paseo.tail;
    st.mock.method(f.paseo, "tail", async (id: string, signal?: AbortSignal) => {
      m2TailFails++;
      if (m2TailFails <= BACKOFF_SEQUENCE.length + 1) throw new Error("provider opencode unavailable");
      return origTail(id, signal);
    });

    const update = StateStore.prototype.update;
    const inject = st.mock.method(StateStore.prototype, "update", function (this: StateStore, mutate: Parameters<StateStore["update"]>[0]) {
      return update.call(this, draft => {
        const existed = draft.jobs.some(job => job.id === "m2");
        mutate(draft);
        const row = draft.jobs.find(job => job.id === "m2");
        if (!existed && row) row.interruptOf = "m1";
      });
    });
    try {
      await f.emit(msgEvent("m2"));
    } finally {
      inject.mock.restore();
    }
    f.clock.advance(2000);
    for (const [i, waitMs] of BACKOFF_SEQUENCE.entries()) {
      // m1 keeps its own progress timer pending, so wait for m2's exact backoff timer.
      await f.until(() => m2TailFails === i + 1 && f.clock.hasTimerAt(Date.parse(f.clock.now()) + waitMs));
      f.clock.advance(waitMs);
    }

    // Avoid polling readFile("state.json") concurrently with atomicWrite rename on Windows;
    // m1's second finalReply poll timer only schedules once m2's failDispatch update has settled.
    await f.until(
      () => m2TailFails === BACKOFF_SEQUENCE.length + 1 && f.paseo.waits === 2 && f.clock.hasTimerAt(Date.parse(f.clock.now()) + 4000),
      "m2 marked dispatch failed",
    );
    const mid = await f.state();
    assert.equal(mid.jobs.find(j => j.id === "m2")?.dispatch, "failed", "m2 marked dispatch failed");
    assert.equal(mid.jobs.find(j => j.id === "m1")?.supersededBy, undefined);

    // m1 was NOT superseded and completes normally; m2 then delivers its failure reply!
    f.paseo.finish = "idle";
    f.clock.advance(5000);
    await f.done();

    assert.equal(f.replies().length, 2);
    const m1Reply = f.replies().find(r => r.uuid === "m1:0");
    const m2Reply = f.replies().find(r => r.uuid === "m2:0");
    assert.ok(m1Reply && /reply/.test(JSON.stringify(m1Reply.card)));
    assert.ok(m2Reply && JSON.stringify(m2Reply.card).includes(en.dispatchAgentUnavailable));
  });
});

test("P018F-S9-diagnostic-detail-never-contains-error-message-or-sensitive-values", async t => {
  const f = await fixture(t);
  const warnings = t.mock.method(console, "warn", () => {});
  const winPath = ["C:", "Users", "someone", "secret", "file"].join("\\");
  const skSecret = "sk-" + "fixture1234567890abcd";
  const bearerTok = "Bearer " + "fixturetoken123456";
  const rawMessage = `${winPath} token=fixturesecret ${skSecret} ${bearerTok}`;

  let tailCalls = 0;
  const origTail = f.paseo.tail;
  t.mock.method(f.paseo, "tail", async (id: string, signal?: AbortSignal) => {
    tailCalls++;
    if (tailCalls === 1) throw new Error(rawMessage);
    return origTail(id, signal);
  });

  await f.emit(msgEvent("s9"));
  await f.until(() => tailCalls === 1 && f.clock.pending > 0);

  const diag = dispatchWarnings(warnings);
  assert.equal(diag.length, 1);
  assert.deepEqual(Object.keys(diag[0]).sort(), ["attempt", "errorName", "operation", "stage"]);
  const serialized = JSON.stringify(warnings.mock.calls.map(c => c.arguments));
  assert.equal(serialized.includes("someone"), false);
  assert.equal(serialized.includes("fixturesecret"), false);
  assert.equal(serialized.includes("fixture1234567890abcd"), false);
  assert.equal(serialized.includes("fixturetoken123456"), false);
  assert.equal(serialized.includes(rawMessage), false);

  f.clock.advance(1000);
  await f.done();
});

test("P018F-S10-restart-resets-memory-count-and-never-resends-failed-reply", async t => {
  const f = await fixture(t);
  t.mock.method(console, "warn", () => {});
  let tailCalls = 0;
  let shouldFail = true;
  const origTail = f.paseo.tail;
  t.mock.method(f.paseo, "tail", async (id: string, signal?: AbortSignal) => {
    tailCalls++;
    if (shouldFail) throw new Error("provider opencode unavailable");
    return origTail(id, signal);
  });

  await f.emit(msgEvent("s10"));
  // Fail 5 times before restart (< DISPATCH_MAX_ATTEMPTS).
  for (const [i, waitMs] of [1000, 3000, 5000, 10000, 30000].entries()) {
    await f.until(() => tailCalls === i + 1 && f.clock.pending > 0);
    f.clock.advance(waitMs);
  }
  await f.until(() => tailCalls === 6 && f.clock.pending > 0);
  assert.equal(f.replies().length, 0);

  // Restart resets in-memory retry count back to 0: survives another 8 failures before failing on the 9th.
  await f.restart();
  const baseCalls = tailCalls;
  for (const [i, waitMs] of BACKOFF_SEQUENCE.entries()) {
    await f.until(() => tailCalls === baseCalls + i + 1 && f.clock.pending > 0);
    assert.equal(f.replies().length, 0, "counter must have reset after restart");
    f.clock.advance(waitMs);
  }
  await f.done();
  assert.equal(f.replies().length, 1);
  assert.ok(JSON.stringify(f.replies()[0].card).includes(en.dispatchAgentUnavailable));

  // After restart, an already failed+replied job must NOT send another failure reply.
  shouldFail = false;
  await f.restart();
  await tick();
  await delay(20);
  assert.equal(f.runtime.status().pendingJobs, 0);
  assert.equal(f.replies().length, 1);
});

test("P018F-role-queue-dispatches-with-backoff-and-recovers-or-fails-cleanly", async t => {
  const root = await mkdtemp(join(tmpdir(), "p018f-role-"));
  const appId = "cli_0000000000000118";
  const ownerOpenId = "owner";
  const clock = new FakeClock();
  const boundAt = clock.now();
  const storage = assembleStorage(root, appId);
  const lark = new FakeLark();
  const warnings = t.mock.method(console, "warn", () => {});

  let tailCalls = 0;
  let sendingSnapCalls = 0;
  const sends: string[] = [];
  const runtime = createRoleRuntime(
    {
      appId,
      name: "role",
      description: "",
      origin: "import",
      enabled: true,
      managedBy: { appId, openId: ownerOpenId },
      target: { agentId: "role-agent", ownerOpenId, boundAt, cwd: root },
    },
    storage,
    {
      home: root,
      clock,
      statusCards: false,
      claimApplication: async () => async () => {},
      feishuForApp: async () => lark.deps,
      connectRole: async () => ({
        connected: () => true,
        async close() {},
        agent: {
          receiptsSupported: async () => true,
          snapshot: async () => ({ archived: false, busy: false }),
          tail: async () => {
            tailCalls++;
            if (tailCalls <= BACKOFF_SEQUENCE.length + 1) throw new Error("provider opencode unavailable");
            return { epoch: "e", seq: sends.length };
          },
          submitted: async () => "absent",
          send: async (_id, _text, key) => {
            if (++sendingSnapCalls <= 2) throw new Error("send failed transiently");
            sends.push(key);
            return "accepted";
          },
          finalReply: async () => ({ kind: "reply", text: "role-reply" }),
        },
      }),
    },
  );

  t.after(async () => {
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  });

  await storage.secrets.write({ appId, appSecret: "fixture" });
  await storage.state.update(state => {
    state.f6AppId = appId;
    state.verifiedFeishuIdentity = { appId, openId: ownerOpenId, verifiedAt: boundAt };
  });
  await runtime.start();

  const until = async (fn: () => boolean, label: string) => {
    const end = performance.now() + 4000;
    while (!fn() && performance.now() < end) {
      clock.advance(0);
      await tick();
    }
    assert.ok(fn(), label);
  };

  const ev = (id: string) =>
    wireEvent({
      sender: { sender_id: { open_id: ownerOpenId }, sender_type: "user" },
      message: {
        message_id: id,
        chat_id: "private",
        chat_type: "p2p",
        create_time: "1767225600000",
        message_type: "text",
        content: JSON.stringify({ text: "hello" }),
      },
    });

  assert.deepEqual(await lark.emit(ev("r1")), { acked: true });
  await until(() => tailCalls === 1 && clock.hasTimerAt(Date.parse(clock.now()) + 1000), "role tail 1");
  // Admitting r2 must NOT abort r1's dispatch backoff wait; r1 runs full BACKOFF_SEQUENCE.
  assert.deepEqual(await lark.emit(ev("r2")), { acked: true });
  for (const [i, waitMs] of BACKOFF_SEQUENCE.entries()) {
    await until(() => tailCalls === i + 1 && clock.hasTimerAt(Date.parse(clock.now()) + waitMs), `role tail ${i + 1}`);
    clock.advance(waitMs);
  }
  await until(() => sendingSnapCalls === 1 && clock.hasTimerAt(Date.parse(clock.now()) + 1000), "r2 send error 1");
  clock.advance(1000);
  await until(() => sendingSnapCalls === 2 && clock.hasTimerAt(Date.parse(clock.now()) + 3000), "r2 send error 2");
  clock.advance(3000);
  await until(() => lark.sent.length === 2, "both r1 failure and r2 reply sent");

  assert.ok(JSON.stringify(lark.sent[0].card).includes(en.dispatchAgentUnavailable));
  assert.match(JSON.stringify(lark.sent[1].card), /role-reply/);
  assert.ok(dispatchWarnings(warnings).some(d => d.stage === "tail" && d.attempt === 1));
  assert.ok(dispatchWarnings(warnings).some(d => d.stage === "send" && d.attempt === 1));
});

test("P018F-RV1-Major1-store-update-error-not-misclassified-as-agent-unavailable", async t => {
  await t.test("createRuntime: store.update ENOSPC after tail uses INTERNAL and never fails job", async st => {
    const f = await fixture(st);
    const warnings = st.mock.method(console, "warn", () => {});
    let writeErrors = 0;
    const origUpdate = StateStore.prototype.update;
    const spy = st.mock.method(StateStore.prototype, "update", function (
      this: StateStore,
      mutate: Parameters<StateStore["update"]>[0],
      beforePublish?: Parameters<StateStore["update"]>[1],
    ) {
      return origUpdate.call(this, draft => {
        mutate(draft);
        if (writeErrors < 10 && draft.jobs.some(j => j.id === "m1" && j.dispatch === "sending")) {
          writeErrors++;
          throw new Error("ENOSPC");
        }
      }, beforePublish);
    });

    try {
      await f.emit(msgEvent("m1"));
      for (let i = 0; i < 10; i++) {
        await f.until(() => writeErrors === i + 1 && f.clock.pending > 0, `write error ${i + 1}`);
        assert.equal(dispatchWarnings(warnings).length, 0, "store.update error must not log AGENT_UNAVAILABLE");
        assert.notEqual(f.runtime.status().code, "AGENT_UNAVAILABLE");
        assert.equal(f.replies().length, 0, "store.update error must not failDispatch");
        f.clock.advance(2000);
      }
      await f.done();
      assert.equal(dispatchWarnings(warnings).length, 0);
      assert.ok(warnings.mock.calls.some(c => c.arguments[1] === "INTERNAL"));
      assert.equal(f.replies().length, 1);
      assert.match(JSON.stringify(f.replies()[0].card), /reply/);
    } finally {
      spy.mock.restore();
    }
  });

  await t.test("createRoleQueue: store.update ENOSPC after tail uses INTERNAL and never fails job", async st => {
    const root = await mkdtemp(join(tmpdir(), "p018f-rv1-role-m1-"));
    const appId = "cli_0000000000000218";
    const ownerOpenId = "owner";
    const clock = new FakeClock();
    const boundAt = clock.now();
    const storage = assembleStorage(root, appId);
    const lark = new FakeLark();
    const warnings = st.mock.method(console, "warn", () => {});
    let writeErrors = 0;
    const origUpdate = StateStore.prototype.update;
    const spy = st.mock.method(StateStore.prototype, "update", function (
      this: StateStore,
      mutate: Parameters<StateStore["update"]>[0],
      beforePublish?: Parameters<StateStore["update"]>[1],
    ) {
      return origUpdate.call(this, draft => {
        mutate(draft);
        if (writeErrors < 10 && draft.jobs.some(j => j.id === "r-disk" && j.dispatch === "sending")) {
          writeErrors++;
          throw new Error("ENOSPC");
        }
      }, beforePublish);
    });

    const runtime = createRoleRuntime(
      {
        appId, name: "role", description: "", origin: "import", enabled: true,
        managedBy: { appId, openId: ownerOpenId },
        target: { agentId: "role-agent", ownerOpenId, boundAt, cwd: root },
      },
      storage,
      {
        home: root, clock, statusCards: false,
        claimApplication: async () => async () => {},
        feishuForApp: async () => lark.deps,
        connectRole: async () => ({
          connected: () => true, async close() {},
          agent: {
            receiptsSupported: async () => true,
            snapshot: async () => ({ archived: false, busy: false }),
            tail: async () => ({ epoch: "e", seq: 0 }),
            submitted: async () => "absent",
            send: async () => "accepted",
            finalReply: async () => ({ kind: "reply", text: "role-ok" }),
          },
        }),
      },
    );
    st.after(async () => { spy.mock.restore(); await runtime.dispose(); await rm(root, { recursive: true, force: true }); });
    await storage.secrets.write({ appId, appSecret: "fixture" });
    await storage.state.update(s => { s.f6AppId = appId; s.verifiedFeishuIdentity = { appId, openId: ownerOpenId, verifiedAt: boundAt }; });
    await runtime.start();

    const ev = wireEvent({
      sender: { sender_id: { open_id: ownerOpenId }, sender_type: "user" },
      message: { message_id: "r-disk", chat_id: "private", chat_type: "p2p", create_time: "1767225600000", message_type: "text", content: JSON.stringify({ text: "hi" }) },
    });
    assert.deepEqual(await lark.emit(ev), { acked: true });
    for (let i = 0; i < 10; i++) {
      const end = performance.now() + 3000;
      while ((writeErrors < i + 1 || clock.pending === 0) && performance.now() < end) { clock.advance(0); await tick(); }
      assert.equal(writeErrors, i + 1);
      assert.equal(dispatchWarnings(warnings).length, 0);
      assert.equal(lark.sent.length, 0);
      clock.advance(2000);
    }
    const end = performance.now() + 3000;
    while (lark.sent.length === 0 && performance.now() < end) { clock.advance(0); await tick(); }
    assert.equal(lark.sent.length, 1);
    assert.match(JSON.stringify(lark.sent[0].card), /role-ok/);
  });
});

test("P018F-RV1-Major2-role-queue-repro-b2-c2-status-and-clock", async t => {
  await t.test("REPRO-B2: 9 incoming messages at t=0 must not abort head backoff wait", async st => {
    const root = await mkdtemp(join(tmpdir(), "p018f-rv1-b2-"));
    const appId = "cli_0000000000000318";
    const ownerOpenId = "owner";
    const clock = new FakeClock();
    const boundAt = clock.now();
    const storage = assembleStorage(root, appId);
    const lark = new FakeLark();
    st.mock.method(console, "warn", () => {});

    let tailCalls = 0;
    const runtime = createRoleRuntime(
      {
        appId, name: "role", description: "", origin: "import", enabled: true,
        managedBy: { appId, openId: ownerOpenId },
        target: { agentId: "role-agent", ownerOpenId, boundAt, cwd: root },
      },
      storage,
      {
        home: root, clock, statusCards: false,
        claimApplication: async () => async () => {},
        feishuForApp: async () => lark.deps,
        connectRole: async () => ({
          connected: () => true, async close() {},
          agent: {
            receiptsSupported: async () => true,
            snapshot: async () => ({ archived: false, busy: false }),
            tail: async () => {
              tailCalls++;
              if (tailCalls <= BACKOFF_SEQUENCE.length + 1) throw new Error("provider opencode unavailable");
              return { epoch: "e", seq: 0 };
            },
            submitted: async () => "absent",
            send: async () => "accepted",
            finalReply: async () => ({ kind: "reply", text: "role-reply" }),
          },
        }),
      },
    );
    st.after(async () => { await runtime.dispose(); await rm(root, { recursive: true, force: true }); });
    await storage.secrets.write({ appId, appSecret: "fixture" });
    await storage.state.update(s => { s.f6AppId = appId; s.verifiedFeishuIdentity = { appId, openId: ownerOpenId, verifiedAt: boundAt }; });
    await runtime.start();

    const ev = (id: string) => wireEvent({
      sender: { sender_id: { open_id: ownerOpenId }, sender_type: "user" },
      message: { message_id: id, chat_id: "private", chat_type: "p2p", create_time: "1767225600000", message_type: "text", content: JSON.stringify({ text: "hi" }) },
    });

    for (let i = 1; i <= 9; i++) {
      assert.deepEqual(await lark.emit(ev(`b2-${i}`)), { acked: true });
      await tick();
    }
    await delay(30);
    // Without advancing clock, m1 must still only have 1 tail call and remain pending!
    assert.equal(tailCalls, 1);
    assert.equal(clock.pending, 1);
    assert.equal(lark.sent.length, 0);
    assert.equal(storage.state.get().jobs[0].dispatch, "pending");
    // Check unified clock: createdAt uses injected FakeClock.now() ("2026-01-01..."), not wall-clock.
    assert.equal(storage.state.get().jobs[0].createdAt, "2026-01-01T00:00:00.000Z");
    assert.equal(runtime.status().code, "AGENT_UNAVAILABLE");

    for (const [i, waitMs] of BACKOFF_SEQUENCE.entries()) {
      const end = performance.now() + 3000;
      while ((tailCalls < i + 1 || !clock.hasTimerAt(Date.parse(clock.now()) + waitMs)) && performance.now() < end) { clock.advance(0); await tick(); }
      clock.advance(waitMs);
    }
    const end = performance.now() + 4000;
    while (lark.sent.length < 9 && performance.now() < end) { clock.advance(0); await tick(); }
    assert.equal(lark.sent.length, 9);
    assert.ok(JSON.stringify(lark.sent[0].card).includes(en.dispatchAgentUnavailable));
    for (let i = 1; i < 9; i++) assert.match(JSON.stringify(lark.sent[i].card), /role-reply/);
    assert.equal(runtime.status().code, null);
  });

  await t.test("REPRO-C2: role queue snapshot.busy resets dispatchAttempts and status code", async st => {
    const root = await mkdtemp(join(tmpdir(), "p018f-rv1-c2-"));
    const appId = "cli_0000000000000418";
    const ownerOpenId = "owner";
    const clock = new FakeClock();
    const boundAt = clock.now();
    const storage = assembleStorage(root, appId);
    const lark = new FakeLark();
    const warnings = st.mock.method(console, "warn", () => {});

    let snapCalls = 0;
    let started = false;
    const runtime = createRoleRuntime(
      {
        appId, name: "role", description: "", origin: "import", enabled: true,
        managedBy: { appId, openId: ownerOpenId },
        target: { agentId: "role-agent", ownerOpenId, boundAt, cwd: root },
      },
      storage,
      {
        home: root, clock, statusCards: false,
        claimApplication: async () => async () => {},
        feishuForApp: async () => lark.deps,
        connectRole: async () => ({
          connected: () => true, async close() {},
          agent: {
            receiptsSupported: async () => true,
            snapshot: async () => {
              if (!started) return { archived: false, busy: false };
              snapCalls++;
              if (snapCalls <= 5) throw new Error("provider unavailable");
              if (snapCalls === 6) return { archived: false, busy: true };
              if (snapCalls <= 10) throw new Error("provider unavailable again");
              return { archived: false, busy: false };
            },
            tail: async () => ({ epoch: "e", seq: 0 }),
            submitted: async () => "absent",
            send: async () => "accepted",
            finalReply: async () => ({ kind: "reply", text: "c2-ok" }),
          },
        }),
      },
    );
    st.after(async () => { await runtime.dispose(); await rm(root, { recursive: true, force: true }); });
    await storage.secrets.write({ appId, appSecret: "fixture" });
    await storage.state.update(s => { s.f6AppId = appId; s.verifiedFeishuIdentity = { appId, openId: ownerOpenId, verifiedAt: boundAt }; });
    await runtime.start();
    started = true;

    const until = async (fn: () => boolean, label: string) => {
      const end = performance.now() + 3000;
      while (!fn() && performance.now() < end) { clock.advance(0); await tick(); }
      assert.ok(fn(), label);
    };

    const ev = wireEvent({
      sender: { sender_id: { open_id: ownerOpenId }, sender_type: "user" },
      message: { message_id: "c2-1", chat_id: "private", chat_type: "p2p", create_time: "1767225600000", message_type: "text", content: JSON.stringify({ text: "hi" }) },
    });
    assert.deepEqual(await lark.emit(ev), { acked: true });

    // First 5 failures
    for (const [i, waitMs] of [1000, 3000, 5000, 10000, 30000].entries()) {
      await until(() => snapCalls === i + 1 && clock.pending > 0, `first 5 fail ${i + 1}`);
      assert.equal(runtime.status().code, "AGENT_UNAVAILABLE");
      clock.advance(waitMs);
    }
    // 6th call returns busy: true (recovers -> clears dispatchAttempts and status code!)
    await until(() => snapCalls === 6 && clock.pending > 0, "busy recovery");
    assert.equal(runtime.status().code, null);
    clock.advance(1000);

    // 4 more failures: total 9 failures overall, but counter must start from attempt: 1!
    for (const [i, waitMs] of [1000, 3000, 5000, 10000].entries()) {
      await until(() => snapCalls === 7 + i && clock.pending > 0, `second 4 fail ${i + 1}`);
      assert.equal(lark.sent.length, 0, "must not exhaust after busy reset");
      clock.advance(waitMs);
    }
    await until(() => lark.sent.length === 1, "c2-ok delivered");
    assert.match(JSON.stringify(lark.sent[0].card), /c2-ok/);
    assert.equal(runtime.status().code, null);
    const diag = dispatchWarnings(warnings);
    assert.equal(diag[5]?.attempt, 1, "attempt must reset to 1 after busy recovery");
  });
});

test("P018F-RV1-Major3-M4-same-job-recovery-resets-count-and-clears-reserve-leak", async t => {
  await t.test("M4: sending-stage same job resets attempt after uncertain send recovery", async st => {
    let submittedCalls = 0;
    let sendCalls = 0;
    const f = await fixture(st, {
      seedJobs: now => [
        { id: "pred", chatId: "chat", agentId: "agent", text: "p", createdAt: now, dispatch: "sent",
          after: { epoch: "e", seq: 0 }, turnEnded: "completed",
          reply: { text: "done", state: "sent", attempts: 0, cardsSent: 1, nextAt: now, code: null, messageId: "om_p", outcome: "reply" },
          card: null },
        { id: "same-sending", chatId: "chat", agentId: "agent", text: "f", createdAt: now, dispatch: "sending",
          after: { epoch: "e", seq: 0 }, reply: null, card: null, interruptOf: "pred", sendStartedAt: now },
      ],
      decoratePort: (base, paseo) => Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
        submitted: async () => {
          submittedCalls++;
          if (submittedCalls <= 3 || submittedCalls === 4) {
            if (submittedCalls <= 3) throw new Error("timeline glitch 1");
            return "absent" as const;
          }
          if (submittedCalls <= 6) throw new Error("timeline glitch 2");
          return "absent" as const;
        },
        send: async (id: string, text: string, key: string, signal?: AbortSignal, att?: unknown, beh?: "interrupt" | "queue") => {
          sendCalls++;
          if (sendCalls === 1) return "uncertain" as const;
          return paseo.send(id, text, key, signal, att as never, beh);
        },
      }),
      deferStart: true,
    });
    const warnings = st.mock.method(console, "warn", () => {});
    await f.runtime.start();

    for (const [i, waitMs] of [1000, 3000, 5000].entries()) {
      await f.until(() => submittedCalls === i + 1 && f.clock.pending > 0);
      f.clock.advance(waitMs);
    }
    // 4th submitted returns "absent", send returns "uncertain" -> retry(false) clears sendingBackoffAttempts!
    await f.until(() => sendCalls === 1 && f.clock.pending > 0);
    f.clock.advance(1000);
    // 5th submitted throws -> MUST be attempt: 1 (not 4) and 1000ms (not 10000ms)!
    await f.until(() => submittedCalls === 5 && f.clock.pending > 0);
    const diag5 = dispatchWarnings(warnings);
    assert.equal(diag5[3]?.attempt, 1, "sendingBackoffAttempts must reset to 1 after send recovery");
    f.clock.advance(999);
    await tick();
    assert.equal(submittedCalls, 5, "must wait 1000ms after reset, not 10000ms");
    f.clock.advance(1);
    await f.until(() => submittedCalls === 6 && f.clock.pending > 0);
    f.clock.advance(3000);
    await f.done();
    assert.equal(f.replies().length, 1);
  });

  await t.test("M4/REPRO-D/Minor-1: reserveInterrupt backs off, resets on recovery, and clears after reply", async st => {
    const f = await fixture(st);
    const warnings = st.mock.method(console, "warn", () => {});
    f.paseo.finish = "timeout";
    await f.emit(msgEvent("d1"));
    await f.until(() => f.paseo.waits === 1 && f.clock.hasTimerAt(Date.parse(f.clock.now()) + 2000));

    let snapCalls = 0;
    const origSnap = f.paseo.snapshot;
    st.mock.method(f.paseo, "snapshot", async (id: string, signal?: AbortSignal) => {
      snapCalls++;
      // Fail 4 times in reserveInterrupt (backoffs: 1s, 3s, 5s, 10s), then recover (busy: true) on 5th,
      // then fail on 6th (d2 pending) and verify attempt resets to 1!
      if (snapCalls <= 4) throw new Error("reserve snapshot unavailable");
      if (snapCalls === 5) return { archived: false, busy: true };
      if (snapCalls === 6) throw new Error("reserve snapshot unavailable again");
      return origSnap(id, signal);
    });

    await f.emit(msgEvent("d2"));
    await f.until(() => snapCalls === 1 && f.clock.hasTimerAt(Date.parse(f.clock.now()) + 4000));
    // d1's finalReply poll is 4000ms (>= 1000ms reserve backoff), so advancing 4000ms hits snapCalls=2.
    f.clock.advance(4000);
    await f.until(() => snapCalls === 2 && f.clock.hasTimerAt(Date.parse(f.clock.now()) + 5000));
    // Next d1 finalReply poll is 5000ms (>= 3000ms reserve backoff), hits snapCalls=3.
    f.clock.advance(5000);
    await f.until(() => snapCalls === 3 && f.clock.hasTimerAt(Date.parse(f.clock.now()) + 5000));
    // Next d1 finalReply poll is 5000ms (>= 5000ms reserve backoff), hits snapCalls=4 (10000ms backoff!).
    f.clock.advance(5000);
    await f.until(() => snapCalls === 4 && f.clock.hasTimerAt(Date.parse(f.clock.now()) + 5000));
    // Minor-1: at +5000ms, d1 finalReply polls again, but reserveInterrupt MUST skip because 10000ms backoff hasn't elapsed!
    f.clock.advance(5000);
    await f.until(() => f.paseo.waits >= 5 && f.clock.hasTimerAt(Date.parse(f.clock.now()) + 5000));
    assert.equal(snapCalls, 4, "Minor-1: reserveInterrupt must honor 10000ms backoff across finalReply polls");
    f.clock.advance(5000);
    // At +10000ms, snapCalls=5 succeeds (busy: true -> clears count), then d2 runs pending step -> snapCalls=6!
    await f.until(() => snapCalls >= 6 && f.clock.hasTimerAt(Date.parse(f.clock.now()) + 1000));
    const diag = dispatchWarnings(warnings);
    assert.deepEqual(diag.map(d => d.attempt), [1, 2, 3, 4, 1]);

    f.paseo.finish = "idle";
    f.clock.advance(5000);
    await f.done();
    assert.equal(f.runtime.status().code, null);
  });
});

test("P018F-RV1-Major3-M8-terminal-stop-or-superseded-blocks-failDispatch", async t => {
  for (const mode of ["stopped", "superseded"] as const) {
    await t.test(`M8 guard catches ${mode} on 9th pending tail failure`, async st => {
      let runtimeStore: StateStore | undefined;
      const origUpdate = StateStore.prototype.update;
      let injectConcurrentTerminal = false;
      const spy = st.mock.method(StateStore.prototype, "update", function (
        this: StateStore,
        mutate: Parameters<StateStore["update"]>[0],
        beforePublish?: Parameters<StateStore["update"]>[1],
      ) {
        runtimeStore = this;
        return origUpdate.call(this, draft => {
          if (injectConcurrentTerminal) {
            const row = draft.jobs.find(j => j.id === "m8");
            if (row) {
              if (mode === "stopped") row.stoppedAt = "2026-01-01T00:05:00.000Z";
              else row.supersededBy = { id: "m8-next", at: "2026-01-01T00:05:00.000Z" };
            }
          }
          mutate(draft);
        }, beforePublish);
      });

      const f = await fixture(st);
      st.mock.method(console, "warn", () => {});
      const gate = Promise.withResolvers<void>();
      let tailCalls = 0;
      const origTail = f.paseo.tail;
      st.mock.method(f.paseo, "tail", async (id: string, signal?: AbortSignal) => {
        tailCalls++;
        if (tailCalls <= BACKOFF_SEQUENCE.length) throw new Error("provider opencode unavailable");
        if (tailCalls === BACKOFF_SEQUENCE.length + 1) {
          await gate.promise;
          throw new Error("provider opencode unavailable");
        }
        return origTail(id, signal);
      });

      try {
        await f.emit(msgEvent("m8"));
        for (const [i, waitMs] of BACKOFF_SEQUENCE.entries()) {
          await f.until(() => tailCalls === i + 1 && f.clock.pending > 0);
          f.clock.advance(waitMs);
        }
        await f.until(() => tailCalls === BACKOFF_SEQUENCE.length + 1, "9th tail entered");

        // Inject concurrent stop/supersede right before failDispatch commits (tests update() & failDispatch guards).
        injectConcurrentTerminal = true;
        assert.ok(runtimeStore);
        gate.resolve();
        await tick();
        await delay(30);

        assert.equal(f.replies().length, 0, "must not send failure reply once stopped or superseded");
        const saved = await f.state();
        const row = saved.jobs.find(j => j.id === "m8")!;
        assert.equal(row.dispatch, "pending");
        assert.equal(row.reply, null);
      } finally {
        spy.mock.restore();
      }
    });
  }
});

test("P018F-RV1-Minor3-and-Minor4-errorName-sanitized-and-tail-generation-fence", async t => {
  await t.test("Minor-3: malicious error.name falls back to Error", async st => {
    const f = await fixture(st);
    const warnings = st.mock.method(console, "warn", () => {});
    let tailCalls = 0;
    const origTail = f.paseo.tail;
    st.mock.method(f.paseo, "tail", async (id: string, signal?: AbortSignal) => {
      tailCalls++;
      if (tailCalls === 1) {
        const err = new Error("bad");
        err.name = "Bad\nName " + ["C:", "Users", "someone"].join("\\");
        throw err;
      }
      return origTail(id, signal);
    });

    await f.emit(msgEvent("m3-name"));
    await f.until(() => tailCalls === 1 && f.clock.pending > 0);
    const diag = dispatchWarnings(warnings);
    assert.equal(diag[0]?.errorName, "Error");
    f.clock.advance(1000);
    await f.done();
  });

  await t.test("Minor-4: late tail resolution after shutdown does not clear PASEO_UNAVAILABLE", async st => {
    const gate = Promise.withResolvers<{ epoch: string; seq: number }>();
    let tailEntered = false;
    const f = await fixture(st, {
      decoratePort: base => Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
        tail: async () => {
          tailEntered = true;
          return gate.promise;
        },
        close: async () => {},
      }),
    });
    await f.emit(msgEvent("m4-gen"));
    await f.until(() => tailEntered, "tail entered");

    // Simulate a previous AGENT_UNAVAILABLE before shutdown("PASEO_UNAVAILABLE") — or shutdown("PASEO_UNAVAILABLE") directly.
    await f.runtime.stop("PASEO_UNAVAILABLE");
    assert.equal(f.runtime.status().code, "PASEO_UNAVAILABLE");

    // Late tail resolves after shutdown completed: must NOT clear code to null!
    gate.resolve({ epoch: "e", seq: 0 });
    await tick();
    await delay(20);
    assert.equal(f.runtime.status().code, "PASEO_UNAVAILABLE");
  });
});
