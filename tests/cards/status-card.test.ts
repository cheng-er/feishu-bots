import assert from "node:assert/strict";
import fs, { mkdtemp, readFile, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as tick, setTimeout as delay } from "node:timers/promises";
import { createRuntime } from "../../server/runtime.ts";
import { statusAssets } from "../../server/channel/feishu/status-assets.ts";
import { createStatusImages } from "../../server/cards/status-images.ts";
import { createStatusLane, resetPanelFallbackForTest } from "../../server/cards/status-lane.ts";
import { createJob } from "../../server/core/jobs.ts";
import { renderStatusCard, statusCardUuid } from "../../server/core/status-card.ts";
import { writeAppSecret } from "../../server/store/secret-store.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { en } from "../../shared/i18n/en.ts";
import { zhCN } from "../../shared/i18n/zh-CN.ts";
import { preferences } from "../../shared/settings.ts";
import type { Job, PluginState } from "../../shared/state.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLarkHttp } from "../fakes/fake-lark-http.ts";
import { wireEvent } from "../fakes/fake-lark.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { FakeSettings } from "../fakes/fake-settings.ts";

const appId = "cli_0000000000000001";
const tz = "Asia/Shanghai";

function msgEvent(id: string, chatId = "chat", text = "hello") {
  return wireEvent({
    sender: { sender_id: { open_id: "owner" }, sender_type: "user" },
    message: {
      message_id: id, chat_id: chatId, chat_type: "group",
      message_type: "text", create_time: "1700000000000",
      content: JSON.stringify({ text }),
    },
  });
}

function isStatusUuid(uuid: string) {
  return uuid.startsWith("st:") || uuid.startsWith("fs-");
}

async function setup(t: TestContext, opts: { bindings?: [string, string][]; locale?: "en" | "zh-CN"; deferStart?: boolean; statusCards?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), "feishu-card-lane-"));
  const clock = new FakeClock();
  const paseo = new FakePaseo(clock);
  const lark = new FakeLarkHttp();
  const feishu = await lark.install(t);
  const settings = new FakeSettings(opts.locale ?? "en");
  const store = new StateStore({ root });
  await store.load();
  await store.update(draft => {
    for (const [chatId, agentId] of opts.bindings ?? [["chat", "agent"]]) {
      draft.bindings.push({ chatId, agentId, ownerOpenId: "owner", boundAt: clock.now() });
    }
  });
  await store.close();
  await writeAppSecret(root, { appId, appSecret: "fixture" });

  const make = () => createRuntime({
    home: root, root, clock, connect: async () => paseo, feishu,
    preferences: settings.registerSettings(preferences), timeZone: tz, statusCards: opts.statusCards,
  });
  let runtime = make();
  t.after(async () => {
    await runtime.stop();
    await rm(root, { recursive: true, force: true });
  });
  if (!opts.deferStart) await runtime.start();

  async function until(condition: () => boolean | Promise<boolean>) {
    const end = performance.now() + 5000;
    while (!(await condition()) && performance.now() < end) { clock.advance(0); await tick(); }
    assert.ok(await condition(), "condition timed out");
  }
  const saved = async () => JSON.parse(await readFile(join(root, "state.json"), "utf8")) as { jobs: Job[] };
  async function untilSaved(pred: (jobs: Job[]) => boolean) {
    const end = performance.now() + 5000;
    while (performance.now() < end) {
      if (pred((await saved()).jobs)) return;
      await delay(25);
    }
    assert.ok(pred((await saved()).jobs), "saved condition timed out");
  }
  const statusSent = () => lark.sent.filter(c => isStatusUuid(c.uuid));
  const replySent = () => lark.sent.filter(c => !isStatusUuid(c.uuid));
  return {
    root, clock, paseo, lark, settings, until, untilSaved, saved, statusSent, replySent,
    get runtime() { return runtime; },
    async restart() { await runtime.stop(); runtime = make(); await runtime.start(); },
    async emit(id: string, chatId = "chat", text = "hello") {
      assert.deepEqual(await lark.invoke(msgEvent(id, chatId, text)), undefined);
    },
  };
}

test("F3-B01 normal round-trip from thinking to tool to writing to done", async t => {
  const f = await setup(t);
  f.paseo.finish = "timeout";
  f.paseo.responseItems = [];
  f.lark.send = req => req.data.uuid === statusCardUuid("m1")
    ? { body: { code: 0, data: { message_id: "card_msg_1" } } }
    : { body: { code: 0, data: { message_id: "reply_msg_1" } } };

  await f.emit("m1", "chat", "please help");
  await f.until(() => f.statusSent().length === 1 && f.paseo.waits === 1);
  assert.equal(f.statusSent()[0].uuid, statusCardUuid("m1"));
  assert.deepEqual(f.statusSent()[0].card, renderStatusCard({ kind: "thinking", endedAt: null }, { texts: en, timeZone: tz, spinnerKey: "img_1", jobId: "m1", updatedAt: f.clock.now() }));

  // Append tool_call in same turn -> next poll updates progress -> patch to tool.
  const searchSteps = [{ kind: "tool" as const, action: "search" as const, name: "search", target: "q" }];
  f.paseo.append("agent", "m1", { type: "tool_call", callId: "c1", name: "search",
    detail: { type: "search", query: "q" }, error: null, status: "completed" });
  f.clock.advance(2000);
  await f.until(() => f.lark.patched.length === 1);
  assert.equal(f.lark.patched[0].messageId, "card_msg_1");
  assert.deepEqual(f.lark.patched[0].card, renderStatusCard({ kind: "tool", endedAt: null }, { texts: en, timeZone: tz, spinnerKey: "img_1", jobId: "m1", steps: searchSteps, updatedAt: f.clock.now() }));

  // Append assistant_message -> next poll sees writing -> patch to writing.
  f.paseo.append("agent", "m1", { type: "assistant_message", text: "final answer" });
  f.clock.advance(4000);
  await f.until(() => f.lark.patched.length === 2);
  assert.equal(f.lark.patched[1].messageId, "card_msg_1");
  assert.deepEqual(f.lark.patched[1].card, renderStatusCard({ kind: "writing", endedAt: null }, { texts: en, timeZone: tz, spinnerKey: "img_1", jobId: "m1", steps: searchSteps, updatedAt: f.clock.now() }));

  // Turn completes -> formal reply sent -> card patched to done with endedAt.
  f.paseo.finish = "idle";
  f.clock.advance(5000);
  await f.until(() => f.replySent().length === 1);
  f.clock.advance(2000);
  await f.until(() => f.lark.patched.length === 3);
  const doneTime = f.clock.now();
  assert.equal(f.lark.patched[2].messageId, "card_msg_1");
  assert.deepEqual(f.lark.patched[2].card, renderStatusCard({ kind: "done", endedAt: doneTime }, { texts: en, timeZone: tz, steps: searchSteps }));
  assert.equal(f.statusSent().length, 1);
  assert.deepEqual(f.replySent()[0].card, { schema: "2.0", config: { update_multi: true, summary: { content: "final answer" } },
    body: { elements: [{ tag: "markdown", content: "final answer" }] } });
});

