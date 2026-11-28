// P022-B3: a finished job's status card must never be written back to an active or waiting view
// when a later job for the same group and agent enters "waiting for confirmation".
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { createRuntime } from "../../server/runtime.ts";
import { statusCardUuid } from "../../server/core/status-card.ts";
import { writeAppSecret } from "../../server/store/secret-store.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { en } from "../../shared/i18n/en.ts";
import { preferences } from "../../shared/settings.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLarkHttp } from "../fakes/fake-lark-http.ts";
import { wireEvent } from "../fakes/fake-lark.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { FakeSettings } from "../fakes/fake-settings.ts";

const appId = "cli_0000000000000001";

function msgEvent(id: string, chatId: string, text: string) {
  return wireEvent({
    sender: { sender_id: { open_id: "owner" }, sender_type: "user" },
    message: {
      message_id: id, chat_id: chatId, chat_type: "group",
      message_type: "text", create_time: "1700000000000",
      content: JSON.stringify({ text }),
    },
  });
}

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "feishu-b3-"));
  const clock = new FakeClock();
  const paseo = new FakePaseo(clock);
  const lark = new FakeLarkHttp();
  const feishu = await lark.install(t);
  const settings = new FakeSettings("en");
  const store = new StateStore({ root });
  await store.load();
  await store.update(draft => {
    draft.bindings.push({ chatId: "group", agentId: "agent", ownerOpenId: "owner", boundAt: clock.now() });
  });
  await store.close();
  await writeAppSecret(root, { appId, appSecret: "fixture" });
  const runtime = createRuntime({
    home: root, root, clock, connect: async () => paseo, feishu,
    preferences: settings.registerSettings(preferences), timeZone: "Asia/Shanghai",
  });
  t.after(async () => {
    await runtime.stop();
    await rm(root, { recursive: true, force: true });
  });
  await runtime.start();
  lark.send = req => {
    const uuid = req.data.uuid as string;
    if (uuid === statusCardUuid("m1")) return { body: { code: 0, data: { message_id: "card_1" } } };
    if (uuid === statusCardUuid("m2")) return { body: { code: 0, data: { message_id: "card_2" } } };
    return { body: { code: 0, data: { message_id: "reply_" + uuid } } };
  };
  async function until(condition: () => boolean, stepMs = 0) {
    const end = performance.now() + 5000;
    while (!condition() && performance.now() < end) { clock.advance(stepMs); await tick(); }
    assert.ok(condition(), "condition timed out");
  }
  const kindOf = (card: unknown) => {
    const s = JSON.stringify(card);
    if (s.includes(en.cardWaiting)) return "waiting";
    if (s.includes(en.cardDone)) return "done";
    if (s.includes(en.cardThinking)) return "thinking";
    if (s.includes(en.cardTool)) return "tool";
    if (s.includes(en.cardWriting)) return "writing";
    return "other";
  };
  const patchesOf = (messageId: string) => lark.patched.filter(p => p.messageId === messageId).map(p => kindOf(p.card));
  const statusCreated = (id: string) => lark.sent.some(c => c.uuid === statusCardUuid(id));
  const repliesFor = (id: string) => lark.sent.filter(c => c.uuid.startsWith(id + ":")).length;
  return {
    clock, paseo, lark, until, patchesOf, statusCreated, repliesFor,
    async emit(id: string, text: string) {
      assert.deepEqual(await lark.invoke(msgEvent(id, "group", text)), undefined);
    },
  };
}

test("P022-B3-01 a later job's waiting view is never written onto an earlier finished card", async t => {
  const f = await setup(t);

  // Round 1: finishes normally.
  f.paseo.finish = "timeout";
  f.paseo.responseItems = [];
  await f.emit("m1", "run echo P022");
  await f.until(() => f.statusCreated("m1") && f.paseo.waits >= 1);
  f.paseo.append("agent", "m1", { type: "assistant_message", text: "P022" });
  f.paseo.finish = "idle";
  f.clock.advance(2000);
  await f.until(() => f.repliesFor("m1") === 1, 500);
  f.clock.advance(2000);
  await f.until(() => f.patchesOf("card_1").includes("done"));
  const round1 = f.patchesOf("card_1");

  // Round 2: same group, same agent, now blocked on a permission request.
  f.paseo.finish = "timeout";
  await f.emit("m2", "run echo P022-deny");
  await f.until(() => f.statusCreated("m2"));
  f.paseo.pendingPermissions = [{ id: "p2" }];
  f.paseo.append("agent", "m2", { type: "tool_call", callId: "c2", name: "search",
    detail: { type: "search", query: "q" }, error: null, status: "completed" });
  for (let i = 0; i < 6; i++) {
    f.clock.advance(2000);
    await tick();
  }
  await f.until(() => f.patchesOf("card_2").includes("waiting"));

  // Let several more polls and kicks run while round 2 is waiting.
  for (let i = 0; i < 6; i++) {
    f.clock.advance(3000);
    await tick();
  }

  assert.equal(round1.at(-1), "done");
  assert.deepEqual(f.patchesOf("card_1"), round1, "round 1's card was patched again after it finished");
  assert.ok(!f.patchesOf("card_1").slice(round1.indexOf("done")).some(k => k !== "done"));
  assert.ok(f.patchesOf("card_2").includes("waiting"));
});

test("P022-B3-02 the same job waiting then finishing ends on the final view", async t => {
  const f = await setup(t);
  f.paseo.finish = "timeout";
  f.paseo.responseItems = [];
  await f.emit("m1", "run echo P022");
  await f.until(() => f.statusCreated("m1") && f.paseo.waits >= 1);

  f.paseo.pendingPermissions = [{ id: "p1" }];
  f.paseo.append("agent", "m1", { type: "tool_call", callId: "c1", name: "search",
    detail: { type: "search", query: "q" }, error: null, status: "completed" });
  f.clock.advance(2000);
  await f.until(() => f.patchesOf("card_1").includes("waiting"));

  f.paseo.pendingPermissions = [];
  f.paseo.append("agent", "m1", { type: "assistant_message", text: "P022" });
  f.paseo.finish = "idle";
  f.clock.advance(2000);
  await f.until(() => f.repliesFor("m1") === 1, 500);
  for (let i = 0; i < 6; i++) {
    f.clock.advance(3000);
    await tick();
  }
  await f.until(() => f.patchesOf("card_1").includes("done"), 500);
  const kinds = f.patchesOf("card_1");
  assert.equal(kinds.at(-1), "done", `card_1 patches: ${kinds.join(" > ")}`);
  assert.equal(kinds.filter(k => k === "done").length, 1);
});
