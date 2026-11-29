import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as tick, setTimeout as delay } from "node:timers/promises";
import { statusCardUuid } from "../../server/core/status-card.ts";
import { createRuntime } from "../../server/runtime.ts";
import { writeAppSecret } from "../../server/store/secret-store.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { preferences } from "../../shared/settings.ts";
import type { PluginState } from "../../shared/state.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLarkHttp } from "../fakes/fake-lark-http.ts";
import { wireEvent, type CardkitCall } from "../fakes/fake-lark.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { FakeSettings } from "../fakes/fake-settings.ts";

async function setup(t: TestContext, streaming: true | "default" = true) {
  const root = await mkdtemp(join(tmpdir(), "feishu-vertical-stream-"));
  const clock = new FakeClock();
  const paseo = new FakePaseo(clock);
  paseo.finish = "timeout";
  paseo.responseItems = [];
  const lark = new FakeLarkHttp();
  const feishu = await lark.install(t);
  const settings = new FakeSettings("en");
  const store = new StateStore({ root });
  await store.load();
  await store.update(draft => {
    draft.bindings.push({ chatId: "chat", agentId: "agent", ownerOpenId: "owner", boundAt: clock.now() });
  });
  await store.close();
  await writeAppSecret(root, { appId: "cli_0000000000000001", appSecret: "fixture" });

  const make = () => createRuntime({
    home: root, root, clock, connect: async () => paseo, feishu,
    preferences: settings.registerSettings(preferences), timeZone: "Asia/Shanghai",
    ...(streaming === true ? { streaming: true } : {}),
  });
  let runtime = make();
  t.after(async () => {
    await runtime.stop();
    await rm(root, { recursive: true, force: true });
  });
  await runtime.start();

  async function until(condition: () => boolean | Promise<boolean>, label: string) {
    const end = performance.now() + 20_000;
    while (!(await condition()) && performance.now() < end) {
      clock.advance(0);
      await delay(25);
    }
    assert.ok(await condition(), label + " (CardKit: " + lark.cardkitCalls.map(call => call.op).join(", ") + ")");
  }
  async function advanceUntil(condition: () => boolean | Promise<boolean>, label: string, maxSteps = 20) {
    const end = performance.now() + 20_000;
    let steps = 0;
    while (performance.now() < end) {
      clock.advance(0);
      if (await condition()) return;
      if (steps < maxSteps && clock.pending > 0) {
        clock.advance(1000);
        steps++;
        if (await condition()) return;
      }
      await delay(steps <= 5 ? 50 : 25);
    }
    assert.ok(await condition(), label + " (CardKit: " + lark.cardkitCalls.map(call => call.op).join(", ") + ")");
  }
  const readState = () => readFile(join(root, "state.json"), "utf8");
  const saved = async (id: string) => (JSON.parse(await readState()) as PluginState).jobs.find(job => job.id === id);
  const statusSent = (id: string) => lark.sent.find(sent => sent.uuid === statusCardUuid(id));
  const replySent = (id: string) => lark.sent.filter(sent => sent.uuid === id + ":0");
  async function emit(id: string, waitForCard = true) {
    assert.equal(await lark.invoke(wireEvent({
      sender: { sender_id: { open_id: "owner" }, sender_type: "user" },
      message: {
        message_id: id, chat_id: "chat", chat_type: "group", message_type: "text",
        create_time: "1700000000000", content: JSON.stringify({ text: "please help" }),
      },
    })), undefined);
    await until(async () => paseo.received.has(id) && (!waitForCard || !!(await saved(id))?.card?.messageId),
      waitForCard ? "status sent and job dispatched" : "job dispatched");
  }
  function write(id: string, text: string) {
    paseo.append("agent", id, { type: "assistant_message", text });
  }
  function tool(id: string) {
    paseo.append("agent", id, { type: "tool_call", callId: "tool", name: "search",
      detail: { type: "search", query: "q" }, error: null, status: "completed" });
  }
  async function showPreview(id: string, text: string) {
    write(id, text);
    await advanceUntil(() => lark.cardkitCalls.some(call => bodyElement(call)?.content.includes(text)), "first preview body");
  }
  async function pushBody(id: string, delta: string, expected: string) {
    const calls = lark.cardkitCalls;
    const offset = calls.length;
    const isBodyPush = (call: CardkitCall) => call.op === "content" && call.elementId === "body";
    write(id, delta);
    await advanceUntil(() => calls.slice(offset).some(call => isBodyPush(call) && call.body.content.includes(expected)),
      "body push for " + expected);
    const previewCalls = calls.slice(offset).filter(call => call.op === "settings" || isBodyPush(call));
    assert.deepEqual(previewCalls.map(call => call.op), ["settings", "content"]);
    assert.equal(streamingMode(previewCalls[0]), true);
    assert.ok(previewCalls[1].body.content.includes(expected));
  }
  async function openPreview(id: string, text: string) {
    await showPreview(id, text);
    await pushBody(id, "...", text + "...");
  }
  return {
    clock, paseo, lark, readState, saved, statusSent, replySent, emit, write, tool, showPreview, pushBody, openPreview, advanceUntil,
    get runtime() { return runtime; },
    async restart() { await runtime.stop(); runtime = make(); await runtime.start(); },
  };
}

