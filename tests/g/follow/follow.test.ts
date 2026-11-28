import assert from "node:assert/strict";
import test from "node:test";
import type { GCapabilitiesV1 } from "../../../shared/g-common.ts";
import {
  G_FOLLOW_EVENT_TYPE,
  decideRoleFollow,
  nextBindingGeneration,
  type FollowEvent,
} from "../../../shared/g-follow.ts";
import { createFollowController } from "../../../server/follow/controller.ts";
import { en } from "../../../shared/i18n/en.ts";
import { emptyState, PluginStateSchema, type Approval, type Job, type PluginState } from "../../../shared/state.ts";

const appId = "cli_00000000000000a1";
const otherApp = "cli_00000000000000b2";
const T1 = "2026-01-01T00:00:00.000Z";
const T2 = "2026-01-01T00:01:00.000Z";
const T3 = "2026-01-01T00:02:00.000Z";

const declaration: GCapabilitiesV1 = {
  version: 1,
  appId,
  bindings: [
    { bindingId: "assistant", agentId: "agent-a", chatId: "oc_assistant", boundAt: T1, followSlotId: "assistant" },
    { bindingId: "coding", agentId: "agent-c", chatId: "oc_coding", boundAt: T1 },
  ],
  roleSlots: [
    { slotId: "assistant", agentId: "agent-a", displayName: "Assistant", allowFollow: true },
    { slotId: "fixed", agentId: "agent-c", displayName: "Fixed", allowFollow: false },
  ],
  capabilities: [],
  routes: [],
  producers: [{
    producerId: "local",
    destinations: [
      { destinationAlias: "assistant", type: "role-follow", target: { slotId: "assistant" } },
      { destinationAlias: "fixed", type: "role-follow", target: { slotId: "fixed" } },
    ],
  }],
};

function job(id: string, patch: Partial<Job> = {}): Job {
  return {
    id, chatId: "oc_assistant", agentId: "agent-a", text: "synthetic", createdAt: T1,
    dispatch: "pending", after: null, reply: null, card: null, boundAt: T1, ...patch,
  };
}

function approval(patch: Partial<Approval> = {}): Approval {
  return {
    id: "ap_0123456789abcdef01234567", jobId: "job-pending", chatId: "oc_assistant", agentId: "agent-a",
    requestId: "req-1", kind: "tool", title: "Approval", body: "",
    choices: [{ id: "allow", label: "Allow", reply: { behavior: "allow" } }],
    nonce: "a".repeat(32), state: "open", chosen: null, note: null, messageId: "om_1",
    attempts: 0, nextAt: T1, createdAt: T1, boundAt: T1, ...patch,
  };
}

function baseState(): PluginState {
  return {
    ...emptyState(),
    bindings: [
      { chatId: "oc_assistant", ownerOpenId: "ou_owner", agentId: "agent-a", boundAt: T1 },
      { chatId: "oc_coding", ownerOpenId: "ou_owner2", agentId: "agent-c", boundAt: T1 },
    ],
  };
}

function event(payload: Partial<FollowEvent["payload"]> = {}, patch: Partial<FollowEvent> = {}): FollowEvent {
  return {
    appId,
    producerId: "local",
    eventId: "evt-1",
    type: G_FOLLOW_EVENT_TYPE,
    version: 1,
    expiresAt: "2026-01-01T00:10:00.000Z",
    receivedAt: T2,
    destinationAlias: "assistant",
    payload: { slotId: "assistant", previousAgentId: "agent-a", newAgentId: "agent-b", revision: 1, ...payload },
    ...patch,
  };
}

function memoryStore(initial: PluginState, beforePublish?: () => void) {
  let state = structuredClone(initial);
  return {
    get: () => structuredClone(state),
    update: async (mutator: (draft: PluginState) => void, guard?: () => void) => {
      const draft = structuredClone(state);
      mutator(draft);
      const next = PluginStateSchema.parse(draft);
      beforePublish?.();
      guard?.();
      state = next;
      return structuredClone(state);
    },
    raw: () => structuredClone(state),
  };
}