test("F3-B02 queued second job has no spinner then switches to thinking", async t => {
  const f = await setup(t);
  const update = StateStore.prototype.update;
  t.mock.method(StateStore.prototype, "update", function (this: StateStore, mutate: Parameters<StateStore["update"]>[0]) {
    return update.call(this, draft => {
      mutate(draft);
      if (draft.jobs.some(job => job.id === "m2" && job.interruptOf === "m1")) throw Error("fixture intent write failed");
    });
  });
  f.paseo.finish = "timeout";
  f.paseo.responseItems = [];
  await f.emit("m1");
  await f.emit("m2");
  await f.until(() => f.statusSent().length === 2 && f.paseo.waits === 1);

  const secondCreate = f.statusSent().find(c => c.uuid === statusCardUuid("m2"))!;
  assert.match(JSON.stringify(secondCreate.card), /1 ahead/);
  assert.match(JSON.stringify(secondCreate.card), /"action":"prioritize_job","jobId":"m2"/);
  assert.ok(!JSON.stringify(secondCreate.card).includes("img_"));

  // Gate m2 before its first worker update() so thinking can only come from m1 completion kick.
  const origSnapshot = f.paseo.snapshot.bind(f.paseo);
  const m2SnapGate = Promise.withResolvers<void>();
  t.after(() => m2SnapGate.resolve());
  let m2SnapEntered = false;
  f.paseo.snapshot = async (...args) => {
    m2SnapEntered = true;
    await m2SnapGate.promise;
    return origSnapshot(...args);
  };
  f.paseo.finish = "idle";
  f.clock.advance(2000);
  await f.until(() => f.replySent().length === 1 && m2SnapEntered);
  assert.deepEqual(f.paseo.calls.map(c => c.messageId), ["m1"]);
  await f.until(() => f.lark.patched.some(p => p.messageId === "out_2" && JSON.stringify(p.card).includes(en.cardThinking)));

  m2SnapGate.resolve();
  await f.until(() => f.replySent().length === 2);
  f.clock.advance(2000);
  await f.until(() => f.lark.patched.some(p => p.messageId === "out_2" && JSON.stringify(p.card).includes(en.cardDone)));
});

test("F3-B03 pendingPermissions shows waiting then returns to active phase", async t => {
  const f = await setup(t);
  f.paseo.finish = "timeout";
  f.paseo.responseItems = [];
  await f.emit("m1");
  await f.until(() => f.statusSent().length === 1 && f.paseo.waits === 1);

  const searchSteps = [{ kind: "tool" as const, action: "search" as const, name: "search", target: "q" }];
  f.paseo.pendingPermissions = [{ id: "p1" }];
  f.paseo.append("agent", "m1", { type: "tool_call", callId: "c1", name: "search",
    detail: { type: "search", query: "q" }, error: null, status: "completed" });
  f.clock.advance(2000);
  await f.until(() => f.lark.patched.length === 1);
  assert.deepEqual(f.lark.patched[0].card, renderStatusCard({ kind: "waiting", endedAt: null }, { texts: en, timeZone: tz, spinnerKey: "img_1", jobId: "m1", steps: searchSteps, updatedAt: f.clock.now() }));

  f.paseo.pendingPermissions = [];
  f.clock.advance(4000);
  await f.until(() => f.lark.patched.length === 2);
  assert.deepEqual(f.lark.patched[1].card, renderStatusCard({ kind: "tool", endedAt: null }, { texts: en, timeZone: tz, spinnerKey: "img_1", jobId: "m1", steps: searchSteps, updatedAt: f.clock.now() }));
});

test("F3-B04 three final views: interrupted, archived agent, rejected reply", async t => {
  const f = await setup(t);

  // 1. Interrupted
  f.paseo.finish = "timeout";
  f.paseo.responseItems = [];
  await f.emit("m-stop");
  await f.until(() => f.statusSent().length === 1 && f.paseo.waits === 1);
  await f.paseo.send("agent", "interrupt", "ext");
  f.paseo.finish = "idle";
  f.clock.advance(2000);
  await f.until(() => f.replySent().length === 1);
  f.clock.advance(2000);
  await f.until(() => f.lark.patched.length === 1);
  assert.ok(JSON.stringify(f.lark.patched[0].card).includes(en.cardStopped));

  // 2. Archived
  f.paseo.finish = "timeout";
  await f.emit("m-arch");
  await f.until(() => f.statusSent().length === 2 && f.paseo.waits >= 2);
  f.paseo.archived = true;
  f.paseo.waitErrors.push(Error("gone"));
  f.clock.advance(2000);
  await f.until(() => f.replySent().length === 2);
  f.clock.advance(2000);
  await f.until(() => f.lark.patched.length === 2);
  assert.ok(JSON.stringify(f.lark.patched[1].card).includes(en.cardFailed));

  // 3. Reply rejected
  f.paseo.archived = false;
  f.paseo.responseItems = [{ type: "assistant_message", text: "ok" }];
  f.lark.send = async req => {
    if (req.data.uuid === "m-rej:0") return { body: { code: 99991672 } };
    if (req.data.uuid === statusCardUuid("m-rej")) {
      return { body: { code: 0, data: { message_id: "card_rej" } } };
    }
    return { body: { code: 0, data: { message_id: "x" } } };
  };
  f.paseo.finish = "timeout";
  await f.emit("m-rej");
  await f.until(() => f.statusSent().some(c => c.uuid === statusCardUuid("m-rej")) && f.paseo.waits >= 3);
  f.paseo.finish = "idle";
  f.clock.advance(2000);
  await f.until(() => f.replySent().some(c => c.uuid === "m-rej:0"));
  f.clock.advance(2000);
  await f.until(() => f.lark.patched.some(p => p.messageId === "card_rej"));
  const rejPatch = f.lark.patched.find(p => p.messageId === "card_rej")!;
  assert.ok(JSON.stringify(rejPatch.card).includes(en.cardFailed));
});

