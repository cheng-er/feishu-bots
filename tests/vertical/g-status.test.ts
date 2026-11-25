import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { createRuntime } from "../../server/runtime.ts";
import { FeishuChannel, type FeishuDeps } from "../../server/channel/feishu/feishu-channel.ts";
import { logDiagnostic } from "../../server/diag/log.ts";
import { writeAppSecret } from "../../server/store/secret-store.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { FakeLark, wireEvent } from "../fakes/fake-lark.ts";
import type { PluginState } from "../../shared/state.ts";

type MessageSend = { chatId: string; msgType: string; uuid: string; content: string; text: string };
type SendOptions = { failStatus?: boolean; sdkLogOnDefault?: boolean };

// Wraps the shared fake channel so a plain text message can be observed without
// changing tests/fakes. Interactive traffic still goes through FakeLark.
function captureDeps(base: FeishuDeps, lark: FakeLark, sent: MessageSend[], options: SendOptions = {}): FeishuDeps {
  const wrap = (client: any, purpose?: string): any => ({
    ...client,
    im: {
      ...client.im,
      v1: {
        ...client.im.v1,
        message: {
          ...client.im.v1.message,
          create: async ({ params, data }: any) => {
            const uuid = typeof data?.uuid === "string" ? data.uuid : "";
            const isStatus = uuid.startsWith("status:");
            if (isStatus) {
              const msgType = String(data.msg_type);
              let text = "";
              try {
                const body = JSON.parse(String(data.content));
                text = msgType === "text" ? String(body.text ?? "") :
                  String(body?.body?.elements?.[0]?.content ?? "");
              } catch {
                text = "";
              }
              sent.push({ chatId: String(data.receive_id), msgType, uuid, content: String(data.content), text });
            }
            if (options.failStatus && isStatus) {
              // Mirrors createFeishuDeps: the default SDK client reports errors, the silent one does not.
              if (options.sdkLogOnDefault && purpose === undefined) logDiagnostic("FEISHU_UNAVAILABLE");
              return { code: 500, msg: "rejected" };
            }
            if (data?.msg_type === "text") {
              const custom = lark.onSend
                ? await lark.onSend({ chatId: String(data.receive_id), card: { content: data.content }, uuid })
                : undefined;
              return custom !== undefined ? custom : { code: 0, data: { message_id: `text-${sent.length}` } };
            }
            return client.im.v1.message.create({ params, data });
          },
        },
      },
    },
  });
  const deps: FeishuDeps = {
    ...base,
    createClient: (cred, signal, purpose) => wrap(base.createClient(cred, signal, purpose), purpose),
  };
  if (base.createStatusClient) {
    deps.createStatusClient = (cred, signal) => wrap(base.createStatusClient!(cred, signal), "statusCard");
  }
  return deps;
}


function event(id: string, text: string, owner = "owner", chat = "chat") {
  return wireEvent({
    sender: { sender_id: { open_id: owner }, sender_type: "user" },
    message: {
      message_id: id, chat_id: chat, chat_type: "group", message_type: "text",
      create_time: "1700000000000", content: JSON.stringify({ text }),
      mentions: [{ key: "@_bot", id: { open_id: "bot" }, mentioned_type: "bot" }],
    },
  });
}

function statusEvent(id: string, text = "@_bot 状态", owner = "owner", chat = "chat") {
  return event(id, text, owner, chat);
}