function harness(initial: PluginState, options: {
  now?: string;
  declaration?: GCapabilitiesV1 | null;
  session?: { appId: string } | null;
  inspect?: (agentId: string) => Promise<{ archived: boolean } | null>;
  active?: boolean;
  roleOwned?: (agentId: string) => boolean;
  beforePublish?: () => void;
} = {}) {
  const store = memoryStore(initial, options.beforePublish);
  const notes: { chatId: string; text: string; key: string }[] = [];
  const clock = { now: () => options.now ?? T2 };
  const controller = createFollowController({
    store,
    clock,
    texts: () => en,
    declaration: () => options.declaration === undefined ? declaration : options.declaration,
    session: () => options.session === undefined ? { appId } : options.session,
    roleOwned: options.roleOwned,
    inspect: options.inspect ?? (async () => ({ archived: false })),
    notify: (chatId, text, key) => notes.push({ chatId, text, key }),
    isActive: () => options.active ?? true,
  });
  return { controller, notes, store };
}

test("G5-01 applies an authorized increasing follow and advances the binding generation", async () => {
  const initial = baseState();
  initial.jobs = [job("job-settled", { dispatch: "sent", reply: {
    text: "done", state: "sent", attempts: 0, cardsSent: 1, nextAt: T1, code: null, messageId: "om_done", outcome: "reply",
  } })];
  const f = harness(initial);
  const outcome = await f.controller.apply(event());

  assert.deepEqual(outcome, {
    status: "applied", slotId: "assistant", previousAgentId: "agent-a", newAgentId: "agent-b",
    revision: 1, generation: T2, bindings: 1, legacyJobs: 0, notification: true,
  });
  const state = f.store.raw();
  assert.deepEqual(state.roleFollow.slots, [{ slotId: "assistant", agentId: "agent-b", revision: 1, updatedAt: T2 }]);
  assert.deepEqual(state.bindings, [
    { chatId: "oc_assistant", ownerOpenId: "ou_owner", agentId: "agent-b", boundAt: T2 },
    { chatId: "oc_coding", ownerOpenId: "ou_owner2", agentId: "agent-c", boundAt: T1 },
  ]);
  assert.deepEqual(state.jobs.map(row => row.id), ["job-settled"]);
  assert.deepEqual(f.notes, [{
    chatId: "oc_assistant", key: "follow:local:evt-1:oc_assistant",
    text: "This chat is now handled by “Assistant”. 0 earlier tasks are unfinished; check Paseo.",
  }]);
  assert.deepEqual(f.controller.resolveSlot("assistant"),
    { slotId: "assistant", agentId: "agent-b", displayName: "Assistant" });
  assert.deepEqual(f.controller.resolveBinding("assistant"),
    { bindingId: null, agentId: "agent-b", chatId: "oc_assistant", boundAt: T2, appId, revision: 1 });
});

test("G5-01e updates a following slot without a bound chat and sends no summary", async () => {
  const initial = baseState();
  initial.bindings = initial.bindings.filter(entry => entry.chatId !== "oc_assistant");
  const f = harness(initial);
  const outcome = await f.controller.apply(event());
  assert.deepEqual(outcome, {
    status: "applied", slotId: "assistant", previousAgentId: "agent-a", newAgentId: "agent-b",
    revision: 1, generation: T2, bindings: 0, legacyJobs: 0, notification: false,
  });
  assert.deepEqual(f.store.raw().roleFollow.slots,
    [{ slotId: "assistant", agentId: "agent-b", revision: 1, updatedAt: T2 }]);
  assert.deepEqual(f.store.raw().bindings, [{ chatId: "oc_coding", ownerOpenId: "ou_owner2", agentId: "agent-c", boundAt: T1 }]);
  assert.deepEqual(f.notes, []);
});