test("F3-B05 create failures (rejected, 429, error, hung) do not affect dispatch or reply", async t => {
  t.mock.method(console, "warn", () => {});
  async function runScenario(
    st: TestContext,
    opts: { statusCards: boolean; mode?: "rejected" | "429" | "timeout" | "hung" },
  ) {
    const f = await setup(st, { statusCards: opts.statusCards });
    f.paseo.response = "identical reply";
    f.paseo.finish = "timeout";
    let dispatchAt: string | null = null;
    const origSend = f.paseo.send.bind(f.paseo);
    f.paseo.send = async (...args) => {
      dispatchAt ??= f.clock.now();
      return origSend(...args);
    };

    const hungGate = Promise.withResolvers<void>();
    st.after(() => hungGate.resolve());
    let hungEntered = false;
    let replyAt: string | null = null;
    f.lark.send = async req => {
      if (isStatusUuid(req.data.uuid)) {
        if (opts.mode === "rejected") return { body: { code: 99991672 } };
        if (opts.mode === "429") return { status: 429, headers: { "retry-after": "5" }, body: {} };
        if (opts.mode === "timeout") throw Object.assign(Error("timeout"), { code: "ETIMEDOUT" });
        if (opts.mode === "hung") {
          hungEntered = true;
          await hungGate.promise;
          return { body: { code: 0, data: { message_id: "late_card" } } };
        }
      }
      replyAt = f.clock.now();
      return { body: { code: 0, data: { message_id: "reply_ok" } } };
    };

    await f.emit("m1", "chat", "same input");
    if (opts.mode === "hung") {
      await f.until(() => hungEntered && f.paseo.waits === 1 && f.clock.pending >= 1);
    } else if (opts.statusCards) {
      await f.until(() => f.statusSent().length >= 1 && f.paseo.waits === 1 && f.clock.pending >= 1);
    } else {
      await f.until(() => f.paseo.waits === 1 && f.clock.pending >= 1);
    }

    f.paseo.finish = "idle";
    f.clock.advance(2000);
    await f.until(() => f.replySent().length === 1 && f.runtime.status().pendingJobs === 0);

    const statusReqs = f.lark.requests.filter(
      r => r.method === "POST"
        && (r.path === "/open-apis/im/v1/messages" || r.path === "/open-apis/im/v1/messages/m1/reply")
        && r.data.uuid === statusCardUuid("m1"),
    );
    if (opts.statusCards) {
      assert.ok(statusReqs.length >= 1, `expected status create/reply HTTP hit for ${opts.mode}`);
    } else {
      assert.equal(statusReqs.length, 0);
      assert.equal(f.statusSent().length, 0);
      assert.equal(f.lark.uploaded.length, 0);
    }

    const result = {
      calls: f.paseo.calls,
      waits: f.paseo.waits,
      dispatchAt,
      replyAt,
      replies: f.replySent(),
    };
    if (opts.mode === "hung") {
      hungGate.resolve();
      await tick();
    }
    return result;
  }

  let baseline!: Awaited<ReturnType<typeof runScenario>>;
  await t.test("baseline-no-status-cards", async st => {
    baseline = await runScenario(st, { statusCards: false });
  });
  for (const mode of ["rejected", "429", "timeout", "hung"] as const) {
    await t.test(mode, async st => {
      const actual = await runScenario(st, { statusCards: true, mode });
      assert.deepEqual(actual, baseline);
    });
  }
});

test("F3-B06 unknown create retries same uuid, closes after 3 failures, abandons > 1h", async t => {
  t.mock.method(console, "warn", () => {});
  await t.test("unknown-retries", async st => {
    const f = await setup(st);
    f.paseo.finish = "timeout";
    f.lark.send = req => {
      if (isStatusUuid(req.data.uuid)) throw Object.assign(Error("network"), { code: "ECONNRESET" });
      return { body: { code: 0, data: { message_id: "r" } } };
    };

    await f.emit("m1");
    await f.until(() => f.statusSent().length === 1 && f.clock.pending >= 2);
    await f.untilSaved(jobs => jobs[0]?.card?.attempts === 1);
    f.clock.advance(1000);
    await f.until(() => f.statusSent().length === 2 && f.clock.pending >= 2);
    await f.untilSaved(jobs => jobs[0]?.card?.attempts === 2);
    f.clock.advance(3000);
    await f.until(() => f.statusSent().length === 3);
    await f.untilSaved(jobs => jobs[0]?.card?.closed === true);
    assert.deepEqual(f.statusSent().map(c => c.uuid), Array(3).fill(statusCardUuid("m1")));

    f.clock.advance(60_000);
    await tick();
    assert.equal(f.statusSent().length, 3);
  });

  await t.test("over-one-hour-abandons", async st => {
    const fOld = await setup(st, { deferStart: true });
    const oldCreated = new Date(Date.parse(fOld.clock.now()) - 3_600_001).toISOString();
    const store = new StateStore({ root: fOld.root });
    await store.load();
    await store.update(d => {
      d.jobs.push({
        id: "old-1", chatId: "chat", agentId: "agent", text: "hi",
        createdAt: oldCreated, dispatch: "sending", after: { epoch: "e", seq: 0 }, reply: null, card: null,
      });
    });
    await store.close();
    fOld.paseo.finish = "timeout";
    await fOld.runtime.start();
    await fOld.until(() => fOld.paseo.waits >= 1 && fOld.clock.pending >= 1);
    await fOld.untilSaved(jobs => jobs[0]?.card?.closed === true);
    assert.equal(fOld.statusSent().length, 0);
  });

  await t.test("ages-past-one-hour-while-upload-held", async st => {
    const f = await setup(st, { deferStart: true });
    const oldCreated = new Date(Date.parse(f.clock.now()) - 3_599_999).toISOString();
    const store = new StateStore({ root: f.root });
    await store.load();
    await store.update(d => {
      d.jobs.push({
        id: "old-edge", chatId: "chat", agentId: "agent", text: "hi",
        createdAt: oldCreated, dispatch: "sent", after: { epoch: "e", seq: 0 }, reply: null, card: null,
      });
    });
    await store.close();

    const uploadGate = Promise.withResolvers<void>();
    st.after(() => uploadGate.resolve());
    let uploadEntered = false;
    f.lark.upload = async () => {
      uploadEntered = true;
      await uploadGate.promise;
      return { body: { code: 0, data: { image_key: "img_1" } } };
    };
    f.paseo.finish = "timeout";

    await f.runtime.start();
    await f.until(() => uploadEntered);
    f.clock.advance(2);
    uploadGate.resolve();
    await f.untilSaved(jobs => jobs[0]?.card?.closed === true);

    assert.equal(f.statusSent().length, 0);
    assert.equal((await f.saved()).jobs[0].card?.messageId, null);
  });
});