async function fixture(t: TestContext, options: {
  initial?: (draft: PluginState) => void;
  sending?: SendOptions;
} = {}) {
  const home = await mkdtemp(join(tmpdir(), "feishu-g7-"));
  const root = join(home, "plugin-data", "feishu-bots");
  const store = new StateStore({ root });
  const clock = new FakeClock();
  const lark = new FakeLark();
  const paseo = new FakePaseo(clock);
  await store.load();
  await store.update(draft => {
    draft.bindings.push({ chatId: "chat", agentId: "agent", ownerOpenId: "owner", boundAt: clock.now() });
    draft.bindings.push({ chatId: "other", agentId: "agent-b", ownerOpenId: "owner", boundAt: clock.now() });
    options.initial?.(draft);
  });
  await writeAppSecret(root, { appId: "cli_0000000000000002", appSecret: "example" });
  const file = join(root, "state.json");
  let monotonic = 0;
  const sent: MessageSend[] = [];
  const deps = captureDeps(lark.deps, lark, sent, options.sending ?? {});
  function spawn() {
    return createRuntime({
      home, root, clock, timeZone: "UTC",
      monotonic: () => monotonic,
      feishu: deps,
      connect: async () => paseo,
      channel: cred => new FeishuChannel(cred, deps),
    });
  }
  const runtime = spawn();
  t.after(async () => { await runtime.stop(); await rm(home, { recursive: true, force: true }); });
  await runtime.start();
  async function until(condition: () => boolean, label = "condition") {
    const end = performance.now() + 3000;
    while (!condition() && performance.now() < end) { clock.advance(0); await tick(); }
    assert.ok(condition(), label + " did not become true");
  }
  const summaries = () => sent;
  const replies = () => lark.sent.filter(item =>
    !item.uuid.startsWith("st:") && !item.uuid.startsWith("fs-") && !item.uuid.startsWith("status:") &&
    !item.uuid.startsWith("notice:"));
  const summaryTexts = () => sent.map(item => item.text);
  async function settle() { await tick(); await tick(); await tick(); }
  return {
    clock, lark, paseo, store, file, root, runtime, until, settle, sent, spawn,
    summaries, summaryTexts, replies,
    setMonotonic(value: number) { monotonic = value; },
    async emit(raw = event("in", "@_bot hello")) { assert.deepEqual(await lark.emit(raw), { acked: true }); },
    async done() { await until(() => runtime.status().pendingJobs === 0, "pending jobs"); },
    async saved() { return JSON.parse(await readFile(file, "utf8")); },
  };
}

test("G7-S01 an owner's 状态 gets one local summary and the agent gets nothing", async t => {
  const f = await fixture(t);
  await f.emit(statusEvent("st1"));
  await f.until(() => f.summaries().length === 1, "summary");
  const lines = f.summaryTexts()[0].split("\n");
  assert.equal(lines[0], "Group status");
  assert.equal(lines.length, 8);
  for (const [index, label] of ["Connection: ", "Current turn: ", "Pending approvals: ", "Queued for Feishu: ",
    "Waiting for agent: ", "Last confirmed reply: ", "Sampled at: "].entries()) {
    assert.ok(lines[index + 1].startsWith(label), lines[index + 1]);
  }
  assert.equal(f.paseo.calls.length, 0);
  assert.equal(f.paseo.received.size, 0);
  assert.equal((await f.saved()).jobs.length, 0);
});

test("G7-S02 a padded case-insensitive Status behaves like S01", async t => {
  const f = await fixture(t);
  await f.emit(statusEvent("st2", "@_bot  Status  "));
  await f.until(() => f.summaries().length === 1, "summary");
  const lines = f.summaryTexts()[0].split("\n");
  assert.equal(lines[0], "Group status");
  assert.equal(lines.length, 8);
  assert.equal(f.paseo.calls.length, 0);
});

test("G7-S03 查状态 and 状态 一下 stay ordinary messages", async t => {
  const f = await fixture(t);
  await f.emit(event("n1", "@_bot 查状态"));
  await f.emit(event("n2", "@_bot 状态 一下"));
  await f.until(() => f.replies().length === 2, "two replies");
  assert.equal(f.summaries().length, 0);
  assert.equal(f.paseo.calls.length, 2);
  assert.ok(f.paseo.calls[0].text.includes("查状态"));
  assert.ok(f.paseo.calls[1].text.includes("状态 一下"));
});

test("G7-S04 a non-owner's 状态 in a bound group gets no summary", async t => {
  const f = await fixture(t);
  await f.emit(statusEvent("st4", "@_bot 状态", "someone-else"));
  await f.settle();
  assert.equal(f.summaries().length, 0);
  assert.equal(f.paseo.calls.length, 0);
  assert.ok((await f.saved()).seen.includes("st4"));
});

test("G7-S05 状态 in an unbound group gets no summary", async t => {
  const f = await fixture(t);
  await f.emit(statusEvent("st5", "@_bot 状态", "owner", "elsewhere"));
  await f.settle();
  assert.equal(f.summaries().length, 0);
  assert.equal(f.paseo.calls.length, 0);
});

