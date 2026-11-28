import assert from "node:assert/strict";
import test from "node:test";
import { GCapabilitiesV1Schema, type GCapabilitiesV1 } from "../../../shared/g-common.ts";
import {
  G_FOLLOW_EVENT_TYPE,
  GRoleFollowPayloadSchema,
  type FollowEvent,
} from "../../../shared/g-follow.ts";
import { createFollowController } from "../../../server/follow/controller.ts";
import { en } from "../../../shared/i18n/en.ts";
import { emptyState, PluginStateSchema, type PluginState } from "../../../shared/state.ts";

const appId = "cli_00000000000000a1";
const otherApp = "cli_00000000000000b2";
const T1 = "2026-01-01T00:00:00.000Z";
const T2 = "2026-01-01T00:01:00.000Z";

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

function baseState(): PluginState {
  return {
    ...emptyState(),
    bindings: [
      { chatId: "oc_assistant", ownerOpenId: "ou_owner", agentId: "agent-a", boundAt: T1 },
      { chatId: "oc_coding", ownerOpenId: "ou_other", agentId: "agent-c", boundAt: T1 },
    ],
  };
}

function event(payload: Partial<FollowEvent["payload"]> = {}, patch: Partial<FollowEvent> = {}): FollowEvent {
  return {
    appId, producerId: "local", eventId: "evt-1", type: G_FOLLOW_EVENT_TYPE, version: 1,
    expiresAt: "2026-01-01T00:10:00.000Z", receivedAt: T2, destinationAlias: "assistant",
    payload: { slotId: "assistant", previousAgentId: "agent-a", newAgentId: "agent-b", revision: 1, ...payload },
    ...patch,
  };
}

function memoryStore(initial: PluginState) {
  let state = structuredClone(initial);
  return {
    get: () => structuredClone(state),
    update: async (mutator: (draft: PluginState) => void) => {
      const draft = structuredClone(state);
      mutator(draft);
      state = PluginStateSchema.parse(draft);
      return structuredClone(state);
    },
    raw: () => structuredClone(state),
  };
}

function harness(initial: PluginState, options: {
  now?: string;
  declaration?: GCapabilitiesV1 | null;
  session?: { appId: string; check?: () => "STOPPED" | null } | null;
  inspect?: (agentId: string) => Promise<{ archived: boolean } | null>;
  active?: boolean;
} = {}) {
  const store = memoryStore(initial);
  const notes: { chatId: string; text: string; key: string }[] = [];
  const blocked: { chatId: string; text: string; key: string }[] = [];
  const controller = createFollowController({
    store,
    clock: { now: () => options.now ?? T2 },
    texts: () => en,
    declaration: () => options.declaration === undefined ? declaration : options.declaration,
    session: () => options.session === undefined ? { appId } : options.session,
    inspect: options.inspect ?? (async () => ({ archived: false })),
    notify: (chatId, text, key) => notes.push({ chatId, text, key }),
    notifyBlocked: (chatId, text, key) => blocked.push({ chatId, text, key }),
    isActive: () => options.active ?? true,
  });
  return { controller, notes, blocked, store };
}

test("R02 rebind with a new owner and generation is not covered by the old declaration", async () => {
  const initial = baseState();
  Object.assign(initial.bindings[0], { boundAt: T2, ownerOpenId: "ou_new_owner" });
  const f = harness(initial);
  assert.deepEqual(await f.controller.apply(event()),
    { status: "rejected", code: "G_REQUEST_CONFLICT", reason: "binding" });
  assert.equal(f.store.raw().bindings[0].agentId, "agent-a");
  assert.deepEqual(f.notes, []);
});