function streamingMode(call: CardkitCall): boolean | undefined {
  return call.op === "settings" ? JSON.parse(call.body.settings).config.streaming_mode : undefined;
}

function bodyElement(call: CardkitCall): { content: string } | undefined {
  if (call.op !== "update") return undefined;
  const card = JSON.parse(call.body.card.data);
  return card.body.elements.find((element: { element_id?: string }) => element.element_id === "body");
}

function replyCard(content: string) {
  return { schema: "2.0", config: { update_multi: true, summary: { content } }, body: { elements: [{ tag: "markdown", content }] } };
}

test("F4b5-01 streams turn text and sends one separate final reply", async t => {
  const f = await setup(t);
  const id = "m-stream";
  await f.emit(id);
  const calls = f.lark.cardkitCalls;
  assert.equal(calls[0]?.op, "create");
  assert.deepEqual(f.statusSent(id)?.card, { type: "card", data: { card_id: "card_1" } });
  assert.equal((await f.saved(id))?.card?.cardId, "card_1");

  // Let the writing status settle before counting calls that render the first body.
  f.write(id, "");
  await f.advanceUntil(async () => (await f.saved(id))?.card?.shown?.kind === "writing", "writing status");
  await f.showPreview(id, "Hello");
  const firstBodies = calls.flatMap(call => bodyElement(call)?.content ?? []);
  assert.equal(firstBodies.length, 1);
  assert.ok(firstBodies[0].includes("Hello"));
  assert.ok(calls.every(call => streamingMode(call) !== true));
  await f.pushBody(id, " world", "Hello world");

  const beforeEnd = calls.length;
  f.tool(id);
  f.write(id, "Done");
  f.paseo.finish = "idle";
  await f.advanceUntil(async () => (await f.saved(id))?.card?.closed === true, "closed final card");
  const terminal = calls.slice(beforeEnd);
  const off = terminal.findIndex(call => streamingMode(call) === false);
  assert.ok(off >= 0);
  assert.equal(terminal[off + 1]?.op, "update");
  assert.equal(bodyElement(terminal[off + 1]), undefined);
  assert.equal((await f.saved(id))?.card?.shown?.kind, "done");
  assert.deepEqual(f.replySent(id).map(sent => sent.card), [replyCard("Done")]);
  assert.equal(f.lark.sent.length, 2);
});

