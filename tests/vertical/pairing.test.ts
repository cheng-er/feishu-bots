import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import crypto from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { createRuntime } from "../../server/runtime.ts";
import { registerPairing } from "../../server/rpc/register.ts";
import { FeishuChannel } from "../../server/channel/feishu/feishu-channel.ts";
import { writeAppSecret } from "../../server/store/secret-store.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { PluginStateSchema } from "../../shared/state.ts";
import { en } from "../../shared/i18n/en.ts";
import { renderReply } from "../../server/core/index.ts";
import { decorateReplyCards } from "../../server/core/render.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLark, wireEvent, wireMembership } from "../fakes/fake-lark.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";

const added = "im.chat.member.bot.added_v1", deleted = "im.chat.member.bot.deleted_v1";
async function fixture(t: TestContext, options: { secret?: boolean; full?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), "feishu-pair-"));
  const clock = new FakeClock(), lark = new FakeLark(), paseo = new FakePaseo(clock);
  if (options.secret !== false) await writeAppSecret(root, { appId: "cli_0000000000000001", appSecret: "example" });
  if (options.full) {
    const store = new StateStore({ root });
    await store.load();
    await store.update(draft => {
      draft.bindings = Array.from({ length: 500 }, (_, i) => ({
        chatId: "chat-" + i, agentId: "agent-" + i, boundAt: clock.now(), ownerOpenId: "owner",
      }));
    });
    await store.close();
  }
  const runtime = createRuntime({ home: root, root, clock, connect: async () => paseo,
    channel: cred => new FeishuChannel(cred, lark.deps) });
  const handlers = new Map<string, Function>();
  const unregister = registerPairing({ handle(contract, callback) {
    handlers.set(contract.name, async input =>
      contract.output.parse(await callback(contract.input.parse(input), {})));
  } }, runtime.pairing);
  t.after(async () => {
    unregister();
    await runtime.stop();
    assert.equal(clock.pending, 0);
    await rm(root, { recursive: true, force: true });
  });
  await runtime.start();
  const rpc = (name: string, input = {}) => handlers.get(name)!(input);
  async function create(agentId = "agent"): Promise<string> {
    const result = await rpc("pairing.create", { agentId });
    assert.equal(result.ok, true);
    return result.pairCode;
  }
  let seq = 0;
  async function message(text: string, options: { chat?: string; owner?: string; mention?: boolean;
    type?: string; p2p?: boolean; id?: string } = {}) {
    const { chat = "A", owner = "owner", mention = false, type = "user", p2p = false } = options;
    const id = options.id ?? "m" + ++seq;
    await lark.invoke(wireEvent({ sender: { sender_id: { open_id: owner }, sender_type: type },
      message: { message_id: id, chat_id: chat, chat_type: p2p ? "p2p" : "group", message_type: "text",
        create_time: String(Date.parse(clock.now())), content: JSON.stringify({ text: (mention ? "@_bot " : "") + text }),
        mentions: mention ? [{ key: "@_bot", id: { open_id: "bot" }, mentioned_type: "bot" }] : [] } }));
    return id;
  }
  async function until(condition: () => boolean) {
    const end = performance.now() + 3000;
    while (!condition() && performance.now() < end) { clock.advance(0); await tick(); }
    assert.ok(condition(), "condition timed out");
  }
  // tone 有值时是提示卡：一段 markdown，前面一个表示语气的标准图标。
  const ICONS = { ok: ["succeed_filled", "green"], info: ["info_filled", "blue"], warn: ["warning_filled", "orange"] } as const;
  function card(index: number, chatId: string, text: string, uuid: string, tone?: keyof typeof ICONS) {
    const nonStatus = lark.sent.filter(c => !c.uuid.startsWith("st:") && !c.uuid.startsWith("fs-"));
    const expected = tone ? { schema: "2.0", config: { update_multi: true }, body: { elements: [
      { tag: "markdown", content: text, icon: { tag: "standard_icon", token: ICONS[tone][0], color: ICONS[tone][1] } }] } }
      : decorateReplyCards(renderReply(text))[0];
    assert.deepEqual(nonStatus[index], { chatId, uuid, card: expected });
  }
  const file = join(root, "state.json");
  return { runtime, clock, paseo, lark, rpc, create, message, card, until, file,
    sentReplies: () => lark.sent.filter(c => !c.uuid.startsWith("st:") && !c.uuid.startsWith("fs-")),
    list: () => rpc("bindings.list"), done: () => until(() => runtime.status().pendingJobs === 0),
    saved: async () => PluginStateSchema.parse(JSON.parse(await readFile(file, "utf8"))) };
}