test("F3-B07 active patch cools down 60s after 3 failures; final patch closes after 3 failures", async t => {
  resetPanelFallbackForTest();
  t.after(() => resetPanelFallbackForTest());
  t.mock.method(console, "warn", () => {});
  const f = await setup(t);
  f.paseo.finish = "timeout";
  f.paseo.responseItems = [];
  // 1st rejected patch carries collapsible_panel and immediately falls back without panel,
  // then 3 plain-patch failures enter the 60s cooldown before succeeding on the next retry.
  let patchFailsLeft = 4;
  f.lark.patch = () => {
    if (patchFailsLeft-- > 0) return { body: { code: 42 } };
    return { body: { code: 0 } };
  };

  await f.emit("m1");
  await f.until(() => f.statusSent().length === 1 && f.paseo.waits === 1);
  f.paseo.append("agent", "m1", { type: "tool_call", callId: "c1", name: "s",
    detail: { type: "search", query: "q" }, error: null, status: "completed" });

  // 2s card gap -> panel patch rejected + immediate plain fallback fails (attempt 1) -> +1s attempt 2 fails -> +3s attempt 3 fails -> 60s cooldown.
  f.clock.advance(2000);
  await f.until(() => f.lark.patched.length === 2);
  assert.ok(JSON.stringify(f.lark.patched[0].card).includes("collapsible_panel"));
  assert.ok(!JSON.stringify(f.lark.patched[1].card).includes("collapsible_panel"));
  f.clock.advance(1000);
  await f.until(() => f.lark.patched.length === 3);
  f.clock.advance(3000);
  await f.until(() => f.lark.patched.length === 4);

  f.clock.advance(59_999);
  await tick();
  assert.equal(f.lark.patched.length, 4);
  f.clock.advance(1);
  await f.until(() => f.lark.patched.length === 5);

  // Now fail 3 final patches -> closed and no 4th attempt.
  patchFailsLeft = 10;
  f.paseo.append("agent", "m1", { type: "assistant_message", text: "done" });
  f.paseo.finish = "idle";
  f.clock.advance(5000);
  await f.until(() => f.replySent().length === 1);
  f.clock.advance(2000);
  await f.until(() => f.lark.patched.length === 6);
  f.clock.advance(1000);
  await f.until(() => f.lark.patched.length === 7);
  f.clock.advance(3000);
  await f.until(() => f.lark.patched.length === 8);
  await f.untilSaved(jobs => jobs[0]?.card?.closed === true);
  f.clock.advance(120_000);
  await tick();
  assert.equal(f.lark.patched.length, 8);
});

test("F3-B08 plugin-wide rate limit max 5 Feishu calls in any 1000ms window across upload, patch, create", async t => {
  async function runMixedWindow(st: TestContext, slowWrite: boolean) {
    const bindings: [string, string][] = Array.from({ length: 10 }, (_, i) => [`chat-${i}`, `agent-${i}`]);
    const f = await setup(st, { bindings, deferStart: true });
    const start = Date.parse(f.clock.now());
    const now = f.clock.now();
    const store = new StateStore({ root: f.root });
    await store.load();
    await store.update(d => {
      for (let i = 0; i < 10; i++) {
        d.jobs.push({
          id: `job-${i}`,
          chatId: `chat-${i}`,
          agentId: `agent-${i}`,
          text: `msg-${i}`,
          createdAt: now,
          dispatch: "sending",
          after: { epoch: "e", seq: 0 },
          reply: null,
          card: i < 5
            ? { messageId: `mid-${i}`, shown: { kind: "queued", endedAt: null }, attempts: 0, nextAt: now, closed: false }
            : null,
        });
      }
    });
    await store.close();

    const delayed = new Set<string>();
    const origRename = fs.rename.bind(fs);
    const renameMock = slowWrite
      ? st.mock.method(fs, "rename", async (src: string, dst: string) => {
          if (dst === join(f.root, "state.json")) {
            const draft = JSON.parse(await readFile(src, "utf8")) as { jobs: Job[] };
            for (const id of ["job-3", "job-8"]) {
              const card = draft.jobs.find(j => j.id === id)?.card;
              if (!delayed.has(id) && card?.messageId !== null && card?.shown?.kind === "thinking") {
                delayed.add(id);
                await delay(350);
              }
            }
          }
          return origRename(src, dst);
        })
      : undefined;
    if (renameMock) {
      syncBuiltinESMExports();
      st.after(() => {
        renameMock.mock.restore();
        syncBuiltinESMExports();
      });
    }

    try {
      f.paseo.finish = "timeout";
      f.paseo.responseItems = [];
      const calls: { t: number; kind: "upload" | "patch" | "create" }[] = [];
      f.lark.upload = () => {
        calls.push({ t: Date.parse(f.clock.now()) - start, kind: "upload" });
        return { body: { code: 0, data: { image_key: "img_shared" } } };
      };
      f.lark.patch = () => {
        calls.push({ t: Date.parse(f.clock.now()) - start, kind: "patch" });
        return { body: { code: 0 } };
      };
      f.lark.send = req => {
        if (isStatusUuid(req.data.uuid)) calls.push({ t: Date.parse(f.clock.now()) - start, kind: "create" });
        return { body: { code: 0, data: { message_id: "m_" + calls.length } } };
      };

      await f.runtime.start();
      // Window 0 (t=0): wait until 5th queued task stops in waitForSlot (rate timer at start+1000).
      await f.until(() => f.clock.hasTimerAt(start + 1000) && f.paseo.waits === 10);
      const at0 = calls.length;

      f.clock.advance(999);
      await tick();
      assert.equal(f.clock.hasTimerAt(start + 1000), true);
      const at999 = calls.length;

      // Window 1 (t=1001): advance by 2ms so rate-limiter schedules uniquely at start+2001 (distinct from workers at +2000).
      f.clock.advance(2);
      await f.until(() => f.clock.hasTimerAt(start + 2001) || calls.length >= 11);
      const at1001 = calls.length;

      let at2000 = calls.length;
      if (f.clock.hasTimerAt(start + 2001)) {
        f.clock.advance(999);
        await tick();
        assert.equal(f.clock.hasTimerAt(start + 2001), true);
        at2000 = calls.length;

        f.clock.advance(1);
        await f.until(() => calls.length >= 11);
      }
      await f.untilSaved(jobs => jobs.every(j => j.card?.messageId !== null));

      assert.equal(calls.filter(c => c.kind === "upload").length, 1);
      assert.equal(calls.filter(c => c.kind === "patch").length, 5);
      assert.equal(calls.filter(c => c.kind === "create").length, 5);
      assert.deepEqual([at0, at999, at1001, at2000, calls.length], [5, 5, 10, 10, 11]);
      for (const c of calls) {
        const inWindow = calls.filter(x => x.t >= c.t && x.t < c.t + 1000);
        assert.ok(inWindow.length <= 5, `More than 5 calls in [${c.t}, ${c.t + 1000}): ${inWindow.length}`);
      }
      if (slowWrite) assert.deepEqual([...delayed].sort(), ["job-3", "job-8"]);
    } finally {
      if (renameMock) {
        renameMock.mock.restore();
        syncBuiltinESMExports();
      }
    }
  }

  await t.test("normal-writes", st => runMixedWindow(st, false));
  await t.test("slow-card-writes", st => runMixedWindow(st, true));
});