test("G5-01b keeps the generation strictly increasing when the event timestamp does not advance", async () => {
  const f = harness(baseState(), { now: T1 });
  const outcome = await f.controller.apply(event({}, { receivedAt: T1 }));
  assert.equal(outcome.status, "applied");
  assert.equal(f.store.raw().bindings[0].boundAt, "2026-01-01T00:00:00.001Z");
  assert.equal(nextBindingGeneration(T1, T1), "2026-01-01T00:00:00.001Z");
  assert.equal(nextBindingGeneration(T1, T2), T2);
});

test("G5-01c leaves every binding outside the followed slot untouched", async () => {
  const f = harness(baseState());
  assert.equal((await f.controller.apply(event())).status, "applied");
  assert.deepEqual(f.store.raw().bindings[1],
    { chatId: "oc_coding", ownerOpenId: "ou_owner2", agentId: "agent-c", boundAt: T1 });
});

test("G5-01d target already bound to another group rejects the whole event without side effects", async () => {
  const initial = baseState();
  initial.bindings.push({ chatId: "oc_elsewhere", ownerOpenId: "ou_3", agentId: "agent-b", boundAt: T1 });
  const f = harness(initial);
  const outcome = await f.controller.apply(event());
  assert.deepEqual(outcome, { status: "rejected", code: "G_REQUEST_CONFLICT", reason: "occupied" });
  assert.deepEqual(f.store.raw(), PluginStateSchema.parse(initial));
  assert.deepEqual(f.notes, []);
});

test("G5-02a rejects an expired event at the exact boundary with no side effect", async () => {
  for (const now of ["2026-01-01T00:10:00.000Z", "2026-01-01T00:10:00.001Z"]) {
    const f = harness(baseState(), { now });
    const outcome = await f.controller.apply(event());
    assert.deepEqual(outcome, { status: "rejected", code: "G_INVALID_DATA", reason: "expired" });
    assert.deepEqual(f.store.raw(), baseState());
    assert.deepEqual(f.notes, []);
  }
  const before = harness(baseState(), { now: "2026-01-01T00:09:59.999Z" });
  assert.equal((await before.controller.apply(event())).status, "applied");
});

test("G5-02b rejects a rollback revision and a same-revision different target", async () => {
  const initial = baseState();
  initial.roleFollow.slots = [{ slotId: "assistant", agentId: "agent-b", revision: 2, updatedAt: T1 }];
  initial.bindings[0].agentId = "agent-b";
  const rollback = harness(initial);
  assert.deepEqual(await rollback.controller.apply(event({ previousAgentId: "agent-b", newAgentId: "agent-a", revision: 1 })),
    { status: "rejected", code: "G_REQUEST_CONFLICT", reason: "rollback" });
  assert.deepEqual(rollback.store.raw(), PluginStateSchema.parse(initial));

  const conflict = harness(initial);
  assert.deepEqual(await conflict.controller.apply(event({ previousAgentId: "agent-b", newAgentId: "agent-c", revision: 2 })),
    { status: "rejected", code: "G_REQUEST_CONFLICT", reason: "conflict" });
  assert.deepEqual(conflict.store.raw(), PluginStateSchema.parse(initial));
});

test("G5-02c rejects a previous-agent mismatch", async () => {
  const f = harness(baseState());
  assert.deepEqual(await f.controller.apply(event({ previousAgentId: "agent-x" })),
    { status: "rejected", code: "G_REQUEST_CONFLICT", reason: "previous" });
  assert.deepEqual(f.store.raw(), baseState());
});