test("F1-V1-R0-R1-R4-R5-owner-pairs-then-talks", async t => {
  const f = await fixture(t);
  const code = await f.create();
  await Promise.all([1, 2].map(() => f.message(code, { mention: true, id: "pair" })));
  const list = await f.list();
  assert.deepEqual(list.bindings, [{ chatId: "A", ownerOpenId: "owner", boundAt: f.clock.now(), agentId: "agent", chatName: null }]);
  assert.deepEqual(list.pairings, []);
  assert.deepEqual((await f.saved()).jobs, []);
  f.card(0, "A", en.pairSuccess, "notice:pair:0", "ok");
  await f.message("hello", { id: "text" }); await f.done();
  assert.deepEqual(f.paseo.calls, [{ id: "agent", text: en.inbound + "\nhello", messageId: "text", activeTurnBehavior: "steer" }]);
  f.card(1, "A", "reply", "text:0");
  assert.equal(f.sentReplies().length, 2);
});

test("F1-V2-R1-fullwidth-lowercase-spaces", async t => {
  const f = await fixture(t);
  const full = [...(await f.create()).toLowerCase()].map(c => String.fromCharCode(c.charCodeAt(0) + 0xfee0)).join(" ");
  await f.message(full);
  assert.equal((await f.list()).bindings.length, 1);
});

test("F1-V3-R1-move-preserves-inflight-destination", async t => {
  const f = await fixture(t);
  await f.message(await f.create());
  f.paseo.finish = "timeout";
  await f.message("before", { id: "before" });
  await f.until(() => f.paseo.waits === 1 && f.clock.pending > 0);
  await f.message(await f.create(), { chat: "B", id: "move" });
  assert.deepEqual((await f.list()).bindings.map(b => b.chatId), ["B"]);
  f.card(1, "B", en.pairSuccess, "notice:move:0", "ok");
  f.card(2, "A", en.pairMoved, "notice:move:moved:0", "info");
  await f.message("after");
  f.paseo.finish = "idle"; f.clock.advance(2000); await f.done();
  f.card(3, "A", "reply", "before:0");
  assert.deepEqual(f.paseo.calls.map(c => c.messageId), ["before"]);
});

test("F1-V4-R1-change-owner", async t => {
  const f = await fixture(t);
  await f.message(await f.create());
  await f.message(await f.create(), { owner: "new" });
  assert.deepEqual((await f.list()).bindings.map(b => b.ownerOpenId), ["new"]);
  await f.message("old owner"); await f.message("new owner", { owner: "new", id: "new" }); await f.done();
  assert.deepEqual(f.paseo.calls.map(c => c.messageId), ["new"]);
});

test("F1-V5-R1-occupied-chat-keeps-code", async t => {
  const f = await fixture(t);
  await f.message(await f.create());
  const other = await f.create("other");
  await f.message(other, { id: "taken" }); f.card(1, "A", en.chatTaken, "notice:taken:0", "warn");
  await f.message(other, { chat: "B" });
  assert.deepEqual((await f.list()).bindings.map(b => [b.chatId, b.agentId]), [["A","agent"], ["B","other"]]);
});

test("F1-V6-R1-expiry-inclusive", async t => {
  const f = await fixture(t);
  const code = await f.create();
  f.clock.advance(Date.parse((await f.list()).pairings[0].expiresAt) - Date.parse(f.clock.now()));
  await f.message(code, { mention: true, id: "expired" });
  f.card(0, "A", en.pairInvalid, "notice:expired:0", "warn");
  assert.deepEqual((await f.list()).bindings, []);
});