test("G7-S06 two 状态 inside ten seconds answer once, the tenth second answers again", async t => {
  const f = await fixture(t);
  f.setMonotonic(1000);
  await f.emit(statusEvent("st6a"));
  await f.until(() => f.summaries().length === 1, "first summary");
  f.setMonotonic(1000 + 9999);
  await f.emit(statusEvent("st6b"));
  await f.settle();
  assert.equal(f.summaries().length, 1);
  assert.equal(f.paseo.calls.length, 0);
  f.setMonotonic(1000 + 10000);
  await f.emit(statusEvent("st6c"));
  await f.until(() => f.summaries().length === 2, "second summary");
  assert.equal(f.paseo.calls.length, 0);
});

test("G7-S07 replaying the same message ID answers once", async t => {
  const f = await fixture(t);
  const raw = statusEvent("st7");
  f.setMonotonic(0);
  await f.emit(raw);
  await f.until(() => f.summaries().length === 1, "summary");
  f.setMonotonic(20_000);
  await f.emit(raw);
  await f.settle();
  assert.equal(f.summaries().length, 1);
  assert.equal(f.paseo.calls.length, 0);
});

test("G7-S08 a disconnected host answers from local state without refreshing", async t => {
  const f = await fixture(t, {
    initial: draft => {
      draft.approvals.push({
        id: "ap1", jobId: "j1", chatId: "chat", agentId: "agent", requestId: "r1", kind: "tool",
        title: "Approve", body: "Body", choices: [], nonce: "0".repeat(32), state: "open", chosen: null,
        note: null, messageId: null, attempts: 0, nextAt: "2026-01-01T00:00:00.000Z",
        createdAt: "2026-01-01T00:00:00.000Z",
      });
    },
  });
  f.paseo.online = false;
  const snapshot = t.mock.method(f.paseo, "snapshot");
  await f.emit(statusEvent("st8"));
  await f.until(() => f.summaries().length === 1, "summary");
  assert.equal(snapshot.mock.callCount(), 0);
  const text = f.summaryTexts()[0];
  assert.match(text, /^Connection: Disconnected$/m);
  assert.match(text, /^Current turn: Unknown$/m);
  assert.match(text, /^Pending approvals: 1$/m);
  assert.match(text, /^Queued for Feishu: 0$/m);
  assert.match(text, /^Waiting for agent: 0$/m);
  assert.match(text, /^Last confirmed reply: None$/m);
});

test("G7-S09 a refresh over two seconds does not hold the summary", async t => {
  const f = await fixture(t);
  t.mock.method(f.paseo, "snapshot", () => new Promise(resolve => {
    f.clock.setTimeout(() => resolve({ busy: true }), 3000);
  }));
  await f.emit(statusEvent("st9"));
  f.clock.advance(1999);
  await tick();
  assert.equal(f.summaries().length, 0);
  f.clock.advance(1);
  await f.until(() => f.summaries().length === 1, "summary");
  assert.match(f.summaryTexts()[0], /^Current turn: Unknown$/m);
  f.clock.advance(1000);
  await tick();
  assert.equal(f.summaries().length, 1);
});

test("G7-S13 two bound groups each answer within ten seconds", async t => {
  const f = await fixture(t);
  f.setMonotonic(0);
  await f.emit(statusEvent("st13a", "@_bot 状态", "owner", "chat"));
  await f.until(() => f.summaries().length === 1, "first group");
  f.setMonotonic(1000);
  await f.emit(statusEvent("st13b", "@_bot 状态", "owner", "other"));
  await f.until(() => f.summaries().length === 2, "second group");
  assert.deepEqual(f.summaries().map(item => item.chatId), ["chat", "other"]);
  f.setMonotonic(1500);
  await f.emit(statusEvent("st13c", "@_bot 状态", "owner", "chat"));
  await f.settle();
  assert.equal(f.summaries().length, 2);
});

