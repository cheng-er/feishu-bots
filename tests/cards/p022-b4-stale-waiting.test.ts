// P022-B4: a progress result that still lists a permission request the plugin has already seen
// answered (or handled elsewhere) must not turn the status card into "waiting for you".
// A request that is really still open keeps showing "waiting" as before.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { statusCardUuid } from "../../server/core/status-card.ts";
import { createRuntime } from "../../server/runtime.ts";
import { writeAppSecret } from "../../server/store/secret-store.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { en } from "../../shared/i18n/en.ts";
import { preferences } from "../../shared/settings.ts";
import type { AgentProgress } from "../../server/core/types.ts";
import type { Approval, PluginState } from "../../shared/state.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLarkHttp } from "../fakes/fake-lark-http.ts";
import { wireCardAction, wireEvent } from "../fakes/fake-lark.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { FakeSettings } from "../fakes/fake-settings.ts";

const request = (id: string) => ({ id, kind: "tool", name: "Bash", title: "echo P022", description: "echo P022" });

function approval(requestId: string, state: Approval["state"], now: string): Approval {
  return {
    id: "ap_seed_" + requestId.padStart(18, "0"),
    jobId: "m1", chatId: "chat", agentId: "agent", requestId,
    kind: "tool", title: "echo P022", body: "echo P022",
    choices: [
      { id: "allow", label: "Allow", reply: { behavior: "allow" } },
      { id: "deny", label: "Deny", reply: { behavior: "deny", message: "Denied in Feishu" } },
    ],
    nonce: "0".repeat(31) + "1",
    state, chosen: state === "answered" ? "allow" : null, note: null,
    messageId: "om_seed_" + requestId, attempts: 0, nextAt: now, createdAt: now,
  };
}

async function setup(t: TestContext, opts: { approvals?: boolean; seed?: (draft: PluginState, now: string) => void } = {}) {
  const root = await mkdtemp(join(tmpdir(), "feishu-b4-"));
  const clock = new FakeClock();
  const paseo = new FakePaseo(clock);
  const lark = new FakeLarkHttp();
  const feishu = await lark.install(t);
  const settings = new FakeSettings("en");
  const store = new StateStore({ root });
  await store.load();
  await store.update(draft => {
    draft.bindings.push({ chatId: "chat", agentId: "agent", ownerOpenId: "owner", boundAt: clock.now() });
    opts.seed?.(draft, clock.now());
  });
  await store.close();
  await writeAppSecret(root, { appId: "cli_0000000000000001", appSecret: "fixture" });
  let seq = 0;
  const random = () => (++seq).toString(16).padStart(24, "0") + "a0b0c0d0";
  const runtime = createRuntime({
    home: root, root, clock, connect: async () => paseo, feishu,
    preferences: settings.registerSettings(preferences), timeZone: "Asia/Shanghai",
    ...(opts.approvals ? { approvals: true, random } : {}),
  } as Parameters<typeof createRuntime>[0]);
  t.after(async () => {
    await runtime.stop();
    await rm(root, { recursive: true, force: true });
  });
  lark.send = req => req.data.uuid === statusCardUuid("m1")
    ? { body: { code: 0, data: { message_id: "card_1" } } }
    : { body: { code: 0, data: { message_id: "msg_" + String(req.data.uuid) } } };

  async function advanceUntil(condition: () => boolean | Promise<boolean>, label: string, maxSteps = 40) {
    for (let i = 0; i < maxSteps && !(await condition()); i++) {
      clock.advance(1000);
      await delay(15);
    }
    assert.ok(await condition(), label);
  }
  async function settle(steps = 10) {
    for (let i = 0; i < steps; i++) {
      clock.advance(1000);
      await delay(15);
    }
  }
  const kindOf = (card: unknown) => {
    const s = JSON.stringify(card);
    if (s.includes(en.cardWaiting)) return "waiting";
    if (s.includes(en.cardDone)) return "done";
    if (s.includes(en.cardTool)) return "tool";
    if (s.includes(en.cardWriting)) return "writing";
    if (s.includes(en.cardThinking)) return "thinking";
    return "other";
  };
  const created = () => lark.sent.filter(s => s.uuid === statusCardUuid("m1")).map(s => kindOf(s.card));
  const patches = () => lark.patched.filter(p => p.messageId === "card_1").map(p => kindOf(p.card));
  const shownKinds = () => [...created(), ...patches()];
  const savedState = async () => JSON.parse(await readFile(join(root, "state.json"), "utf8")) as PluginState;
  async function emit(id: string) {
    assert.equal(await lark.invoke(wireEvent({
      sender: { sender_id: { open_id: "owner" }, sender_type: "user" },
      message: {
        message_id: id, chat_id: "chat", chat_type: "group", message_type: "text",
        create_time: "1700000000000", content: JSON.stringify({ text: "请运行命令 echo P022 并告诉我输出" }),
      },
    })), undefined);
  }
  return { clock, paseo, lark, runtime, advanceUntil, settle, patches, shownKinds, savedState, emit,
    click: (value: unknown, o: { messageId: string }) => lark.invoke(wireCardAction(value, { openId: "owner", chatId: "chat", ...o })) };
}