test("F1-V7-R1-lock-and-silent-failures", async t => {
  const f = await fixture(t);
  for (let i = 0; i < 5; i++) {
    const id = await f.message("ABCD2345", { mention: true });
    f.card(i, "A", i === 4 ? en.pairLocked : en.pairInvalid, "notice:" + id + ":0", "warn");
  }
  f.clock.advance(1);
  const code = await f.create();
  await f.message(code, { mention: true });
  assert.equal(f.lark.sent.length, 5); assert.deepEqual((await f.list()).bindings, []);
  f.clock.advance(599999);
  await f.message(code); assert.equal((await f.list()).bindings.length, 1);
  await f.message("ABCD2345", { chat: "B" });
  await f.message("ABCD2345", { owner: "stranger", mention: true });
  assert.equal(f.lark.sent.length, 6);
  assert.deepEqual((await f.saved()).pairLocks.map(l => [l.chatId, l.failures.length]), [["B",1], ["A",1]]);
});

test("F1-V8-R1-owner-code-shaped-text-dispatches", async t => {
  const f = await fixture(t);
  await f.message(await f.create()); await f.message("ABCD2345"); await f.done();
  assert.equal(f.paseo.calls[0].text, en.inbound + "\nABCD2345");
  assert.deepEqual((await f.saved()).pairLocks, []);
});

test("F1-V9-R1-app-cannot-consume-code", async t => {
  const f = await fixture(t);
  await f.message(await f.create(), { type: "app", mention: true });
  const list = await f.list();
  assert.deepEqual(list.bindings, []); assert.equal(list.pairings.length, 1); assert.deepEqual(f.lark.sent, []);
});

test("F1-V10-R2a-group-and-p2p-hints", async t => {
  const f = await fixture(t);
  await f.message("hello"); assert.equal(f.lark.sent.length, 0);
  await f.message("hello", { mention: true, id: "hint" });
  f.card(0, "A", en.unboundHint, "hint:hint:0", "info");
  f.clock.advance(599999); await f.message("again", { mention: true });
  assert.equal(f.lark.sent.length, 1);
  f.clock.advance(1); await f.message("again", { mention: true, id: "next" });
  await f.message("p2p", { p2p: true, chat: "private", id: "private" });
  f.card(1, "A", en.unboundHint, "hint:next:0", "info");
  f.card(2, "private", en.unboundPrivateHint, "hint:private:0", "info");
});

test("F1-V11-R2a-R3-membership-dedupe-and-shared-throttle", async t => {
  const f = await fixture(t);
  await f.lark.invokeMembership(added, "join", "A");
  f.card(0, "A", en.unboundHint, "hint:event:join:0", "info");
  await f.message("hello", { mention: true });
  f.clock.advance(600000); await f.lark.invokeMembership(added, "join", "A");
  assert.equal(f.lark.sent.length, 1);
  await f.message(await f.create()); await f.lark.invokeMembership(added, "new", "A");
  assert.equal(f.lark.sent.length, 2);
  const warn = t.mock.method(console, "warn", () => {});
  await f.lark.invokeMembership(deleted, "x".repeat(123), "A");
  assert.deepEqual(warn.mock.calls[0].arguments.slice(1), ["FEISHU_REJECTED", { reason: "event_shape" }]);
  assert.equal((await f.list()).bindings.length, 1);
});

test("F1-V12-R3-remove-preserves-jobs-and-pairings", async t => {
  const f = await fixture(t);
  await f.message(await f.create()); await f.message("pending");
  const next = await f.create();
  const before = await f.saved();
  await f.lark.invokeMembership(deleted, "leave", "A");
  assert.deepEqual((await f.list()).bindings, []);
  const after = await f.saved();
  assert.deepEqual(after.jobs, before.jobs); assert.deepEqual(after.pairings, before.pairings);
  await f.message(next, { chat: "B", id: "bind" });
  f.card(1, "B", en.pairSuccess, "notice:bind:0", "ok");
  assert.equal(f.lark.sent.length, 2); assert.equal((await f.list()).bindings[0].chatId, "B");
});