test("G7-S14 ordinary messages and their inbox cards work around a summary", async t => {
  const f = await fixture(t);
  await f.emit(event("n1", "@_bot hello"));
  await f.until(() => f.replies().length === 1, "first reply");
  await f.until(() => f.lark.sent.some(item => item.uuid === "st:n1"), "first inbox card");
  await f.emit(statusEvent("st14"));
  await f.until(() => f.summaries().length === 1, "summary");
  await f.emit(event("n2", "@_bot again"));
  await f.until(() => f.replies().length === 2, "second reply");
  await f.until(() => f.lark.sent.some(item => item.uuid === "st:n2"), "second inbox card");
  assert.equal(f.summaries().length, 1);
  assert.equal(f.paseo.calls.length, 2);
});

test("G7-S15 a rejected summary is logged once and later messages still work", async t => {
  const f = await fixture(t);
  f.lark.onSend = item => item.uuid.startsWith("status:") ? { code: 500 } : undefined;
  const warn = t.mock.method(console, "warn", () => {});
  await f.emit(statusEvent("st15"));
  await f.until(() => warn.mock.callCount() > 0, "diagnostic");
  await f.settle();
  assert.equal(f.sent.length, 1);
  assert.equal(warn.mock.calls[0].arguments[1], "FEISHU_REJECTED");
  await f.emit(event("n15", "@_bot hello"));
  await f.until(() => f.replies().length === 1, "reply after failure");
  await f.done();
});

test("G7-R01 the summary leaves as a plain text message", async t => {
  const f = await fixture(t);
  await f.emit(statusEvent("r01"));
  await f.until(() => f.sent.length === 1, "summary");
  const message = f.sent[0];
  assert.equal(message.msgType, "text");
  assert.equal(message.chatId, "chat");
  assert.equal(message.uuid, "status:r01:0");
  assert.deepEqual(JSON.parse(message.content), { text: message.text });
  assert.equal(message.text.split("\n").length, 8);
});

test("G7-R02 a summary started before an app switch is dropped", async t => {
  const f = await fixture(t);
  const gate = Promise.withResolvers<void>();
  let calls = 0;
  t.mock.method(f.paseo, "snapshot", () => {
    calls += 1;
    return calls === 1 ? gate.promise.then(() => ({ busy: false })) : Promise.resolve({ busy: false });
  });
  const warn = t.mock.method(console, "warn", () => {});
  await f.emit(statusEvent("r02"));
  await f.until(() => calls === 1, "refresh");
  await f.runtime.credentials.save({ appId: "cli_0000000000000003", appSecret: "example" });
  await f.until(() => f.runtime.status().state === "running", "app restart");
  gate.resolve();
  await f.settle();
  assert.equal(f.sent.length, 0);
  assert.ok(warn.mock.calls.some(call => call.arguments[1] === "G_NOT_AUTHORIZED"));
});

test("G7-R02b a new status after an app switch is denied until the group is rebound", async t => {
  const f = await fixture(t);
  f.clock.advance(1000);
  await f.runtime.credentials.save({ appId: "cli_0000000000000003", appSecret: "example" });
  await f.until(() => f.runtime.status().state === "running", "app restart");
  const warn = t.mock.method(console, "warn", () => {});
  f.setMonotonic(1000);
  await f.emit(statusEvent("r02b"));
  await f.settle();
  assert.equal(f.sent.length, 0);
  assert.ok(warn.mock.calls.some(call => call.arguments[1] === "G_NOT_AUTHORIZED"));

  await f.runtime.stop();
  await f.runtime.start();
  await f.until(() => f.runtime.status().state === "running", "second start");
  f.setMonotonic(30_000);
  await f.emit(statusEvent("r02b-restart"));
  await f.settle();
  assert.equal(f.sent.length, 0);

  f.clock.advance(1000);
  const { pairCode } = await f.runtime.pairing.create("agent");
  await f.emit(event("rebind-r02b", pairCode));
  f.setMonotonic(60_000);
  await f.emit(statusEvent("r02b-rebound"));
  await f.until(() => f.sent.length === 1, "summary after rebind");
});

