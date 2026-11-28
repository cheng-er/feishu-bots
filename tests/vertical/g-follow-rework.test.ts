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
import { emptyState, type Approval, type Job, type PluginState } from "../../shared/state.ts";
import { preferences } from "../../shared/settings.ts";
import { FakeClock } from "../fakes/fake-clock.ts";
import { FakeLarkHttp } from "../fakes/fake-lark-http.ts";
import { wireCardAction, wireEvent } from "../fakes/fake-lark.ts";
import { FakePaseo } from "../fakes/fake-paseo.ts";
import { FakeSettings } from "../fakes/fake-settings.ts";

const appId = "cli_00000000000000a1";
const owner = "ou_example_owner";
const T1 = "2026-01-01T00:00:00.000Z";

const declaration: GCapabilitiesV1 = {
  version: 1, appId,
  bindings: [
    { bindingId: "assistant", agentId: "agent-a", chatId: "oc_assistant", boundAt: T1, followSlotId: "assistant" },
    { bindingId: "coding", agentId: "agent-c", chatId: "oc_coding", boundAt: T1 },
  ],
  roleSlots: [
    { slotId: "assistant", agentId: "agent-a", displayName: "Assistant", allowFollow: true },
    { slotId: "coding", agentId: "agent-c", displayName: "Coding", allowFollow: false },
  ],
  capabilities: [], routes: [],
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
  for (let index = 0; index < 400; index++) {
    if (await condition()) return;
    await delay(10);
  }
  assert.fail(label);
}

type Runtime = ReturnType<typeof createRuntime>;

async function setup(t: TestContext, options: {
  archivedTarget?: boolean;
  withApproval?: boolean;
  seed?: (state: PluginState) => void;
} = {}) {
  const home = await mkdtemp(join(tmpdir(), "feishu-g5-rework-"));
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
    ],
    approvals: options.withApproval === false ? [] : [oldApproval()],
  };
  options.seed?.(initial);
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
      try { await created.stop(); } catch { /* already stopped */ }
    }
    await rm(home, { recursive: true, force: true });
  });
  return { runtime, lark, paseo, clock, root };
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

test("R13 an old generation reply is not posted after follow and unbind", async t => {
  const f = await setup(t, { withApproval: false });
  f.paseo.finalReply = async () => ({ kind: "reply", text: "synthetic old binding reply" });
  const runtime = f.runtime();
  await started(runtime);
  assert.equal((await runtime.follow.apply(event())).status, "applied");
  assert.deepEqual(await runtime.pairing.remove("oc_assistant"), { removed: true });
  f.clock.advance(10_000);
  for (let index = 0; index < 50; index++) {
    await delay(10);
    f.clock.advance(1000);
  }
  assert.equal(f.lark.requests.some(request =>
    request.method === "POST" && JSON.stringify(request.data).includes("synthetic old binding reply")), false);
  const row = (await state(f.root)).jobs.find(job => job.id === "job-started");
  assert.equal(row?.legacyResult, "accepted");
  assert.ok(row?.after);
});

test("R10 an old generation job cannot create or post a new approval", async t => {
  const f = await setup(t, { withApproval: false });
  f.paseo.finalReply = async () => ({ kind: "attention", reason: "permission" });
  f.paseo.permissions = async () => [
    { requestId: "r-new-old", kind: "tool", title: "Synthetic permission", body: "fixture" },
  ] as never;
  const runtime = f.runtime();
  await started(runtime);
  assert.equal((await runtime.follow.apply(event())).status, "applied");
  for (let index = 0; index < 30; index++) {
    f.clock.advance(1000);
    await delay(10);
  }
  const persisted = await state(f.root);
  assert.equal(persisted.approvals.some(row => row.requestId === "r-new-old"), false);
  assert.equal(f.lark.requests.some(request =>
    request.method === "POST" && JSON.stringify(request.data).includes("r-new-old")), false);
});

test("R14 A to B to A does not reopen a legacy approval for the old agent", async t => {
  const f = await setup(t, {
    withApproval: false,
    seed(state) {
      const job = state.jobs.find(row => row.id === "job-started")!;
      delete job.boundAt;
      state.jobs = state.jobs.filter(row => row.id !== "job-pending");
    },
  });
  f.paseo.finalReply = async () => ({ kind: "attention", reason: "permission" });
  f.paseo.permissions = async () => [
    { requestId: "r-legacy", kind: "tool", title: "Synthetic permission", body: "fixture" },
  ] as never;
  const responds: string[] = [];
  f.paseo.respondPermission = async (agentId, requestId) => {
    responds.push(agentId + ":" + requestId);
    return { kind: "resolved" } as never;
  };
  const runtime = f.runtime();
  await started(runtime);
  assert.equal((await runtime.follow.apply(event())).status, "applied");
  for (let index = 0; index < 20; index++) {
    f.clock.advance(20);
    await delay(10);
  }
  const open = (await state(f.root)).approvals.find(row => row.requestId === "r-legacy");
  if (open?.state === "open" && open.messageId) {
    assert.equal((await runtime.follow.apply(event(
      { previousAgentId: "agent-b", newAgentId: "agent-a", revision: 2 }, { eventId: "evt-2" },
    ))).status, "applied");
    await f.lark.invoke(wireCardAction(
      { fb: 1, a: open.id, n: open.nonce, c: open.choices[0].id },
      { openId: owner, chatId: "oc_assistant", messageId: open.messageId },
    ));
  }
  await delay(50);
  assert.deepEqual(responds, []);
});