test("R03 revoked declaration and a changed App ignore the old effective incumbent", async () => {
  const f = harness(baseState());
  assert.equal((await f.controller.apply(event())).status, "applied");
  const saved = f.store.raw();

  const revoked = structuredClone(declaration);
  revoked.roleSlots[0].allowFollow = false;
  revoked.bindings[0] = { bindingId: "assistant", chatId: "oc_assistant", agentId: "agent-a", boundAt: T1 };
  revoked.producers = [];
  assert.equal(GCapabilitiesV1Schema.safeParse(revoked).success, true);
  const disabled = harness(saved, { declaration: revoked });
  assert.deepEqual(disabled.controller.resolveSlot("assistant"),
    { slotId: "assistant", agentId: "agent-a", displayName: "Assistant" });

  const changed = { ...declaration, appId: otherApp };
  const switched = harness(saved, { declaration: changed, session: { appId: otherApp } });
  assert.deepEqual(switched.controller.resolveSlot("assistant"),
    { slotId: "assistant", agentId: "agent-a", displayName: "Assistant" });
  const outcome = await switched.controller.apply(event(
    { previousAgentId: "agent-b", newAgentId: "agent-d" }, { appId: otherApp },
  ));
  assert.notEqual(outcome.status, "duplicate");
});

test("R03 same event ID with a different previous agent is a conflict, not a duplicate", async () => {
  const f = harness(baseState());
  assert.equal((await f.controller.apply(event())).status, "applied");
  assert.deepEqual(await f.controller.apply(event({ previousAgentId: "different-a" })),
    { status: "rejected", code: "G_INVALID_DATA", reason: "duplicate_event_conflict" });
});

test("R05 G6 session.check runs before inspection, transaction and notification", async () => {
  for (const phase of ["before-inspect", "after-inspect", "before-mutator", "after-commit"] as const) {
    let active = phase !== "before-inspect";
    let checks = 0;
    const f = harness(baseState(), {
      session: { appId, check: () => { checks++; return active ? null : "STOPPED"; } },
      inspect: async () => {
        if (phase === "after-inspect") active = false;
        return { archived: false };
      },
    });
    const original = f.store.update;
    f.store.update = async mutator => {
      if (phase === "before-mutator") active = false;
      const result = await original(mutator);
      if (phase === "after-commit") active = false;
      return result;
    };
    const outcome = await f.controller.apply(event());
    if (phase === "after-commit") {
      assert.equal(outcome.status, "applied");
      assert.equal(f.notes.length, 0);
    } else {
      assert.equal(outcome.status, "rejected");
      assert.equal(f.store.raw().bindings[0].agentId, "agent-a");
    }
    assert.ok(checks > 0, phase + " must call session.check");
  }
});

test("R06 the G6 consumer reports retry and never throws on a stopped session or bad target", async () => {
  let checks = 0;
  const f = harness(baseState());
  const outcome = await f.controller.consumer.consume({
    ...event(), target: { kind: "slot", slotId: "assistant" }, binding: null,
    session: { appId, generation: 2, check: () => { checks++; return "STOPPED"; } },
  } as never);
  assert.equal(checks, 1);
  assert.equal(outcome, "retry");
  assert.equal(f.store.raw().bindings[0].agentId, "agent-a");

  const unavailable = harness(baseState(), { inspect: async () => { throw undefined; } });
  assert.equal(await unavailable.controller.consumer.consume({
    ...event(), target: { kind: "slot", slotId: "assistant" }, binding: null,
    session: { appId, generation: 1, check: () => null },
  } as never), "retry");
  assert.equal(unavailable.store.raw().bindings[0].agentId, "agent-a");

  const invalid = harness(baseState());
  assert.equal(await invalid.controller.consumer.consume({
    ...event(), payload: null, target: { kind: "slot", slotId: "assistant" }, binding: null,
    session: { appId, generation: 1, check: () => null },
  } as never), "settled");
  assert.equal(invalid.store.raw().bindings[0].agentId, "agent-a");
});

test("R01 invalid payloads and unsafe identifiers are rejected without throwing", async () => {
  const f = harness(baseState());
  assert.deepEqual(await f.controller.apply({ ...event(), payload: null } as never),
    { status: "rejected", code: "G_INVALID_DATA", reason: "payload" });
  for (const value of ["\u200b", "\u2028", "\ud800", "a".repeat(129), ""]) {
    const outcome = await f.controller.apply(event({ newAgentId: value }));
    assert.equal(outcome.status, "rejected", JSON.stringify(value));
  }
  for (const revision of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Infinity, NaN]) {
    assert.equal((await f.controller.apply(event({ revision }))).status, "rejected");
  }
  assert.equal(GRoleFollowPayloadSchema.safeParse({ ...event().payload, newAgentId: "\u200b" }).success, false);
  assert.equal(f.store.raw().bindings[0].agentId, "agent-a");
});