// Rule ruling: minimum 2000ms applies between successful calls for the same card;
// non-rate failures back off from 1000ms (covered by F3-B06/B07) and rate limits wait >= 5000ms.
test("F3-B09 minimum 2000ms gap between successful calls for the same card", async t => {
  const f = await setup(t);
  f.paseo.finish = "timeout";
  f.paseo.responseItems = [{ type: "tool_call", callId: "c1", name: "s",
    detail: { type: "search", query: "q" }, error: null, status: "completed" }];
  const cardCallTimes: number[] = [];
  f.lark.send = req => {
    if (isStatusUuid(req.data.uuid)) cardCallTimes.push(Date.parse(f.clock.now()));
    return { body: { code: 0, data: { message_id: "c_gap" } } };
  };
  f.lark.patch = () => {
    cardCallTimes.push(Date.parse(f.clock.now()));
    return { body: { code: 0 } };
  };

  await f.emit("m1");
  await f.until(() => f.statusSent().length === 1 && f.paseo.waits === 1);
  f.clock.advance(1999);
  await tick();
  assert.equal(f.lark.patched.length, 0);

  // At t=2000, both the 1st patch (tool) fires AND worker sees idle -> sends reply -> next view becomes done.
  f.paseo.append("agent", "m1", { type: "assistant_message", text: "done" });
  f.paseo.finish = "idle";
  f.clock.advance(1);
  await f.until(() => f.lark.patched.length === 1 && f.replySent().length === 1);

  f.clock.advance(1999);
  await tick();
  assert.equal(f.lark.patched.length, 1);
  f.clock.advance(1);
  await f.until(() => f.lark.patched.length === 2);

  assert.equal(cardCallTimes.length, 3);
  for (let i = 1; i < cardCallTimes.length; i++) {
    assert.ok(cardCallTimes[i] - cardCallTimes[i - 1] >= 2000);
  }
});

test("F3-B10 image upload webp fallback to gif, 1h cooldown, no final badge upload, concurrency, multipart bytes", async t => {
  t.mock.method(console, "warn", () => {});

  await t.test("webp-to-gif-and-no-final-badge-upload", async st => {
    const f = await setup(st);
    f.paseo.finish = "timeout";
    f.lark.uploadResults.push({ body: { code: 230001 } }, { body: { code: 0, data: { image_key: "img_gif" } } });
    await f.emit("m1");
    await f.until(() => f.statusSent().length === 1);

    assert.equal(f.lark.uploaded.length, 2);
    assert.equal(f.lark.uploaded[0].imageType, "message");
    assert.deepEqual(f.lark.uploaded[0].bytes, new Uint8Array(Buffer.from(statusAssets.spinnerWebp.base64, "base64")));
    assert.equal(f.lark.uploaded[1].imageType, "message");
    assert.deepEqual(f.lark.uploaded[1].bytes, new Uint8Array(Buffer.from(statusAssets.spinnerGif.base64, "base64")));
    assert.deepEqual(f.statusSent()[0].card, renderStatusCard({ kind: "thinking", endedAt: null }, { texts: en, timeZone: tz, spinnerKey: "img_gif", jobId: "m1", updatedAt: f.clock.now() }));

    // P022 返工 1：终态改用飞书标准图标，不再上传终态徽章图片；转圈图已缓存，不重复上传。
    f.paseo.finish = "idle";
    f.clock.advance(2000);
    await f.until(() => f.lark.patched.length === 1);
    assert.equal(f.lark.uploaded.length, 2);
    assert.ok(!JSON.stringify(f.lark.patched[0].card).includes("img_"));
    assert.ok(JSON.stringify(f.lark.patched[0].card).includes("\"token\":\"succeed_filled\""));

    f.paseo.finish = "timeout";
    await f.emit("m2");
    await f.until(() => f.statusSent().length === 2);
    f.paseo.finish = "idle";
    f.clock.advance(2000);
    await f.until(() => f.lark.patched.length === 2);
    assert.equal(f.lark.uploaded.length, 2);
    const badgeBytes = [statusAssets.badgeDone, statusAssets.badgeStopped, statusAssets.badgeError]
      .map(asset => Buffer.from(asset.base64, "base64").toString("base64"));
    assert.ok(f.lark.uploaded.every(row => !badgeBytes.includes(Buffer.from(row.bytes).toString("base64"))));
  });

  await t.test("spinner-both-fail-1h-cooldown-and-concurrent-dedupe", async st => {
    const f2 = await setup(st, { bindings: [["c1", "a1"], ["c2", "a2"], ["c3", "a3"]] });
    f2.paseo.finish = "timeout";
    f2.lark.uploadResults.push({ body: { code: 1 } }, { body: { code: 1 } });
    await f2.emit("m-a1", "c1");
    await f2.until(() => f2.statusSent().length === 1);
    assert.equal(f2.lark.uploaded.length, 2);
    assert.ok(!JSON.stringify(f2.statusSent()[0].card).includes("img_"));

    f2.clock.advance(1_800_000);
    await f2.emit("m-a2", "c2");
    await f2.until(() => f2.statusSent().length === 2);
    assert.equal(f2.lark.uploaded.length, 2);

    f2.clock.advance(1_800_000);
    f2.lark.uploadResults.push({ body: { code: 0, data: { image_key: "img_webp_recovered" } } });
    await f2.emit("m-a3", "c3");
    await f2.until(() => f2.statusSent().length === 3);
    assert.equal(f2.lark.uploaded.length, 3);
    assert.ok(JSON.stringify(f2.statusSent()[2].card).includes("img_webp_recovered"));

    let uploadCalls = 0;
    const gate = Promise.withResolvers<string | null>();
    const images = createStatusImages({
      upload: () => { uploadCalls++; return gate.promise; },
      now: () => 0,
      isActive: () => true,
    });
    const p1 = images.spinner();
    const p2 = images.spinner();
    gate.resolve("img_once");
    assert.deepEqual(await Promise.all([p1, p2]), ["img_once", "img_once"]);
    assert.equal(uploadCalls, 1);
  });
});