test("G5-02d rejects unauthorized, unknown and disabled slots", async () => {
  const disabled = harness(baseState());
  assert.deepEqual(await disabled.controller.apply(event({ slotId: "fixed", previousAgentId: "agent-c" }, { destinationAlias: "fixed" })),
    { status: "rejected", code: "G_NOT_AUTHORIZED", reason: "follow_disabled" });

  const unknown = harness(baseState());
  assert.deepEqual(await unknown.controller.apply(event({ slotId: "missing" })),
    { status: "rejected", code: "G_NOT_AUTHORIZED", reason: "unknown_slot" });

  const wrongProducer = harness(baseState());
  assert.deepEqual(await wrongProducer.controller.apply(event({}, { producerId: "other" })),
    { status: "rejected", code: "G_NOT_AUTHORIZED", reason: "producer" });

  const wrongDestination = harness(baseState());
  assert.deepEqual(await wrongDestination.controller.apply(event({}, { destinationAlias: "fixed" })),
    { status: "rejected", code: "G_NOT_AUTHORIZED", reason: "producer" });
});

test("G5-02e rejects a different app and an unsupported event version", async () => {
  const wrongApp = harness(baseState());
  assert.deepEqual(await wrongApp.controller.apply(event({}, { appId: otherApp })),
    { status: "rejected", code: "G_NOT_AUTHORIZED", reason: "app" });

  const wrongVersion = harness(baseState());
  assert.deepEqual(await wrongVersion.controller.apply(event({}, { version: 2 })),
    { status: "rejected", code: "G_INVALID_DATA", reason: "version" });

  const noDeclaration = harness(baseState(), { declaration: null });
  assert.deepEqual(await noDeclaration.controller.apply(event()),
    { status: "rejected", code: "G_NOT_AUTHORIZED", reason: "not_loaded" });

  const inactive = harness(baseState(), { active: false });
  assert.deepEqual(await inactive.controller.apply(event()),
    { status: "rejected", code: "STOPPED", reason: "stopped" });
});

test("G5-02f rejects missing and archived targets without touching state", async () => {
  for (const inspect of [async () => null, async () => ({ archived: true })]) {
    const f = harness(baseState(), { inspect });
    assert.deepEqual(await f.controller.apply(event()),
      { status: "rejected", code: "AGENT_GONE", reason: "target" });
    assert.deepEqual(f.store.raw(), baseState());
    assert.deepEqual(f.notes, []);
  }
});

test("G5-02g contains non-Error throws from the target check and store failures", async () => {
  const thrown = harness(baseState(), { inspect: async () => { throw "synthetic"; } });
  assert.deepEqual(await thrown.controller.apply(event()),
    { status: "rejected", code: "PASEO_UNAVAILABLE", reason: "unavailable" });
  assert.deepEqual(thrown.store.raw(), baseState());

  const initial = baseState();
  const store = memoryStore(initial);
  const controller = createFollowController({
    store, clock: { now: () => T2 }, texts: () => en, declaration: () => declaration,
    session: () => ({ appId }), inspect: async () => ({ archived: false }), notify: () => {},
    isActive: () => true,
  });
  const original = store.update;
  store.update = async () => { throw new Error("disk full"); };
  assert.deepEqual(await controller.apply(event()),
    { status: "rejected", code: "INTERNAL", reason: "state" });
  store.update = original;
  assert.deepEqual(store.raw(), initial);
});

test("G5-02h prefers the earlier authorization failure when several checks fail", async () => {
  const f = harness(baseState());
  const outcome = await f.controller.apply(event(
    { slotId: "missing", previousAgentId: "agent-x", revision: 0 },
    { expiresAt: "2025-01-01T00:00:00.000Z", appId: otherApp },
  ));
  assert.deepEqual(outcome, { status: "rejected", code: "G_NOT_AUTHORIZED", reason: "app" });
});