test("R07 invalid and maximum legacy dates produce a closed rejection instead of a throw", async () => {
  for (const boundAt of ["invalid-date", "+275760-09-13T00:00:00.000Z"]) {
    const initial = baseState();
    initial.bindings[0].boundAt = boundAt;
    assert.equal(PluginStateSchema.safeParse(initial).success, true);
    const f = harness(initial);
    const outcome = await f.controller.apply(event());
    assert.deepEqual(outcome, { status: "rejected", code: "G_INVALID_DATA", reason: "state" });
    assert.deepEqual(f.notes, []);
  }
});

test("R08 summary substitution keeps display-name dollars and placeholders literal", async () => {
  const changed = structuredClone(declaration);
  changed.roleSlots[0].displayName = "$& {{count}}";
  const f = harness(baseState(), { declaration: changed });
  assert.equal((await f.controller.apply(event())).status, "applied");
  assert.equal(f.notes[0].text,
    // P022 返工 1：通知卡是 markdown，名字先转义（& 写成 &#38;，飞书显示仍是 $&），$& 和 {{count}} 都不被替换
    "This chat is now handled by “$&#38; {{count}}”. 0 earlier tasks are unfinished; check Paseo.");
});

test("R15 a failed summary is persisted and delivered on the next replay", async () => {
  const initial = baseState();
  let delivered = 0;
  const store = memoryStore(initial);
  const build = (fail: boolean) => createFollowController({
    store,
    clock: { now: () => T2 },
    texts: () => en,
    declaration: () => declaration,
    session: () => ({ appId }),
    inspect: async () => ({ archived: false }),
    notify: () => { if (fail) throw null; delivered++; },
    isActive: () => true,
  });
  const first = await build(true).apply(event());
  assert.equal(first.status, "applied");
  assert.equal(first.notification, false);
  const replay = await build(false).apply(event());
  assert.equal(replay.status, "duplicate");
  assert.equal(delivered, 1);
});

test("R13b an authorized target failure shows the blocked prompt to the resolved group", async () => {
  const f = harness(baseState(), { inspect: async () => ({ archived: true }) });
  const outcome = await f.controller.consumer.consume({
    ...event(), target: { kind: "slot", slotId: "assistant" },
    binding: { bindingId: null, agentId: "agent-a", chatId: "oc_assistant", boundAt: T1 },
    session: { appId, generation: 1, check: () => null },
  } as never);
  assert.equal(outcome, "settled");
  assert.deepEqual(f.blocked, [{
    chatId: "oc_assistant", text: en.bindingFollowBlocked,
    key: "follow-blocked:" + appId + ":local:evt-1",
  }]);
  assert.equal(f.store.raw().bindings[0].agentId, "agent-a");
});

test("R11 the controller follows a runtime that replaces its store", async () => {
  let store = memoryStore(baseState());
  const controller = createFollowController({
    store: () => store,
    clock: { now: () => T2 },
    texts: () => en,
    declaration: () => declaration,
    session: () => ({ appId }),
    inspect: async () => ({ archived: false }),
    notify: () => {},
    isActive: () => true,
  });
  assert.equal((await controller.apply(event())).status, "applied");
  const persisted = store.raw();
  store = memoryStore({ ...persisted, bindings: persisted.bindings.map(row =>
    row.chatId === "oc_assistant" ? { ...row, agentId: "agent-b", boundAt: T2 } : row) });
  const next = await controller.apply(event(
    { previousAgentId: "agent-b", newAgentId: "agent-d", revision: 2 }, { eventId: "evt-2" },
  ));
  assert.equal(next.status, "applied");
  assert.equal(store.raw().bindings[0].agentId, "agent-d");
});