test("G7-R02c (Q05) a denied status spends neither the rate window nor a refresh", async t => {
  const f = await fixture(t);
  f.clock.advance(1000);
  await f.runtime.credentials.save({ appId: "cli_0000000000000003", appSecret: "example" });
  await f.until(() => f.runtime.status().state === "running", "app restart");
  const snapshot = t.mock.method(f.paseo, "snapshot");
  f.setMonotonic(1000);
  await f.emit(statusEvent("q05-old"));
  await f.settle();
  assert.equal(f.sent.length, 0);
  assert.equal(snapshot.mock.callCount(), 0);
  f.clock.advance(1000);
  const { pairCode } = await f.runtime.pairing.create("agent");
  await f.emit(event("q05-rebind", pairCode));
  f.setMonotonic(2000);
  await f.emit(statusEvent("q05-new"));
  await f.until(() => f.sent.length === 1, "summary after rebind within the window");
});

test("G7-R02d (Q01) an offline app change revokes the persisted anchor", async t => {
  const f = await fixture(t);
  await f.emit(statusEvent("q01-first"));
  await f.until(() => f.sent.length === 1, "initial summary");
  await f.runtime.stop();
  await writeAppSecret(f.root, { appId: "cli_0000000000000003", appSecret: "example" });
  await f.runtime.start();
  await f.until(() => f.runtime.status().state === "running", "restart");
  f.setMonotonic(20_000);
  await f.emit(statusEvent("q01-second"));
  await f.settle();
  assert.equal(f.sent.length, 1);
});

test("G7-R02e (Q02) a persisted clear flag revokes after a fresh runtime saves", async t => {
  const f = await fixture(t);
  await f.emit(statusEvent("q02-first"));
  await f.until(() => f.sent.length === 1, "initial summary");
  await f.runtime.credentials.clear();
  await f.runtime.stop();
  const next = f.spawn();
  t.after(() => next.stop());
  await next.credentials.save({ appId: "cli_0000000000000002", appSecret: "example" });
  await f.until(() => next.status().state === "running", "saved runtime");
  f.setMonotonic(20_000);
  await f.emit(statusEvent("q02-second"));
  await f.settle();
  assert.equal(f.sent.length, 1);
});

test("G7-R03 a summary for a removed binding is dropped", async t => {
  const f = await fixture(t);
  const gate = Promise.withResolvers<void>();
  let calls = 0;
  t.mock.method(f.paseo, "snapshot", () => {
    calls += 1;
    return calls === 1 ? gate.promise.then(() => ({ busy: false })) : Promise.resolve({ busy: false });
  });
  const warn = t.mock.method(console, "warn", () => {});
  await f.emit(statusEvent("r03"));
  await f.until(() => calls === 1, "refresh");
  assert.deepEqual(await f.runtime.pairing.remove("chat"), { removed: true });
  gate.resolve();
  await f.settle();
  assert.equal(f.sent.length, 0);
  assert.ok(warn.mock.calls.some(call => call.arguments[1] === "G_NOT_AUTHORIZED"));
});

test("G7-R03b a summary for a rebound group with a new boundAt is dropped", async t => {
  const f = await fixture(t);
  const gate = Promise.withResolvers<void>();
  let calls = 0;
  t.mock.method(f.paseo, "snapshot", () => {
    calls += 1;
    return calls === 1 ? gate.promise.then(() => ({ busy: false })) : Promise.resolve({ busy: false });
  });
  const warn = t.mock.method(console, "warn", () => {});
  await f.emit(statusEvent("r03b"));
  await f.until(() => calls === 1, "refresh");
  f.clock.advance(1000);
  const { pairCode } = await f.runtime.pairing.create("agent");
  await f.emit(event("rebind", pairCode));
  const rebound = (await f.saved()).bindings.find((row: { chatId: string }) => row.chatId === "chat");
  assert.equal(rebound.ownerOpenId, "owner");
  assert.equal(rebound.agentId, "agent");
  assert.notEqual(rebound.boundAt, "2026-01-01T00:00:00.000Z");
  gate.resolve();
  await f.settle();
  assert.equal(f.sent.length, 0);
  assert.ok(warn.mock.calls.some(call => call.arguments[1] === "G_NOT_AUTHORIZED"));
});