/** A progress snapshot that still lists r1 while the plugin already recorded r1 as settled. */
async function staleScenario(t: TestContext, seeded: Approval["state"][], pending: string[]) {
  const f = await setup(t, { seed: (draft, now) => {
    seeded.forEach((state, i) => draft.approvals.push(approval("r" + (i + 1), state, now)));
  } });
  await f.runtime.start();
  f.paseo.finish = "timeout";
  f.paseo.responseItems = [];
  f.paseo.pendingPermissionsByAgent.set("agent", pending.map(request));
  await f.emit("m1");
  await f.advanceUntil(() => f.shownKinds().length >= 1 && f.paseo.waits >= 1, "status card created");
  f.paseo.append("agent", "m1", { type: "tool_call", callId: "c1", name: "search",
    detail: { type: "search", query: "q" }, error: null, status: "completed" });
  await f.settle(12);
  return f;
}

test("P022-B4-01 a stale waiting for an answered request never reaches the status card", async t => {
  const f = await staleScenario(t, ["answered"], ["r1"]);
  assert.ok(!f.shownKinds().includes("waiting"), "shown: " + f.shownKinds().join(" > "));
  assert.deepEqual(f.patches(), ["tool"], "exactly one patch, to the active phase");
});

test("P022-B4-02 a stale waiting for a request handled elsewhere never reaches the status card", async t => {
  const f = await staleScenario(t, ["elsewhere"], ["r1"]);
  assert.ok(!f.shownKinds().includes("waiting"), "shown: " + f.shownKinds().join(" > "));
  assert.deepEqual(f.patches(), ["tool"]);
});

test("P022-B4-03 reverse: a request that is still open keeps the waiting view", async t => {
  const f = await staleScenario(t, ["open"], ["r1"]);
  assert.deepEqual(f.patches(), ["waiting", "waiting"], "shown: " + f.shownKinds().join(" > "));
  assert.ok(!JSON.stringify(f.lark.patched[0].card).includes("collapsible_panel"));
  assert.ok(JSON.stringify(f.lark.patched[1].card).includes("collapsible_panel"));
});

test("P022-B4-04 reverse: one answered and one unknown request still shows waiting", async t => {
  const f = await staleScenario(t, ["answered"], ["r1", "r2"]);
  assert.deepEqual(f.patches(), ["waiting", "waiting"], "shown: " + f.shownKinds().join(" > "));
  assert.ok(!JSON.stringify(f.lark.patched[0].card).includes("collapsible_panel"));
  assert.ok(JSON.stringify(f.lark.patched[1].card).includes("collapsible_panel"));
});

test("P022-B4-05 reverse: without any approval record (approvals off) a pending request shows waiting", async t => {
  const f = await staleScenario(t, [], ["r1"]);
  assert.deepEqual(f.patches(), ["waiting", "waiting"], "shown: " + f.shownKinds().join(" > "));
  assert.ok(!JSON.stringify(f.lark.patched[0].card).includes("collapsible_panel"));
  assert.ok(JSON.stringify(f.lark.patched[1].card).includes("collapsible_panel"));
});