test("F3-B11 restart recovery: in-flight card, unconfirmed newStatusCard, and legacy sent job", async t => {
  const f = await setup(t, { deferStart: true });
  const now = f.clock.now();
  const t1 = new Date(Date.parse(now) + 1).toISOString();
  const store = new StateStore({ root: f.root });
  await store.load();
  await store.update(d => {
    d.jobs.push(
      {
        id: "j-inflight", chatId: "chat", agentId: "agent", text: "1", createdAt: now,
        dispatch: "sent", after: { epoch: "e", seq: 0 }, reply: null,
        card: { messageId: "mid_keep", shown: { kind: "thinking", endedAt: null }, attempts: 0, nextAt: now, closed: false },
      },
      {
        id: "j-unconfirmed", chatId: "chat", agentId: "agent", text: "2", createdAt: t1,
        dispatch: "sent", after: { epoch: "e", seq: 0 }, reply: null,
        card: { messageId: null, shown: null, attempts: 0, nextAt: now, closed: false },
      },
      {
        id: "j-legacy", chatId: "chat", agentId: "agent", text: "3", createdAt: now,
        dispatch: "sent", after: { epoch: "e", seq: 0 },
        reply: { text: "old reply", state: "sent", attempts: 0, cardsSent: 1, nextAt: now, code: null, messageId: "old_r", outcome: "reply" },
        card: null,
      },
    );
  });
  await store.close();

  f.paseo.append("agent", "j-inflight", { type: "user_message", messageId: "j-inflight", text: "1" });
  f.paseo.append("agent", "j-inflight", { type: "assistant_message", text: "done 1" });
  f.paseo.append("agent", "j-unconfirmed", { type: "user_message", messageId: "j-unconfirmed", text: "2" });
  f.paseo.append("agent", "j-unconfirmed", { type: "assistant_message", text: "done 2" });
  f.paseo.finish = "timeout";

  await f.runtime.start();
  await f.until(() =>
    f.paseo.waits >= 1 &&
    f.statusSent().some(c => c.uuid === statusCardUuid("j-unconfirmed")) &&
    f.lark.patched.some(p => p.messageId === "mid_keep") &&
    f.clock.pending >= 1,
  );
  await f.untilSaved(jobs =>
    jobs.find(j => j.id === "j-legacy")?.card?.closed === true &&
    jobs.find(j => j.id === "j-unconfirmed")?.card?.messageId !== null,
  );
  const outId = (await f.saved()).jobs.find(j => j.id === "j-unconfirmed")!.card!.messageId!;
  const doneFor = (mid: string) =>
    f.lark.patched.some(p => p.messageId === mid && JSON.stringify(p.card).includes(en.cardDone));

  f.paseo.finish = "idle";
  f.clock.advance(2000);
  await f.until(() => f.replySent().length === 2 && f.runtime.status().pendingJobs === 0);
  for (let step = 0; step < 3 && !(doneFor("mid_keep") && doneFor(outId)); step++) {
    await f.until(() => (doneFor("mid_keep") && doneFor(outId)) || f.clock.pending >= 1);
    if (!(doneFor("mid_keep") && doneFor(outId))) f.clock.advance(2000);
  }
  await f.until(() => doneFor("mid_keep") && doneFor(outId));
  await f.untilSaved(jobs => jobs.every(j => j.card?.closed === true));

  const finalJobs = (await f.saved()).jobs;
  assert.equal(finalJobs.find(j => j.id === "j-inflight")!.card!.messageId, "mid_keep");
  assert.ok(f.statusSent().every(c => c.uuid !== statusCardUuid("j-inflight") && c.uuid !== statusCardUuid("j-legacy")));
  assert.equal(f.statusSent().filter(c => c.uuid === statusCardUuid("j-unconfirmed")).length, 1);
  assert.equal(finalJobs.find(j => j.id === "j-legacy")!.card!.messageId, null);
  assert.equal(finalJobs.find(j => j.id === "j-legacy")!.card!.closed, true);
});

test("F3-B12 reply finished before card creation abandons without sending status card", async t => {
  const f = await setup(t);
  const uploadGate = Promise.withResolvers<void>();
  f.lark.upload = async () => {
    await uploadGate.promise;
    return { body: { code: 0, data: { image_key: "img_1" } } };
  };
  f.paseo.response = "fast answer";

  await f.emit("m-fast");
  await f.until(() => f.replySent().length === 1 && f.runtime.status().pendingJobs === 0);
  uploadGate.resolve();
  await f.untilSaved(jobs => jobs[0]?.card?.closed === true);

  assert.equal(f.statusSent().length, 0);
  assert.equal(f.replySent().length, 1);
});

test("F3-B13 stop while create hung finishes under 1800ms, drains pending lane timers, fences late result", async t => {
  t.mock.method(console, "warn", () => {});
  const f = await setup(t, { bindings: [["c1", "a1"], ["c2", "a2"]], deferStart: true });
  const now = f.clock.now();
  const store = new StateStore({ root: f.root });
  await store.load();
  await store.update(d => {
    d.jobs.push(
      {
        id: "j-wait",
        chatId: "c1",
        agentId: "a1",
        text: "done",
        createdAt: now,
        dispatch: "sent",
        after: { epoch: "e", seq: 0 },
        reply: { text: "ok", state: "sent", attempts: 0, cardsSent: 1, nextAt: now, code: null, messageId: "r1", outcome: "reply" },
        card: {
          messageId: "existing",
          shown: { kind: "thinking", endedAt: null },
          attempts: 0,
          nextAt: new Date(Date.parse(now) + 2000).toISOString(),
          closed: false,
        },
      },
      {
        id: "j-hang",
        chatId: "c2",
        agentId: "a2",
        text: "hang",
        createdAt: now,
        dispatch: "sending",
        after: { epoch: "e", seq: 0 },
        reply: null,
        card: null,
      },
    );
  });
  await store.close();

  const workerGate = Promise.withResolvers<void>();
  f.paseo.sendGate = workerGate.promise;
  const sendGate = Promise.withResolvers<void>();
  t.after(() => {
    workerGate.resolve();
    sendGate.resolve();
  });
  let entered = false;
  f.lark.send = async req => {
    if (isStatusUuid(req.data.uuid)) {
      entered = true;
      await sendGate.promise;
      return { body: { code: 0, data: { message_id: "late_card" } } };
    }
    return { body: { code: 0, data: { message_id: "reply_ok" } } };
  };

  await f.runtime.start();
  await f.until(() => entered && f.clock.pending === 1);
  assert.equal(f.clock.pending, 1);

  const beforeStop = performance.now();
  await f.runtime.stop();
  assert.ok(performance.now() - beforeStop < 1800);
  assert.equal(f.clock.pending, 0);

  workerGate.resolve();
  sendGate.resolve();
  await tick();
  assert.equal(f.clock.pending, 0);
  const savedAfter = await f.saved();
  assert.equal(savedAfter.jobs.find(j => j.id === "j-hang")?.card?.messageId ?? null, null);
});