test("G7-R04 a summary from a stopped session is dropped after restart", async t => {
  const f = await fixture(t);
  const gate = Promise.withResolvers<void>();
  let calls = 0;
  t.mock.method(f.paseo, "snapshot", () => {
    calls += 1;
    return calls === 1 ? gate.promise.then(() => ({ busy: false })) : Promise.resolve({ busy: false });
  });
  const warn = t.mock.method(console, "warn", () => {});
  await f.emit(statusEvent("r04"));
  await f.until(() => calls === 1, "refresh");
  await f.runtime.stop();
  await f.runtime.start();
  assert.equal(f.runtime.status().state, "running");
  gate.resolve();
  await f.settle();
  assert.equal(f.sent.length, 0);
  assert.ok(warn.mock.calls.some(call => call.arguments[1] === "G_NOT_AUTHORIZED"));
});

test("G7-R05 the answered message ID survives the seen ring and a restart", async t => {
  const f = await fixture(t);
  const raw = statusEvent("r05");
  f.setMonotonic(0);
  await f.emit(raw);
  await f.until(() => f.sent.length === 1, "summary");
  await f.runtime.stop();
  const saved = JSON.parse(await readFile(f.file, "utf8"));
  saved.seen = Array.from({ length: 1000 }, (_, index) => "filler-" + index);
  await writeFile(f.file, JSON.stringify(saved));
  await f.runtime.start();
  f.setMonotonic(20_000);
  await f.emit(raw);
  await f.settle();
  assert.equal(f.sent.length, 1);
  assert.ok((await f.saved()).seen.includes("r05"), "the replay is still remembered by the ordinary ring");
});

test("G7-R08 one failed summary logs exactly one diagnostic", async t => {
  const f = await fixture(t, { sending: { failStatus: true, sdkLogOnDefault: true } });
  const warn = t.mock.method(console, "warn", () => {});
  await f.emit(statusEvent("r08"));
  await f.until(() => f.sent.length === 1, "attempt");
  await f.settle();
  assert.equal(warn.mock.callCount(), 1);
  assert.equal(warn.mock.calls[0].arguments[1], "FEISHU_REJECTED");
});

test("G7-T01 a clear survives interruption after saving new credentials for the same App", async t => {
  const f = await fixture(t);
  const appId = "cli_0000000000000002";
  const before = await f.saved();
  assert.equal(before.groupStatusAppAnchor, appId);
  await f.runtime.credentials.clear();
  await f.runtime.start();
  assert.equal(f.runtime.status().state, "not_configured");

  const load = StateStore.prototype.load;
  let attempts = 0;
  const hook = t.mock.method(StateStore.prototype, "load", function (this: StateStore) {
    if (++attempts === 2) return Promise.reject(new Error("injected startup interruption"));
    return load.call(this);
  });
  await f.runtime.credentials.save({ appId, appSecret: "fixture-new" });
  await f.until(() => f.runtime.status().state === "error", "startup interrupted after save");
  assert.equal(attempts, 2);
  assert.equal((await f.runtime.credentials.get()).appId, appId);
  assert.deepEqual((await f.saved()).bindings, before.bindings, "revocation has not reached state.json");
  hook.mock.restore();
  await f.runtime.dispose();

  const next = f.spawn();
  t.after(() => next.stop());
  await next.start();
  assert.equal(next.status().state, "running");
  const snapshot = t.mock.method(f.paseo, "snapshot");
  await f.emit(statusEvent("t01-after-interruption"));
  await f.settle();
  assert.equal(f.sent.length, 0);
  assert.equal(snapshot.mock.callCount(), 0);
});

test("G7-T02 the first binding persists its App before any status query", async t => {
  const f = await fixture(t, { initial: draft => { draft.bindings = []; } });
  assert.equal((await f.saved()).groupStatusAppAnchor, undefined);
  const { pairCode } = await f.runtime.pairing.create("agent");
  await f.emit(event("t02-first-binding", pairCode));
  const first = await f.saved();
  assert.equal(first.bindings[0].ownerOpenId, "owner");

  await f.runtime.stop();
  await writeAppSecret(f.root, { appId: "cli_0000000000000003", appSecret: "fixture-b" });
  const next = f.spawn();
  t.after(() => next.stop());
  await next.start();
  assert.equal(next.status().state, "running");
  await f.emit(statusEvent("t02-offline-app-change"));
  await f.settle();
  assert.equal(f.sent.length, 0);
  assert.equal(first.groupStatusAppAnchor, "cli_0000000000000002");
  assert.equal(first.bindings[0].groupStatusAuthorization.appId, first.groupStatusAppAnchor);
});