test("F1-V13-R4-runtime-rpc-errors-and-removals", async t => {
  const f = await fixture(t);
  const create = () => f.rpc("pairing.create", { agentId: "target" });
  for (const key of ["missing", "archived"] as const) {
    f.paseo[key] = true; assert.deepEqual(await create(), { ok: false, code: "AGENT_GONE" }); f.paseo[key] = false;
  }
  f.paseo.online = false; assert.deepEqual(await create(), { ok: false, code: "PASEO_UNAVAILABLE" }); f.paseo.online = true;
  const snapshot = t.mock.method(f.paseo, "snapshot", async () => { throw Error("DAEMON_CONNECTION_LOST"); });
  assert.deepEqual(await create(), { ok: false, code: "PASEO_UNAVAILABLE" }); snapshot.mock.restore();
  const code = await f.create();
  assert.deepEqual(await f.rpc("pairing.cancel", { agentId: "agent" }), { ok: true, removed: true });
  await f.message(code); assert.deepEqual((await f.list()).bindings, []);
  assert.deepEqual(await f.rpc("bindings.remove", { chatId: "A" }), { ok: true, removed: false });
  await f.message(await f.create());
  assert.deepEqual(await f.rpc("bindings.remove", { chatId: "A" }), { ok: true, removed: true });
  for (let i = 0; i < 50; i++) await f.create("agent-" + i);
  assert.deepEqual(await create(), { ok: false, code: "PAIRING_LIMIT" });
  const other = await fixture(t, { secret: false });
  assert.deepEqual(await other.rpc("pairing.create", { agentId: "agent" }), { ok: false, code: "NOT_CONFIGURED" });
  assert.deepEqual(await other.list(), { ok: true, bindings: [], pairings: [] });
});

test("F1-V14-R1-R2a-restart-preserves-lock-and-code", async t => {
  const f = await fixture(t);
  await f.message("hint", { mention: true, chat: "B" });
  for (let i = 0; i < 5; i++) await f.message("ABCD2345");
  const code = await f.create(); await f.runtime.stop(); await f.runtime.start();
  await f.message(code, { mention: true });
  assert.deepEqual((await f.list()).bindings, []); assert.equal(f.lark.sent.length, 1);
  await f.message("hint", { mention: true, chat: "B" }); assert.equal(f.lark.sent.length, 2);
  await f.message(code, { chat: "B" }); assert.equal((await f.list()).bindings[0].chatId, "B");
});

for (const hung of [true, false]) {
  test("F1-V15-R2-stop-" + (hung ? "hung-send" : "rate-wait"), async t => {
    const f = await fixture(t);
    await tick();
    const before = process.getActiveResourcesInfo().sort();
    const gate = Promise.withResolvers<unknown>();
    f.lark.sendResults.push(hung ? gate.promise : { code: 230020 });
    await f.lark.invokeMembership(added, "join", "A");
    if (!hung) await f.until(() => f.clock.pending === 1);
    assert.equal(f.lark.sent.length, 1);
    const start = performance.now();
    const stop = f.runtime.stop(); f.clock.advance(600000);
    await stop; assert.ok(performance.now() - start <= 1800);
    gate.resolve({ code: 230020 }); await tick(); f.clock.advance(600000);
    assert.equal(f.clock.pending, 0); assert.equal(f.lark.sent.length, 1);
    assert.deepEqual(process.getActiveResourcesInfo().sort(), before);
  });
}

test("F1-V16-R2-message-and-membership-ack-during-hung-send", { timeout: 4000 }, async t => {
  const f = await fixture(t);
  const gate = Promise.withResolvers<unknown>();
  f.lark.sendResults.push(gate.promise, gate.promise);
  try {
    const start = performance.now();
    await f.message(await f.create()); await f.lark.invokeMembership(added, "join", "B");
    assert.ok(performance.now() - start < 3000); assert.equal(f.lark.sent.length, 2);
  } finally { gate.resolve({ code: 0, data: { message_id: "done" } }); }
});

test("F1-V17-R1-U1-paste-variants", async t => {
  const f = await fixture(t);
  for (const dash of ["–", "－", "ー"]) {
    const code = (await f.create()).replace("-", "\u200b" + dash);
    await f.message(code);
    assert.equal((await f.list()).pairings.length, 0);
  }
  assert.equal(f.lark.sent.length, 3);
});

test("F1-V18-R3-malformed-operator-still-unbinds", async t => {
  const f = await fixture(t);
  for (const operator_id of ["operator", { open_id: "" }]) {
    await f.message(await f.create());
    const wire = wireMembership(deleted, String(f.lark.sent.length), "A");
    await f.lark.invoke({ ...wire, event: { ...wire.event, operator_id } });
    assert.deepEqual((await f.list()).bindings, []);
  }
});