test("F3-B14 status lane writes only job.card while worker writes job.reply", async t => {
  await t.test("lane-completes-after-worker-writes-reply", async st => {
    const f = await setup(st);
    f.paseo.finish = "timeout";
    f.paseo.response = "worker reply text";
    const createGate = Promise.withResolvers<void>();
    st.after(() => createGate.resolve());
    let createEntered = false;

    f.lark.send = async req => {
      if (isStatusUuid(req.data.uuid)) {
        createEntered = true;
        await createGate.promise;
        return { body: { code: 0, data: { message_id: "card_concurrent" } } };
      }
      return { body: { code: 0, data: { message_id: "reply_concurrent" } } };
    };

    await f.emit("m1");
    await f.until(() => createEntered && f.paseo.waits === 1);
    f.paseo.finish = "idle";
    f.clock.advance(2000);
    await f.until(() => f.replySent().length === 1 && f.runtime.status().pendingJobs === 0);

    // Worker has already written reply; now lane finishes create and writes only card.
    createGate.resolve();
    await f.until(() => f.clock.pending >= 1);
    await f.untilSaved(jobs => jobs[0]?.card?.messageId === "card_concurrent");
    f.clock.advance(2000);
    await f.until(() => f.lark.patched.length === 1);
    await f.untilSaved(jobs => jobs[0]?.card?.closed === true);

    const job = (await f.saved()).jobs[0];
    assert.equal(job.card!.messageId, "card_concurrent");
    assert.equal(job.reply!.state, "sent");
    assert.equal(job.reply!.text, "worker reply text");
  });

  await t.test("worker-completes-after-lane-writes-card", async st => {
    const f = await setup(st);
    f.paseo.response = "worker reply text 2";
    const replyGate = Promise.withResolvers<void>();
    st.after(() => replyGate.resolve());
    let replyEntered = false;

    f.lark.send = async req => {
      if (isStatusUuid(req.data.uuid)) {
        return { body: { code: 0, data: { message_id: "card_2" } } };
      }
      replyEntered = true;
      await replyGate.promise;
      return { body: { code: 0, data: { message_id: "reply_2" } } };
    };

    await f.emit("m2");
    await f.until(() => replyEntered && f.statusSent().length === 1 && f.clock.pending >= 1);
    await f.untilSaved(jobs => jobs[0]?.card?.messageId === "card_2");

    // Lane wrote card while worker was mid-send; now worker writes reply without clobbering card.
    replyGate.resolve();
    await f.until(() => f.runtime.status().pendingJobs === 0);
    f.clock.advance(2000);
    await f.until(() => f.lark.patched.length === 1);
    await f.untilSaved(jobs => jobs[0]?.card?.closed === true);

    const job = (await f.saved()).jobs[0];
    assert.equal(job.card!.messageId, "card_2");
    assert.equal(job.reply!.state, "sent");
    assert.equal(job.reply!.text, "worker reply text 2");
  });
});

test("F3-B15 status card create and patch bodies never contain user or reply text", async t => {
  const f = await setup(t);
  const userSecret = "SENTINEL_USER_SECRET_XYZ";
  const replySecret = "SENTINEL_REPLY_SECRET_ABC";
  f.paseo.finish = "timeout";
  f.paseo.responseItems = [];

  await f.emit("m-sec", "chat", userSecret);
  await f.until(() => f.statusSent().length === 1 && f.paseo.waits === 1);
  f.paseo.append("agent", "m-sec", { type: "tool_call", callId: "c1", name: "s",
    detail: { type: "search", query: "q" }, error: null, status: "completed" });
  f.clock.advance(2000);
  await f.until(() => f.lark.patched.length === 1);

  f.paseo.append("agent", "m-sec", { type: "assistant_message", text: replySecret });
  f.paseo.finish = "idle";
  f.clock.advance(4000);
  await f.until(() => f.replySent().length === 1);
  f.clock.advance(2000);
  await f.until(() => f.lark.patched.length === 2);

  for (const card of [...f.statusSent().map(s => s.card), ...f.lark.patched.map(p => p.card)]) {
    const json = JSON.stringify(card);
    assert.ok(!json.includes(userSecret));
    assert.ok(!json.includes(replySecret));
  }
});

test("F3-B16 switching locale to zh-CN uses Chinese on the next patch", async t => {
  const f = await setup(t, { locale: "en" });
  f.paseo.finish = "timeout";
  f.paseo.responseItems = [];
  await f.emit("m-lang");
  await f.until(() => f.statusSent().length === 1 && f.paseo.waits === 1);
  assert.ok(JSON.stringify(f.statusSent()[0].card).includes(en.cardThinking));

  f.settings.change({ status: "ready", revision: "2", values: { locale: "zh-CN" } });
  f.paseo.append("agent", "m-lang", { type: "tool_call", callId: "c1", name: "s",
    detail: { type: "search", query: "q" }, error: null, status: "completed" });
  f.clock.advance(2000);
  await f.until(() => f.lark.patched.length === 1);
  const patchedText = JSON.stringify(f.lark.patched[0].card);
  assert.ok(patchedText.includes(zhCN.cardWorking));
  assert.ok(patchedText.includes(zhCN.cardTool));
});