test("P022-B4-06 the live race: progress read before the click, returned after the answer", async t => {
  const f = await setup(t, { approvals: true });
  await f.runtime.start();
  f.paseo.finish = "permission";
  f.paseo.responseItems = [];
  f.paseo.pendingPermissionsByAgent.set("agent", [request("r1")]);

  // Every progress read happens now, but its result is held until the gate opens.
  const gate = Promise.withResolvers<void>();
  t.after(() => gate.resolve());
  let held = 0;
  const original = f.paseo.progress;
  (f.paseo as { progress: typeof original }).progress = async (...args: Parameters<typeof original>) => {
    const result: AgentProgress = await original(...args);
    held++;
    await gate.promise;
    return result;
  };

  await f.emit("m1");
  await f.advanceUntil(async () => {
    const st = await f.savedState();
    return st.approvals[0]?.state === "open" && !!st.approvals[0]?.messageId && held >= 1 && f.shownKinds().length >= 1;
  }, "approval open while a waiting progress result is held");
  assert.ok(!f.shownKinds().includes("waiting"));

  const ap = (await f.savedState()).approvals[0];
  f.paseo.finish = "timeout";
  await f.click({ fb: 1, a: ap.id, n: ap.nonce, c: "allow" }, { messageId: ap.messageId! });
  await f.advanceUntil(async () => (await f.savedState()).approvals[0]?.state === "answered", "approval answered");

  gate.resolve();
  await f.settle(10);
  assert.ok(!f.shownKinds().includes("waiting"), "shown: " + f.shownKinds().join(" > "));

  f.paseo.append("agent", "m1", { type: "assistant_message", text: "P022" });
  f.paseo.finish = "idle";
  await f.advanceUntil(() => f.patches().includes("done"), "finished");
  assert.ok(!f.shownKinds().includes("waiting"), "shown: " + f.shownKinds().join(" > "));
  assert.equal(f.patches().at(-1), "done");
});

test("P022-B4-07 reverse of the race: an open request answered later still shows waiting first", async t => {
  const f = await setup(t, { approvals: true });
  await f.runtime.start();
  f.paseo.finish = "permission";
  f.paseo.responseItems = [];
  f.paseo.pendingPermissionsByAgent.set("agent", [request("r1")]);
  await f.emit("m1");
  await f.advanceUntil(async () => {
    const st = await f.savedState();
    return st.approvals[0]?.state === "open" && f.shownKinds().includes("waiting");
  }, "open approval shows waiting");
  const ap = (await f.savedState()).approvals[0];
  f.paseo.finish = "timeout";
  await f.click({ fb: 1, a: ap.id, n: ap.nonce, c: "allow" }, { messageId: ap.messageId! });
  f.paseo.append("agent", "m1", { type: "assistant_message", text: "P022" });
  f.paseo.finish = "idle";
  await f.advanceUntil(() => f.patches().includes("done"), "finished");
  assert.equal(f.patches().at(-1), "done");
  assert.equal(f.shownKinds().filter(k => k === "waiting").length, 1);
});

test("P022-B4-08 refresh-side check: approval answered while the stored waiting sits out the card gap", async t => {
  const f = await setup(t, { approvals: true });
  await f.runtime.start();
  f.paseo.finish = "permission";
  f.paseo.responseItems = [];
  f.paseo.pendingPermissionsByAgent.set("agent", [request("r1")]);
  let stored = 0;
  const original = f.paseo.progress;
  (f.paseo as { progress: typeof original }).progress = async (...args: Parameters<typeof original>) => {
    const result = await original(...args);
    stored++;
    return result;
  };
  await f.emit("m1");
  // Stay inside the 2 s gap after the card was created: only small clock steps.
  let spent = 0;
  for (; spent < 1500; spent += 100) {
    const st = await f.savedState();
    if (st.approvals[0]?.state === "open" && st.approvals[0]?.messageId && stored >= 1 && f.shownKinds().length >= 1) break;
    f.clock.advance(100);
    await delay(15);
  }
  const st = await f.savedState();
  assert.ok(st.approvals[0]?.state === "open" && stored >= 1, "waiting stored while the approval was open (spent " + spent + " ms)");
  assert.deepEqual(f.shownKinds(), ["thinking"], "still inside the gap");

  const ap = st.approvals[0];
  f.paseo.finish = "timeout";
  // Freeze further progress reads so only the stored (now stale) result can reach the card.
  const gate = Promise.withResolvers<void>();
  t.after(() => gate.resolve());
  const counting = f.paseo.progress;
  (f.paseo as { progress: typeof original }).progress = async (...args: Parameters<typeof original>) => {
    await gate.promise;
    return counting(...args);
  };
  await f.click({ fb: 1, a: ap.id, n: ap.nonce, c: "allow" }, { messageId: ap.messageId! });
  for (let i = 0; i < 20 && (await f.savedState()).approvals[0]?.state !== "answered"; i++) await delay(15);
  assert.equal((await f.savedState()).approvals[0]?.state, "answered");
  await f.settle(6);
  assert.ok(!f.shownKinds().includes("waiting"), "shown: " + f.shownKinds().join(" > "));
  assert.deepEqual(f.patches(), [], "no write while nothing changed for the user");
});