test("F4b5-02 defaults to a JSON status card without reading previews", async t => {
  const f = await setup(t, "default");
  const readTurn = t.mock.method(f.paseo, "readTurn");
  const id = "m-default";
  await f.emit(id);
  assert.equal((f.statusSent(id)?.card as { schema?: string }).schema, "2.0");
  assert.equal((await f.saved(id))?.card?.cardId, null);
  f.write(id, "Hello");
  await f.advanceUntil(async () => (await f.saved(id))?.card?.shown?.kind === "writing", "F3 writing view");
  f.write(id, " world");
  f.clock.advance(1000);
  await tick();
  f.tool(id);
  f.write(id, "Done");
  f.paseo.finish = "idle";
  await f.advanceUntil(async () => (await f.saved(id))?.card?.closed === true, "F3 final view");
  assert.deepEqual(f.replySent(id).map(sent => sent.card), [replyCard("Done")]);
  assert.deepEqual(f.lark.cardkitCalls, []);
  assert.equal(readTurn.mock.callCount(), 0);
});

test("F4b5-03 falls back with the same UUID and retries permission after one hour", async t => {
  const f = await setup(t);
  const id = "m-denied";
  const started = Date.parse(f.clock.now());
  f.lark.cardkitResults.push({ status: 200, body: { code: 99991672 } });
  await f.emit(id);
  assert.equal(f.statusSent(id)?.uuid, statusCardUuid(id));
  assert.equal((f.statusSent(id)?.card as { schema?: string }).schema, "2.0");
  assert.equal((await f.saved(id))?.card?.cardId, null);
  assert.deepEqual(f.lark.cardkitCalls.map(call => call.op), ["create"]);

  f.write(id, "Done");
  await f.advanceUntil(async () => (await f.saved(id))?.card?.shown?.kind === "writing", "fallback writing view");
  f.paseo.finish = "idle";
  await f.advanceUntil(async () => (await f.saved(id))?.card?.closed === true, "fallback final view");
  assert.deepEqual(f.replySent(id).map(sent => sent.card), [replyCard("Done")]);
  assert.deepEqual(f.lark.cardkitCalls.map(call => call.op), ["create"]);

  f.clock.advance(started + 50 * 60_000 - Date.parse(f.clock.now()));
  await f.emit("m-50");
  assert.equal((await f.saved("m-50"))?.card?.cardId, null);
  assert.deepEqual(f.lark.cardkitCalls.map(call => call.op), ["create"]);
  f.clock.advance(started + 61 * 60_000 - Date.parse(f.clock.now()));
  await f.emit("m-61");
  assert.deepEqual(f.lark.cardkitCalls.filter(call => call.op === "create").map(call => call.op), ["create", "create"]);
  assert.deepEqual(f.statusSent("m-61")?.card, { type: "card", data: { card_id: "card_2" } });
});

test("F4b5-04 stops readTurn as soon as the reply is queued", async t => {
  const f = await setup(t);
  const readTurn = t.mock.method(f.paseo, "readTurn");
  const gate = Promise.withResolvers<void>();
  const id = "m-unwatch";
  f.lark.send = async req => {
    if (req.data.uuid === id + ":0") await gate.promise;
    return { body: { code: 0, data: { message_id: "out_" + req.data.uuid } } };
  };
  try {
    await f.emit(id);
    await f.showPreview(id, "Done");
    assert.ok(readTurn.mock.callCount() > 0);
    f.paseo.finish = "idle";
    await f.advanceUntil(() => f.replySent(id).length === 1, "queued reply reaches the blocked send");
    assert.equal((await f.saved(id))?.reply?.state, "pending");
    const reads = readTurn.mock.callCount();
    for (let i = 0; i < 10; i++) {
      f.clock.advance(1000);
      await tick();
    }
    assert.equal(readTurn.mock.callCount(), reads);
  } finally {
    gate.resolve();
  }
});

