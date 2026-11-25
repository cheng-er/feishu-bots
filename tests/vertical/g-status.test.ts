import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { createRuntime } from "../../server/runtime.ts";
import { FeishuChannel } from "../../server/channel/feishu/feishu-channel.ts";
import { writeAppSecret } from "../../server/store/secret-store.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { FakeLark, wireEvent } from "../fakes/fake-lark.ts";
import type { PluginState } from "../../shared/state.ts";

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

async function fixture(t: TestContext, options: { initial?: (draft: PluginState) => void } = {}) {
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
  const runtime = createRuntime({
    home, root, clock, timeZone: "UTC",
    monotonic: () => monotonic,
    connect: async () => paseo,
    channel: cred => new FeishuChannel(cred, lark.deps),
  });
  t.after(async () => { await runtime.stop(); await rm(home, { recursive: true, force: true }); });
  await runtime.start();
  async function until(condition: () => boolean, label = "condition") {
    const end = performance.now() + 3000;
    while (!condition() && performance.now() < end) { clock.advance(0); await tick(); }
    assert.ok(condition(), label + " did not become true");
  }
  const summaries = () => lark.sent.filter(item => item.uuid.startsWith("status:"));
  const replies = () => lark.sent.filter(item =>
    !item.uuid.startsWith("st:") && !item.uuid.startsWith("fs-") && !item.uuid.startsWith("status:") &&
    !item.uuid.startsWith("notice:"));
  const summaryTexts = () => summaries().map(item =>
    (item.card as { body: { elements: { content: string }[] } }).body.elements[0].content);
  async function settle() { await tick(); await tick(); await tick(); }
  return {
    clock, lark, paseo, store, file, runtime, until, settle,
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
  assert.equal(f.lark.sent.filter(item => item.uuid.startsWith("status:")).length, 1);
  assert.equal(warn.mock.calls[0].arguments[1], "FEISHU_REJECTED");
  await f.emit(event("n15", "@_bot hello"));
  await f.until(() => f.replies().length === 1, "reply after failure");
  await f.done();
});