test("G5-03 removes unstarted jobs and drops active approvals for the previous generation", async () => {
  const initial = baseState();
  initial.jobs = [
    job("job-pending"),
    job("job-sending", { dispatch: "sending", after: { epoch: "e", seq: 1 } }),
    job("job-started", { dispatch: "sent", after: { epoch: "e", seq: 2 } }),
    job("job-other", { chatId: "oc_coding", agentId: "agent-c" }),
  ];
  initial.approvals = [approval(), approval({ id: "ap_answered", state: "answered" })];
  const f = harness(initial);
  const outcome = await f.controller.apply(event());
  assert.equal(outcome.status, "applied");
  assert.equal(outcome.status === "applied" ? outcome.legacyJobs : -1, 3);
  const state = f.store.raw();
  assert.deepEqual(state.jobs.map(row => row.id), ["job-started", "job-other"]);
  assert.deepEqual(state.approvals.map(row => [row.id, row.state]), [["ap_0123456789abcdef01234567", "dropped"], ["ap_answered", "answered"]]);
});

test("G5-03b removes an unstarted attachment job before its upload phase", async () => {
  const initial = baseState();
  initial.jobs = [job("job-media", { text: "[synthetic attachment]" })];
  const f = harness(initial);
  const outcome = await f.controller.apply(event());
  assert.equal(outcome.status, "applied");
  assert.deepEqual(f.store.raw().jobs, []);
});

test("G5-04 counts started and pending residue accurately and bounds the summary", async () => {
  const initial = baseState();
  const jobs: Job[] = [];
  for (let index = 0; index < 200; index++) {
    jobs.push(job(`job-${index}`, index % 2 === 0 ? {} : { dispatch: "sent", after: { epoch: "e", seq: index + 1 } }));
  }
  initial.jobs = jobs;
  const f = harness(initial);
  const outcome = await f.controller.apply(event());
  assert.equal(outcome.status, "applied");
  assert.equal(outcome.status === "applied" ? outcome.legacyJobs : -1, 200);
  assert.equal(f.notes.length, 1);
  assert.match(f.notes[0].text, /200 earlier tasks are unfinished; check Paseo\.$/);
  assert.equal(f.store.raw().jobs.length, 100);
});

test("G5-05 treats a repeated event as an idempotent duplicate and accepts the next revision", async () => {
  const f = harness(baseState());
  assert.equal((await f.controller.apply(event())).status, "applied");
  assert.deepEqual(await f.controller.apply(event()), { status: "duplicate", slotId: "assistant", revision: 1 });
  assert.equal(f.notes.length, 1);

  const next = await f.controller.apply(event(
    { previousAgentId: "agent-b", newAgentId: "agent-d", revision: 2 },
    { eventId: "evt-2", receivedAt: T3 },
  ));
  assert.equal(next.status, "applied");
  assert.deepEqual(f.store.raw().roleFollow.slots,
    [{ slotId: "assistant", agentId: "agent-d", revision: 2, updatedAt: T2 }]);
  assert.equal(f.store.raw().bindings[0].agentId, "agent-d");
  assert.equal(f.notes.length, 2);
});

test("G5-05b rejects an out-of-order event after a later revision and keeps the later result", async () => {
  const initial = baseState();
  initial.roleFollow.slots = [{ slotId: "assistant", agentId: "agent-z", revision: 3, updatedAt: T1 }];
  initial.bindings[0].agentId = "agent-z";
  const f = harness(initial);
  assert.deepEqual(await f.controller.apply(event({ previousAgentId: "agent-z", newAgentId: "agent-d", revision: 2 })),
    { status: "rejected", code: "G_REQUEST_CONFLICT", reason: "rollback" });
  assert.deepEqual(f.store.raw(), PluginStateSchema.parse(initial));
});

test("G5-05c rejects the same event ID with different content", async () => {
  const f = harness(baseState());
  assert.equal((await f.controller.apply(event())).status, "applied");
  assert.deepEqual(await f.controller.apply(event({ newAgentId: "agent-z" }, { eventId: "evt-1" })),
    { status: "rejected", code: "G_INVALID_DATA", reason: "duplicate_event_conflict" });
});