test("R09 a send that is already in flight is retained for reconciliation", async t => {
  const f = await setup(t, {
    withApproval: false,
    seed(state) { state.jobs = state.jobs.filter(row => row.id === "job-pending"); },
  });
  const entered = Promise.withResolvers<void>();
  const receipt = Promise.withResolvers<"accepted">();
  f.paseo.send = async (id, _text, key) => {
    if (id === "agent-a" && key === "job-pending") {
      entered.resolve();
      return receipt.promise;
    }
    return "accepted";
  };
  const runtime = f.runtime();
  await started(runtime);
  f.clock.advance(0);
  await Promise.race([entered.promise, delay(2000).then(() => assert.fail("send not entered"))]);
  const outcome = await runtime.follow.apply(event());
  assert.equal(outcome.status, "applied");
  receipt.resolve("accepted");
  for (let index = 0; index < 40; index++) {
    f.clock.advance(1000);
    await delay(10);
  }
  const row = (await state(f.root)).jobs.find(job => job.id === "job-pending");
  assert.ok(row, "in-flight old job row must survive for reconciliation");
  assert.equal(row?.legacyResult, "accepted");
  assert.ok(row?.after, "frozen cursor must survive the swap");
  assert.equal(row?.id, "job-pending");
  assert.equal(f.lark.requests.some(request =>
    request.method === "POST" && JSON.stringify(request.data).includes("job-pending")), false);
});

test("R12 a pending job does not call tail after the binding changes during snapshot", async t => {
  const f = await setup(t, {
    withApproval: false,
    seed(state) { state.jobs = state.jobs.filter(row => row.id === "job-pending"); },
  });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<{ archived: boolean; busy: boolean }>();
  const original = f.paseo.snapshot;
  const tails: string[] = [];
  f.paseo.snapshot = async (id, signal) => {
    if (id === "agent-a") {
      entered.resolve();
      return release.promise;
    }
    return original(id, signal);
  };
  f.paseo.tail = async id => { tails.push(id); return { epoch: "e", seq: 1 }; };
  const runtime = f.runtime();
  await started(runtime);
  f.clock.advance(0);
  await Promise.race([entered.promise, delay(2000).then(() => assert.fail("snapshot not entered"))]);
  assert.equal((await runtime.follow.apply(event())).status, "applied");
  release.resolve({ archived: false, busy: false });
  for (let index = 0; index < 30; index++) {
    f.clock.advance(1000);
    await delay(10);
  }
  assert.deepEqual(tails, []);
});

test("R11 the same runtime instance can follow a second generation after stop and start", async t => {
  const f = await setup(t, { withApproval: false });
  const runtime = f.runtime();
  await started(runtime);
  assert.equal((await runtime.follow.apply(event())).status, "applied");
  await runtime.stop();
  await started(runtime);
  const outcome = await runtime.follow.apply(event(
    { previousAgentId: "agent-b", newAgentId: "agent-d", revision: 2 }, { eventId: "evt-2" },
  ));
  assert.equal(outcome.status, "applied");
  assert.equal((await state(f.root)).bindings[0].agentId, "agent-d");
});

test("R09b the runtime exposes a per-binding guard for G1 attachment steps", async t => {
  const f = await setup(t, { withApproval: false });
  const runtime = f.runtime();
  await started(runtime);
  assert.equal(runtime.follow.isCurrentBinding({
    chatId: "oc_assistant", ownerOpenId: owner, agentId: "agent-a", boundAt: T1,
  } as never), true);
  assert.equal((await runtime.follow.apply(event())).status, "applied");
  assert.equal(runtime.follow.isCurrentBinding({
    chatId: "oc_assistant", ownerOpenId: owner, agentId: "agent-a", boundAt: T1,
  } as never), false);
  assert.equal(runtime.follow.isCurrentBinding({
    chatId: "oc_assistant", ownerOpenId: owner, agentId: "agent-b", boundAt: "2026-01-01T00:01:00.000Z",
  } as never), true);
});

test("R17 an uncertain summary POST is not repeated with the same UUID", async t => {
  const f = await setup(t, { withApproval: false });
  f.paseo.finalReply = async () => ({ kind: "reply", text: "noop" });
  let summaryPosts = 0;
  f.lark.send = request => {
    if (JSON.stringify(request.data).includes("handled by “Assistant”")) {
      summaryPosts++;
      throw new Error("synthetic network failure");
    }
    return { body: { code: 0, data: { message_id: "om_other" } } };
  };
  const runtime = f.runtime();
  await started(runtime);
  const outcome = await runtime.follow.apply(event());
  assert.equal(outcome.status, "applied");
  for (let index = 0; index < 20; index++) {
    f.clock.advance(60_000);
    await delay(10);
  }
  assert.equal(summaryPosts, 1);
});