test("F3-B17 diagnostic throttling 5 minutes per operation without card content", async t => {
  await t.test("rejected-5min-throttle", async st => {
    const warn = st.mock.method(console, "warn", () => {});
    const f = await setup(st, { bindings: [["chat", "agent"], ["timing-chat", "timing-agent"]] });
    f.paseo.finish = "timeout";
    // Keep the host submission in flight while exercising only the card lane.
    const send = Promise.withResolvers<void>();
    f.paseo.sendGate = send.promise;
    st.after(() => send.resolve());
    f.lark.send = req => {
      if (isStatusUuid(req.data.uuid)) return { body: { code: 42 } };
      return { body: { code: 0, data: { message_id: "r" } } };
    };

    const statusReplyReqs = () => f.lark.requests.filter(
      r => r.method === "POST" && /^\/open-apis\/im\/v1\/messages\/[^/]+\/reply$/.test(r.path) && isStatusUuid(r.data.uuid),
    );
    const statusCreateReqs = () => f.lark.requests.filter(
      r => r.method === "POST" && r.path === "/open-apis/im/v1/messages" && isStatusUuid(r.data.uuid),
    );
    for (let i = 0; i < 5; i++) {
      await f.emit(`m-${i}`, "chat", `BODY_SHOULD_NOT_LEAK_${i}`);
    }
    await f.until(() => statusCreateReqs().length === 4 && statusReplyReqs().length === 4 && f.clock.pending > 0);
    f.clock.advance(1000);
    await f.until(() => statusCreateReqs().length === 9 && statusReplyReqs().length === 5);
    f.clock.advance(1000);
    await f.until(() => statusCreateReqs().length === 10 && statusReplyReqs().length === 5);
    f.clock.advance(2000);
    await f.until(() => statusCreateReqs().length === 14 && statusReplyReqs().length === 5);
    f.clock.advance(1000);
    await f.until(() => statusCreateReqs().length === 15 && statusReplyReqs().length === 5);
    await f.untilSaved(jobs => jobs.every(j => j.card?.closed === true));

    const createCalls = () => warn.mock.calls.filter(c => c.arguments[2]?.operation === "statusCard.create");
    assert.equal(createCalls().length, 1);
    assert.deepEqual(createCalls()[0].arguments, ["[feishu-bots]", "FEISHU_REJECTED", { operation: "statusCard.create" }]);

    // Diagnostic was logged at t=0; now at t=5000 advance 294_999ms to t=299_999 (< 5 min).
    f.clock.advance(294_999);
    await f.emit("m-early", "timing-chat");
    await f.until(() => f.statusSent().some(c => c.uuid === statusCardUuid("m-early")));
    assert.equal(createCalls().length, 1);

    f.clock.advance(1);
    await f.emit("m-after5m", "timing-chat");
    await f.until(() => f.statusSent().some(c => c.uuid === statusCardUuid("m-after5m")));
    assert.equal(createCalls().length, 2);

    const unexpectedWarns = warn.mock.calls.filter(
      c => c.arguments[2]?.operation !== "statusCard.create" && c.arguments[2]?.operation !== "reply.threadFallback",
    );
    assert.equal(unexpectedWarns.length, 0);
    for (const call of warn.mock.calls) {
      assert.deepEqual(Object.keys(call.arguments[2]), ["operation"]);
      assert.ok(!JSON.stringify(call.arguments).includes("BODY_SHOULD_NOT_LEAK"));
    }
  });

  await t.test("http-429-single-diagnostic-no-sdk-leak", async st => {
    const warn = st.mock.method(console, "warn", () => {});
    const f = await setup(st);
    f.paseo.finish = "timeout";
    f.lark.send = req => {
      if (isStatusUuid(req.data.uuid)) return { status: 429, headers: { "retry-after": "5" }, body: {} };
      return { body: { code: 0, data: { message_id: "r" } } };
    };

    await f.emit("limit");
    const start = Date.parse(f.clock.now());
    for (let n = 1; n <= 5; n++) {
      const next = new Date(start + n * 5000).toISOString();
      await f.until(() => f.statusSent().length === n && f.clock.pending >= 1);
      await f.untilSaved(jobs => jobs[0]?.card?.nextAt === next);
      if (n < 5) f.clock.advance(5000);
    }

    assert.deepEqual(
      warn.mock.calls.map(c => c.arguments),
      [["[feishu-bots]", "FEISHU_RATE_LIMIT", { operation: "statusCard.create" }]],
    );
  });

  await t.test("upload-and-patch-http-errors-no-sdk-leak", async st => {
    const warn = st.mock.method(console, "warn", () => {});
    const f = await setup(st);
    f.paseo.finish = "timeout";
    f.lark.uploadResults.push(
      { status: 500, body: { msg: "webp 500" } },
      { status: 500, body: { msg: "gif 500" } },
    );
    f.lark.patchResults.push({ status: 500, body: { msg: "patch 500" } });

    await f.emit("m1");
    await f.until(() => f.statusSent().length === 1 && f.paseo.waits === 1);
    f.paseo.finish = "idle";
    f.clock.advance(2000);
    await f.until(() => f.lark.patched.length === 1);

    assert.deepEqual(
      warn.mock.calls.map(c => c.arguments),
      [
        ["[feishu-bots]", "FEISHU_UNAVAILABLE", { operation: "statusCard.image" }],
        ["[feishu-bots]", "FEISHU_UNAVAILABLE", { operation: "statusCard.patch" }],
      ],
    );
  });
});

test("F3-B18 no yield between final recheck and channel call", async t => {
  function directStore(jobs: Job[]) {
    const state: PluginState = { version: 1, pairings: [], bindings: [], seen: [], jobs };
    return {
      get: () => structuredClone(state),
      update: async (fn: (draft: PluginState) => void | Promise<void>) => {
        await fn(state);
        return structuredClone(state);
      },
    } as unknown as StateStore;
  }

  await t.test("stop-queued-during-final-recheck", async st => {
    for (const kind of ["create", "patch"] as const) {
      await st.test(kind, async () => {
        const clock = new FakeClock();
        const row = createJob({ messageId: kind, chatId: kind, text: "x" }, kind, clock.now());
        row.card = {
          messageId: kind === "patch" ? "existing" : null,
          shown: kind === "patch" ? { kind: "queued", endedAt: null } : null,
          attempts: 0,
          nextAt: clock.now(),
          closed: false,
        };
        const store = directStore([row]);
        const events: string[] = [];
        const stopStarted = Promise.withResolvers<void>();
        let observations = 0;
        const lane = createStatusLane({
          store,
          clock,
          texts: () => en,
          isActive: () => true,
          progressOf: () => {
            if (++observations === 2) {
              queueMicrotask(() => {
                events.push("stop");
                stopStarted.resolve(lane.stop());
              });
            }
            return null;
          },
          channel: {
            uploadImage: async () => "img",
            patchCard: async () => {
              events.push("patch");
              return { kind: "sent", messageId: "existing" };
            },
            sendCard: async () => {
              events.push("create");
              return { kind: "sent", messageId: "new" };
            },
          },
        });
        lane.kick(row.id);
        clock.advance(0);
        await stopStarted.promise;
        assert.ok(!events.includes(kind) || events.indexOf(kind) < events.indexOf("stop"));
      });
    }
  });

  await t.test("reply-persisted-during-final-recheck", async () => {
    const clock = new FakeClock();
    const row = createJob({ messageId: "terminal-race", chatId: "terminal-race", text: "x" }, "terminal-race", clock.now());
    row.dispatch = "sent";
    row.after = { epoch: "e", seq: 0 };
    row.card = { messageId: null, shown: null, attempts: 0, nextAt: clock.now(), closed: false };
    const store = directStore([row]);
    let observations = 0;
    const events: string[] = [];
    const lane = createStatusLane({
      store,
      clock,
      texts: () => en,
      isActive: () => true,
      progressOf: () => {
        if (++observations === 2) {
          queueMicrotask(() => {
            void store.update(d => {
              d.jobs[0].reply = {
                text: "done", state: "sent", attempts: 0, cardsSent: 1, nextAt: clock.now(),
                code: null, messageId: "rp", outcome: "reply",
              };
              events.push("reply-persisted");
            });
            lane.kick(row.id);
          });
        }
        return null;
      },
      channel: {
        uploadImage: async () => "img",
        patchCard: async () => ({ kind: "sent", messageId: "new" }),
        sendCard: async () => {
          events.push("create");
          return { kind: "sent", messageId: "new" };
        },
      },
    });
    try {
      lane.kick(row.id);
      const end = performance.now() + 3000;
      while (
        !(events.includes("reply-persisted") && (store.get().jobs[0].card?.closed || events.includes("create"))) &&
        performance.now() < end
      ) {
        clock.advance(0);
        await tick();
      }
      assert.ok(events.includes("reply-persisted"));
      assert.ok(!events.includes("create") || events.indexOf("create") < events.indexOf("reply-persisted"));
    } finally {
      await lane.stop();
    }
  });
});
