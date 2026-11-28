import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createRuntime } from "../../server/runtime.ts";
import { writeAppSecret } from "../../server/store/secret-store.ts";
import { StateStore } from "../../server/store/state-store.ts";
import type { GCapabilitiesV1 } from "../../shared/g-common.ts";
import { G_FOLLOW_EVENT_TYPE, type FollowEvent } from "../../shared/g-follow.ts";
import { preferences } from "../../shared/settings.ts";
import { emptyState, type Approval, type Job, type PluginState } from "../../shared/state.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLarkHttp } from "../fakes/fake-lark-http.ts";
import { wireCardAction, wireEvent } from "../fakes/fake-lark.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { FakeSettings } from "../fakes/fake-settings.ts";

const appId = "cli_00000000000000a1";
const owner = "ou_example_owner";
const T1 = "2026-01-01T00:00:00.000Z";

const declaration: GCapabilitiesV1 = {
  version: 1,
  appId,
  bindings: [
    { bindingId: "assistant", agentId: "agent-a", chatId: "oc_assistant", boundAt: T1, followSlotId: "assistant" },
    { bindingId: "coding", agentId: "agent-c", chatId: "oc_coding", boundAt: T1 },
  ],
  roleSlots: [
    { slotId: "assistant", agentId: "agent-a", displayName: "Assistant", allowFollow: true },
    { slotId: "coding", agentId: "agent-c", displayName: "Coding", allowFollow: false },
  ],
  capabilities: [],
  routes: [],
  producers: [{
    producerId: "local",
    destinations: [{ destinationAlias: "assistant", type: "role-follow", target: { slotId: "assistant" } }],
  }],
};

function event(payload: Partial<FollowEvent["payload"]> = {}, patch: Partial<FollowEvent> = {}): FollowEvent {
  return {
    appId, producerId: "local", eventId: "evt-1", type: G_FOLLOW_EVENT_TYPE, version: 1,
    expiresAt: "2026-01-01T00:10:00.000Z", receivedAt: "2026-01-01T00:01:00.000Z",
    destinationAlias: "assistant",
    payload: { slotId: "assistant", previousAgentId: "agent-a", newAgentId: "agent-b", revision: 1, ...payload },
    ...patch,
  };
}

function oldJob(id: string, patch: Partial<Job> = {}): Job {
  return {
    id, chatId: "oc_assistant", agentId: "agent-a", text: "synthetic", createdAt: T1,
    dispatch: "pending", after: null, reply: null, card: null, boundAt: T1, ...patch,
  };
}

function oldApproval(): Approval {
  return {
    id: "ap_0123456789abcdef01234567", jobId: "job-started", chatId: "oc_assistant", agentId: "agent-a",
    requestId: "req-1", kind: "tool", title: "Approval", body: "",
    choices: [{ id: "allow", label: "Allow", reply: { behavior: "allow" } }],
    nonce: "a".repeat(32), state: "open", chosen: null, note: null, messageId: "om_approval",
    attempts: 0, nextAt: T1, createdAt: T1, boundAt: T1,
  };
}

async function until(condition: () => boolean | Promise<boolean>, label: string) {
  for (let index = 0; index < 300; index++) {
    if (await condition()) return;
    await delay(10);
  }
  assert.fail(label);
}

type Runtime = ReturnType<typeof createRuntime>;

async function setup(t: TestContext, options: { archivedTarget?: boolean; withApproval?: boolean } = {}) {
  const home = await mkdtemp(join(tmpdir(), "feishu-g5-"));
  const root = join(home, "plugin-data", "feishu-bots");
  const clock = new FakeClock();
  const paseo = new FakePaseo(clock);
  if (options.archivedTarget) paseo.archivedAgents.add("agent-b");
  const lark = new FakeLarkHttp();
  const feishu = await lark.install(t);
  const settings = new FakeSettings();
  await writeAppSecret(root, { appId, appSecret: "fixture" });
  await mkdir(join(root, "extensions"), { recursive: true });
  await writeFile(join(root, "extensions", "capabilities.v1.json"), JSON.stringify(declaration), "utf8");

  const initial: PluginState = {
    ...emptyState(),
    bindings: [
      { chatId: "oc_assistant", ownerOpenId: owner, agentId: "agent-a", boundAt: T1 },
      { chatId: "oc_coding", ownerOpenId: "ou_other", agentId: "agent-c", boundAt: T1 },
    ],
    jobs: [
      oldJob("job-pending"),
      oldJob("job-started", { dispatch: "sent", after: { epoch: "e", seq: 1 } }),
      oldJob("job-settled", { dispatch: "sent", reply: {
        text: "done", state: "sent", attempts: 0, cardsSent: 1, nextAt: T1, code: null, messageId: "om_done",
        outcome: "reply",
      } }),
    ],
    approvals: options.withApproval === false ? [] : [oldApproval()],
  };
  const seed = new StateStore({ root });
  await seed.load();
  await seed.update(state => { Object.assign(state, initial); });
  await seed.close();

  const runtimes: Runtime[] = [];
  function runtime() {
    const created = createRuntime({
      root, home, connect: async () => paseo, feishu, clock, preferences: settings.registerSettings(preferences),
      statusCards: false, approvals: true, streaming: false,
    });
    runtimes.push(created);
    return created;
  }
  t.after(async () => {
    for (const created of runtimes) {
      try { await created.stop(); } catch { /* the test may already have stopped it */ }
    }
    await rm(home, { recursive: true, force: true });
  });
  return { runtime, lark, paseo, clock, root, settings };
}

async function state(root: string): Promise<PluginState> {
  const store = new StateStore({ root });
  await store.load();
  const value = store.get();
  await store.close();
  return value;
}