test("F4b5-05 restores the same card and replays the turn after restart", async t => {
  const f = await setup(t);
  const id = "m-resume";
  await f.emit(id);
  await f.openPreview(id, "Hello");
  const prior = (await f.saved(id))?.card;
  assert.ok(prior?.cardId && prior.messageId);
  const offset = f.lark.cardkitCalls.length;

  await f.restart();
  f.write(id, " world");
  const resumed = () => f.lark.cardkitCalls.slice(offset);
  await f.advanceUntil(() => resumed().some(call => bodyElement(call)?.content.includes("Hello... world")), "replayed body");
  assert.equal(streamingMode(resumed()[0]), false);
  const restoredBody = resumed().findIndex(call => bodyElement(call)?.content.includes("Hello... world"));
  assert.equal(restoredBody, 1);
  assert.equal(resumed()[restoredBody].cardId, prior.cardId);
  assert.equal((await f.saved(id))?.card?.messageId, prior.messageId);
  assert.ok(resumed().every(call => streamingMode(call) !== true));

  await f.pushBody(id, " again", "Hello... world again");
  assert.ok(resumed().every(call => call.cardId === prior.cardId));
  assert.equal(f.lark.cardkitCalls.filter(call => call.op === "create").length, 1);
});

test("F4b5-06 retains the accepted preview when the turn is interrupted", async t => {
  const f = await setup(t);
  const id = "m-stop";
  await f.emit(id);
  await f.showPreview(id, "partial");
  assert.ok(f.lark.cardkitCalls.some(call => bodyElement(call)?.content.includes("partial")));
  const offset = f.lark.cardkitCalls.length;

  // The interrupted turn has partial text before a tool call and no final text after it.
  f.tool(id);
  f.write(id, "");
  await f.paseo.send("agent", "interrupt", "ext");
  f.paseo.finish = "idle";
  await f.advanceUntil(async () => (await f.saved(id))?.card?.closed === true, "interrupted final card");
  assert.equal((await f.saved(id))?.card?.shown?.kind, "stopped");
  const terminal = f.lark.cardkitCalls.slice(offset);
  const last = terminal.at(-1)!;
  assert.equal(last.op, "update");
  const finalCard = JSON.parse(last.body.card.data);
  assert.match(JSON.stringify(finalCard), /\*\*Interrupted\*\*/);
  assert.ok(!JSON.stringify(finalCard).includes('"tag":"button"'),
    "interrupted final card must remove the Stop button");
  assert.equal(bodyElement(last)?.content, "partial",
    "interruption must retain the accepted preview body");
  assert.ok(terminal.every(call => call.op !== "content" || call.elementId !== "body"),
    "interruption must not stream-overwrite the accepted preview body");
  assert.deepEqual(f.replySent(id).map(sent => sent.card), [replyCard("This task was interrupted before a reply.")]);
});

for (const scenario of [
  { name: "streaming on", streaming: true, input: "---\n\nAnswer", expected: "Answer" },
  { name: "streaming off", streaming: "default", input: "---\n\nAnswer", expected: "Answer" },
  { name: "divider-only reply", streaming: true, input: "---\n\n", expected: "(No text reply this time)" },
] as const) {
  test("F4b5-07 strips the leading divider from the formal reply (" + scenario.name + ")", async t => {
    const f = await setup(t, scenario.streaming);
    const id = "m-divider";
    await f.emit(id, false);
    f.write(id, scenario.input);
    f.paseo.finish = "idle";
    await f.advanceUntil(() => f.replySent(id).length === 1, "formal reply sent");
    assert.deepEqual(f.replySent(id).map(sent => sent.card), [replyCard(scenario.expected)]);
  });
}

test("F4b5-08 stops an active stream with no timers or later writes", async t => {
  const f = await setup(t);
  const id = "m-shutdown";
  await f.emit(id);
  await f.openPreview(id, "partial");
  await f.runtime.stop();
  assert.equal(f.clock.pending, 0);
  const state = await f.readState();
  const calls = f.lark.cardkitCalls.length;

  f.write(id, " ignored after stop");
  f.clock.advance(10_000);
  await tick();
  assert.equal(f.clock.pending, 0);
  assert.equal(f.lark.cardkitCalls.length, calls);
  assert.equal(await f.readState(), state);
});