test("G7 a first binding from automatic group creation persists its status authorization", async t => {
  const appId = "cli_0000000000000002";
  const openId = "ou_fixture";
  const f = await fixture(t, { initial: draft => {
    draft.bindings = [];
    draft.f6AppId = appId;
    draft.verifiedFeishuIdentity = { appId, openId, verifiedAt: "2026-01-01T00:00:00.000Z" };
  } });
  f.lark.memberResults.push({ code: 0, data: { items: [{ member_id: openId }], has_more: false } });
  await f.runtime.f6.create({ agentId: "agent", previousOperationId: null }, f.paseo.api as
    Parameters<typeof f.runtime.f6.create>[1], new AbortController().signal);
  await f.until(() => f.runtime.status().bindings === 1, "F6 binding committed");
  const saved = await f.saved();
  assert.equal(saved.groupStatusAppAnchor, appId);
  assert.deepEqual(saved.bindings[0].groupStatusAuthorization, { appId, generation: 1 });
  await f.emit(statusEvent("f6-first-query", undefined, openId, saved.bindings[0].chatId));
  await f.until(() => f.sent.length === 1, "summary for the created group");
});

test("G7-T03 a same-millisecond re-pair after an App switch authorizes the new binding", async t => {
  const f = await fixture(t);
  const initial = (await f.saved()).bindings[0];
  await f.runtime.credentials.save({ appId: "cli_0000000000000003", appSecret: "fixture-b" });
  await f.runtime.start();
  await f.emit(statusEvent("t03-old-binding"));
  await f.settle();
  assert.equal(f.sent.length, 0);

  const { pairCode } = await f.runtime.pairing.create("agent");
  await f.emit(event("t03-same-ms-rebind", pairCode));
  const saved = await f.saved();
  const rebound = saved.bindings.find((row: PluginState["bindings"][number]) => row.chatId === "chat");
  assert.equal(saved.pairings.length, 0);
  assert.equal(rebound.boundAt, initial.boundAt);
  await f.emit(statusEvent("t03-new-binding"));
  await f.settle();
  assert.equal(f.sent.length, 1);
  assert.ok(rebound.groupStatusAuthorization.generation > initial.groupStatusAuthorization.generation);
});

test("G7-T04 migration preserves revocation recorded by the legacy App floor", async t => {
  const f = await fixture(t, { initial: draft => {
    draft.bindings[0].boundAt = "2025-12-31T22:00:00.000Z";
    draft.groupStatusApp = { appId: "cli_0000000000000002", since: "2025-12-31T23:00:00.000Z" };
  } });
  await f.emit(statusEvent("t04-legacy-revocation"));
  await f.settle();
  assert.equal(f.sent.length, 0);
  await f.emit(statusEvent("t04-legacy-authorized", undefined, "owner", "other"));
  await f.until(() => f.sent.length === 1, "binding newer than legacy floor");
});

test("G7-T05 a same-millisecond re-pair invalidates an in-flight query for the old binding", async t => {
  const f = await fixture(t);
  const original = (await f.saved()).bindings[0];
  const { pairCode } = await f.runtime.pairing.create("agent");
  const refresh = Promise.withResolvers<{ archived: boolean; busy: boolean }>();
  const snapshot = t.mock.method(f.paseo, "snapshot", () => refresh.promise);
  await f.emit(statusEvent("t05-old-in-flight-query"));
  await f.until(() => snapshot.mock.callCount() === 1, "refresh entered");
  assert.deepEqual(await f.runtime.pairing.remove("chat"), { removed: true });
  await f.emit(event("t05-same-ms-rebind", pairCode));
  const saved = await f.saved();
  const rebound = saved.bindings.find((row: PluginState["bindings"][number]) => row.chatId === "chat");
  assert.equal(saved.pairings.length, 0);
  assert.equal(rebound.boundAt, original.boundAt);

  refresh.resolve({ archived: false, busy: false });
  await f.settle();
  assert.equal(f.sent.length, 0);
  assert.ok(rebound.groupStatusAuthorization.generation > original.groupStatusAuthorization.generation);
  f.setMonotonic(10_000);
  await f.emit(statusEvent("t05-new-query"));
  await f.until(() => f.sent.length === 1, "summary for the new authorization");
});