test("G5-06 exposes the same effective incumbent to the slot source and the binding resolver", async () => {
  const f = harness(baseState());
  await f.controller.apply(event());
  assert.deepEqual(f.controller.resolveSlot("assistant"),
    { slotId: "assistant", agentId: "agent-b", displayName: "Assistant" });
  assert.deepEqual(f.controller.resolveSlot("fixed"),
    { slotId: "fixed", agentId: "agent-c", displayName: "Fixed" });
  assert.equal(f.controller.resolveSlot("missing"), null);
  assert.equal(f.controller.resolveBinding("fixed"), null);
  assert.deepEqual(f.controller.resolveBinding("assistant"), {
    bindingId: null, agentId: "agent-b", chatId: "oc_assistant", boundAt: T2, appId, revision: 1,
  });
});

test("G5-06b ignores a persisted effective slot that is no longer declared", async () => {
  const initial = baseState();
  initial.roleFollow.slots = [{ slotId: "retired", agentId: "agent-z", revision: 4, updatedAt: T1 }];
  const f = harness(initial);
  assert.equal(f.controller.resolveSlot("retired"), null);
});

test("G5-06c rejects a same-agent event as invalid data", async () => {
  const f = harness(baseState());
  assert.deepEqual(await f.controller.apply(event({ newAgentId: "agent-a" })),
    { status: "rejected", code: "G_INVALID_DATA", reason: "same_agent" });
});

test("G5 legacy state without roleFollow or job generation still loads and applies", async () => {
  const legacy = {
    ...baseState(),
    jobs: [{ ...job("job-legacy"), boundAt: undefined }],
  } as unknown as PluginState;
  legacy.roleFollow = undefined;
  assert.equal(PluginStateSchema.parse(legacy).roleFollow, undefined);
  const f = harness(legacy);
  assert.equal((await f.controller.apply(event())).status, "applied");
  assert.equal(f.store.raw().bindings[0].agentId, "agent-b");
});

test("G5-08 pure decision does not mutate the input state", () => {
  const initial = PluginStateSchema.parse(baseState());
  const snapshot = structuredClone(initial);
  const decision = decideRoleFollow({ declaration, state: initial, appId, now: T2, event: event() });
  assert.equal(decision.kind, "apply");
  assert.deepEqual(initial, snapshot);
});


test("M5c follow rejects an already role-owned target without state changes", async () => {
  let inspections = 0;
  const h = harness(baseState(), { roleOwned: id => id === "agent-b", inspect: async () => { inspections++; return { archived: false }; } });
  const before = h.store.raw();
  assert.deepEqual(await h.controller.apply(event()), { status: "rejected", code: "G_NOT_AUTHORIZED", reason: "ROLE_OWNED" });
  assert.equal(inspections, 0);
  assert.deepEqual(h.store.raw(), before);
  assert.equal(h.notes.length, 0);
});

test("M5c follow rejects when target becomes role-owned during inspection", async () => {
  let occupied = false;
  const h = harness(baseState(), {
    roleOwned: id => id === "agent-b" && occupied,
    inspect: async () => { occupied = true; return { archived: false }; },
  });
  const before = h.store.raw();
  assert.deepEqual(await h.controller.apply(event()), { status: "rejected", code: "G_NOT_AUTHORIZED", reason: "ROLE_OWNED" });
  assert.deepEqual(h.store.raw(), before);
  assert.equal(h.notes.length, 0);
});


test("M5c follow rejects ownership acquired at publication", async () => {
  let occupied = false;
  const h = harness(baseState(), {
    roleOwned: id => id === "agent-b" && occupied,
    beforePublish: () => { occupied = true; },
  });
  const before = h.store.raw();
  assert.deepEqual(await h.controller.apply(event()), { status: "rejected", code: "G_NOT_AUTHORIZED", reason: "ROLE_OWNED" });
  assert.deepEqual(h.store.raw(), before);
  assert.equal(h.notes.length, 0);
});