test("F1-V19-R0-R4-plaintext-never-persisted-or-logged", async t => {
  const f = await fixture(t);
  const warn = t.mock.method(console, "warn", () => {});
  const code = await f.create();
  const issued = (await f.saved()).pairings[0];
  assert.equal(issued.createdAt, f.clock.now());
  assert.equal(issued.expiresAt, new Date(Date.parse(f.clock.now()) + 600000).toISOString());
  assert.equal(issued.codeHash, crypto.createHash("sha256").update(code.replace("-", "")).digest("hex"));
  const evidence = [await readFile(f.file, "utf8"), JSON.stringify(await f.list())];
  f.lark.sendResults.push({ code: 123 });
  await f.message(code); await tick();
  assert.ok(warn.mock.callCount() > 0);
  t.mock.method(f.paseo, "snapshot", () => { throw Error(code); });
  const failure = await f.rpc("pairing.create", { agentId: "other" });
  assert.deepEqual(failure, { ok: false, code: "INTERNAL" });
  evidence.push(await readFile(f.file, "utf8"), JSON.stringify(failure), JSON.stringify(warn.mock.calls.map(c => c.arguments)));
  for (const value of evidence) for (const variant of [code, code.replace("-", "")]) assert.ok(!value.includes(variant));
});

test("R1-binding-limit-notifies-and-preserves-code", async t => {
  const f = await fixture(t, { full: true });
  const code = await f.create();
  await f.message(code, { id: "full" });
  f.card(0, "A", en.bindingLimit, "notice:full:0", "warn");
  const state = await f.saved();
  assert.equal(state.bindings.length, 500); assert.equal(state.pairings.length, 1); assert.deepEqual(state.pairLocks, []);
});

test("R0-R1-locked-owner-live-code-stays-out-of-jobs", async t => {
  const f = await fixture(t);
  await f.message(await f.create());
  for (let i = 0; i < 5; i++) await f.message("ABCD2345", { owner: "other" });
  const code = await f.create("another-agent");
  await f.message(code);
  assert.deepEqual((await f.saved()).jobs, []);
  assert.equal((await f.list()).pairings.length, 1);
  await f.message("hello", { id: "ordinary" }); await f.done();
  assert.deepEqual(f.paseo.calls.map(c => c.messageId), ["ordinary"]);
  assert.ok(!(await readFile(f.file, "utf8")).includes(code));
});

test("R0-R4-reject-invalid-draw-and-retry-five-collisions", async t => {
  const f = await fixture(t);
  let draws = 0;
  // First draw is all digits. Following draws alternate 2/A until we switch the letter.
  let letter = 8;
  const random = t.mock.method(crypto, "randomInt", (max: number) => {
    assert.equal(max, 32);
    const i = draws++;
    return i < 8 || i % 2 === 0 ? 0 : letter;
  });
  syncBuiltinESMExports();
  try {
    assert.equal(await f.create("first"), "2A2A-2A2A");
    assert.equal(draws, 16);
    assert.deepEqual(await f.rpc("pairing.create", { agentId: "second" }), { ok: false, code: "INTERNAL" });
    assert.equal(draws, 56);
    assert.equal((await f.list()).pairings.length, 1);
    letter = 9;
    assert.equal(await f.create("second"), "2B2B-2B2B");
  } finally { random.mock.restore(); syncBuiltinESMExports(); }
});

test("R4-stop-fences-pending-create-and-loaded-only-methods", async t => {
  const f = await fixture(t);
  const gate = Promise.withResolvers<void>();
  f.paseo.refreshGate = gate.promise;
  const create = f.rpc("pairing.create", { agentId: "a" });
  await tick();
  const stop = f.runtime.stop();
  for (const [name, input] of [["bindings.list", {}], ["pairing.cancel", { agentId: "a" }],
    ["bindings.remove", { chatId: "A" }]] as const) {
    assert.deepEqual(await f.rpc(name, input), { ok: false, code: "STOPPED" });
  }
  gate.resolve(); await stop;
  assert.deepEqual(await create, { ok: false, code: "STOPPED" });
  await f.runtime.start(); assert.deepEqual((await f.list()).pairings, []);
});