async function started(runtime: Runtime) {
  await runtime.start();
  await until(() => runtime.follow.status() === "loaded" && runtime.status().state === "running", "runtime ready");
}

test("G5-01/04/06 follows the slot, swaps the binding and reports the residue once", async t => {
  const f = await setup(t);
  const runtime = f.runtime();
  await started(runtime);

  const outcome = await runtime.follow.apply(event());
  assert.deepEqual(outcome, {
    status: "applied", slotId: "assistant", previousAgentId: "agent-a", newAgentId: "agent-b",
    revision: 1, generation: "2026-01-01T00:01:00.000Z", bindings: 1, legacyJobs: 2, notification: true,
  });

  const next = await state(f.root);
  assert.deepEqual(next.roleFollow.slots,
    [{ slotId: "assistant", agentId: "agent-b", revision: 1, updatedAt: f.clock.now() }]);
  assert.deepEqual(next.bindings.map(({ chatId, ownerOpenId, agentId, boundAt }) =>
    ({ chatId, ownerOpenId, agentId, boundAt })), [
    { chatId: "oc_assistant", ownerOpenId: owner, agentId: "agent-b", boundAt: "2026-01-01T00:01:00.000Z" },
    { chatId: "oc_coding", ownerOpenId: "ou_other", agentId: "agent-c", boundAt: T1 },
  ]);
  assert.deepEqual(next.jobs.map(row => row.id).sort(), ["job-settled", "job-started"]);
  assert.deepEqual(next.approvals.map(row => [row.id, row.state]), [["ap_0123456789abcdef01234567", "dropped"]]);
  assert.deepEqual(runtime.follow.resolveSlot("assistant"),
    { slotId: "assistant", agentId: "agent-b", displayName: "Assistant" });
  assert.deepEqual(runtime.follow.resolveBinding("assistant"), {
    bindingId: null, agentId: "agent-b", chatId: "oc_assistant", boundAt: "2026-01-01T00:01:00.000Z",
    appId, revision: 1,
  });
  const session = runtime.readF7Session();
  assert.equal(session.kind, "ready");
  if (session.kind === "ready") {
    assert.deepEqual(session.bindings.map(binding => [binding.chatId, binding.agentId]), [
      ["oc_assistant", "agent-b"], ["oc_coding", "agent-c"],
    ]);
  }

  await until(() => f.lark.requests.some(request =>
    request.method === "POST" &&
    request.data?.receive_id === "oc_assistant" && JSON.stringify(request.data).includes("This chat is now handled by “Assistant”")),
  "follow summary delivered to the original group");
  const notices = f.lark.requests.filter(request =>
    request.data?.receive_id === "oc_assistant" && JSON.stringify(request.data).includes("2 earlier tasks are unfinished"));
  assert.equal(notices.length, 1);
});

test("G5-03 stops old work from starting I/O after the swap", async t => {
  const f = await setup(t);
  const runtime = f.runtime();
  await started(runtime);

  assert.equal((await runtime.follow.apply(event())).status, "applied");
  f.clock.advance(10_000);
  assert.deepEqual(f.paseo.calls, []);
  assert.deepEqual(f.paseo.responds, []);

  await f.lark.invoke(wireCardAction({
    fb: 1, a: "ap_0123456789abcdef01234567", n: "a".repeat(32), c: "allow",
  }, { openId: owner, chatId: "oc_assistant", messageId: "om_approval" }));
  f.clock.advance(10_000);
  assert.deepEqual(f.paseo.responds, []);

  await f.lark.invoke(wireEvent({
    sender: { sender_id: { open_id: owner }, sender_type: "user" },
    message: {
      message_id: "m_after_follow", chat_id: "oc_assistant", chat_type: "group", message_type: "text",
      create_time: String(Date.parse(f.clock.now())), content: JSON.stringify({ text: "next request" }),
    },
  }));
  f.clock.advance(10_000);
  await until(() => f.paseo.calls.some(call => call.id === "agent-b"), "new message reached the new agent");
  assert.equal(f.paseo.calls.some(call => call.id === "agent-a"), false);
});

test("G5-05 keeps the persisted incumbent across a restart and rejects replays and disorder", async t => {
  const f = await setup(t, { withApproval: false });
  const first = f.runtime();
  await started(first);
  assert.equal((await first.follow.apply(event())).status, "applied");
  await first.stop();

  const second = f.runtime();
  await started(second);
  assert.deepEqual(second.follow.resolveSlot("assistant"),
    { slotId: "assistant", agentId: "agent-b", displayName: "Assistant" });
  assert.deepEqual(await second.follow.apply(event()), { status: "duplicate", slotId: "assistant", revision: 1 });

  const next = await second.follow.apply(event(
    { previousAgentId: "agent-b", newAgentId: "agent-d", revision: 2 },
    { eventId: "evt-2", receivedAt: "2026-01-01T00:02:00.000Z" },
  ));
  assert.equal(next.status, "applied");
  const persisted = await state(f.root);
  assert.deepEqual(persisted.roleFollow.slots,
    [{ slotId: "assistant", agentId: "agent-d", revision: 2, updatedAt: f.clock.now() }]);
  assert.equal(persisted.bindings[0].agentId, "agent-d");
  assert.equal(persisted.bindings[0].boundAt, "2026-01-01T00:02:00.000Z");
});

test("G5-02 archived targets are rejected without touching the binding", async t => {
  const f = await setup(t, { archivedTarget: true });
  const runtime = f.runtime();
  await started(runtime);
  assert.deepEqual(await runtime.follow.apply(event()),
    { status: "rejected", code: "AGENT_GONE", reason: "target" });
  const persisted = await state(f.root);
  assert.equal(persisted.bindings[0].agentId, "agent-a");
  assert.deepEqual(persisted.roleFollow.slots, []);
});
