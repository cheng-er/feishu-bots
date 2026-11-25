import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { GCapabilitiesV1 } from "../../../shared/g-common.ts";
import {
  G_FOLLOW_EVENT_TYPE,
  GRoleFollowPayloadSchema,
  type FollowEvent,
} from "../../../shared/g-follow.ts";
import { createFollowController } from "../../../server/follow/controller.ts";
import { en } from "../../../shared/i18n/en.ts";
import { emptyState, PluginStateSchema, type PluginState } from "../../../shared/state.ts";
import { FakeClock } from "../../fakes/fake-clock.ts";

const appId = "cli_00000000000000a1";
const otherApp = "cli_00000000000000b2";
const T1 = "2026-01-01T00:00:00.000Z";
const T2 = "2026-01-01T00:01:00.000Z";

const declaration: GCapabilitiesV1 = {
  version: 1, appId,
  bindings: [
    { bindingId: "assistant", agentId: "agent-a", chatId: "oc_assistant", boundAt: T1, followSlotId: "assistant" },
  ],
  roleSlots: [{ slotId: "assistant", agentId: "agent-a", displayName: "Assistant", allowFollow: true }],
  capabilities: [], routes: [],
  producers: [{
    producerId: "local",
    destinations: [{ destinationAlias: "assistant", type: "role-follow", target: { slotId: "assistant" } }],
  }],
};

function baseState(): PluginState {
  return {
    ...emptyState(),
    bindings: [{ chatId: "oc_assistant", ownerOpenId: "ou_owner", agentId: "agent-a", boundAt: T1 }],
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

function controller(store: ReturnType<typeof memoryStore>, options: {
  decl?: GCapabilitiesV1;
  session?: () => { appId: string; generation?: number; check?: () => "STOPPED" | null } | null;
  deliver?: (record: unknown, text: string) => Promise<"sent" | "rejected" | "rate_limited" | "unknown">;
  notifyBlocked?: (chatId: string, text: string, key: string) => void;
  clock?: { now(): string; setTimeout(fn: () => void, ms: number): unknown; clearTimeout(handle: unknown): void };
} = {}) {
  return createFollowController({
    store,
    clock: options.clock ?? { now: () => T2 },
    texts: () => en,
    declaration: () => options.decl ?? declaration,
    session: options.session ?? (() => ({ appId })),
    inspect: async () => ({ archived: false }),
    notify: () => {},
    ...(options.deliver ? { deliver: options.deliver } : {}),
    ...(options.notifyBlocked ? { notifyBlocked: options.notifyBlocked } : {}),
    isActive: () => true,
  });
}

test("RR03 resolver rejects the unauthorized T2 binding before apply", async () => {
  const initial = baseState();
  initial.bindings[0].boundAt = T2;
  initial.bindings[0].ownerOpenId = "ou_new_owner";
  const ctrl = controller(memoryStore(initial));
  assert.equal(ctrl.resolveBinding("assistant"), null);
  assert.equal((await ctrl.apply(event())).status, "rejected");
});

test("RR06 resolver never retags a stale declaration with the active App", async () => {
  const ctrl = controller(memoryStore(baseState()), { session: () => ({ appId: otherApp }) });
  assert.equal(ctrl.resolveSlot("assistant"), null);
  assert.equal(ctrl.resolveBinding("assistant"), null);
});

test("RR08 rate-limited summary retries from the persisted nextAt", async () => {
  const clock = new FakeClock();
  const store = memoryStore(baseState());
  let posts = 0;
  const ctrl = controller(store, {
    clock,
    deliver: async () => ++posts === 1 ? "rate_limited" : "sent",
  });
  await ctrl.apply(event());
  assert.equal(posts, 1);
  assert.equal((store.raw().roleFollow?.summaries ?? [])[0]?.status, "pending");
  clock.advance(60_000);
  for (let index = 0; index < 20 && posts < 2; index++) await delay(10);
  assert.equal(posts, 2);
  assert.deepEqual(store.raw().roleFollow?.summaries, []);
  ctrl.stop();
});

test("RR08b a crash after the summary POST is reconciled once without resending", async () => {
  const store = memoryStore(baseState());
  let posts = 0;
  const crashing = controller(store, { deliver: async () => { posts++; throw new Error("crash"); } });
  await crashing.apply(event()).catch(() => undefined);
  const persisted = (store.raw().roleFollow?.summaries ?? [])[0];
  assert.equal(persisted?.status, "sending");
  const recovered = controller(store, { deliver: async () => { posts++; return "sent"; } });
  await recovered.flush();
  assert.equal(posts, 1);
  assert.equal((store.raw().roleFollow?.summaries ?? [])[0]?.status, "uncertain");
});

test("RR10 a replay after producer removal is rejected and does not deliver", async () => {
  const store = memoryStore(baseState());
  let posts = 0;
  let current = structuredClone(declaration);
  const ctrl = createFollowController({
    store, clock: { now: () => T2 }, texts: () => en, declaration: () => current,
    session: () => ({ appId }), inspect: async () => ({ archived: false }), notify: () => {},
    deliver: async () => { posts++; return "sent"; }, isActive: () => true,
  });
  await ctrl.apply(event());
  current = { ...current, producers: [] };
  const replay = await ctrl.apply(event({}, { destinationAlias: "unregistered" }));
  assert.equal(replay.status, "rejected");
  assert.equal(posts, 1);
});

test("RR11 a null envelope rejects and an embedded line separator is invalid", async () => {
  const ctrl = controller(memoryStore(baseState()));
  assert.deepEqual(await ctrl.apply(null as never),
    { status: "rejected", code: "G_INVALID_DATA", reason: "payload" });
  assert.equal(GRoleFollowPayloadSchema.safeParse(event({ newAgentId: "agent\u2028b" }).payload).success, false);
});

test("RR13 two retries of one authorized failure emit one durable blocked prompt", async () => {
  const store = memoryStore(baseState());
  const key: string[] = [];
  const ctrl = createFollowController({
    store, clock: { now: () => T2 }, texts: () => en, declaration: () => declaration,
    session: () => ({ appId }), isActive: () => true, notify: () => {},
    inspect: async () => { throw undefined; },
    notifyBlocked: (_chat, _text, noticeKey) => key.push(noticeKey),
  });
  const binding = ctrl.resolveBinding("assistant");
  assert.ok(binding);
  const delivery = {
    ...event(), target: { kind: "slot" as const, slotId: "assistant" }, binding,
    session: { appId, generation: 1, check: () => null },
  };
  assert.equal(await ctrl.consumer.consume(delivery), "retry");
  assert.equal(await ctrl.consumer.consume(delivery), "retry");
  assert.equal(key.length, 1);
  assert.equal((store.raw().roleFollow?.blocked ?? []).length, 1);
});

test("G5-R3-03 a late appearing binding cannot join an already followed slot", async () => {
  const initial = baseState();
  const binding = initial.bindings.pop()!;
  const store = memoryStore(initial);
  const follow = controller(store);
  assert.equal((await follow.apply(event())).status, "applied");
  await store.update(draft => { draft.bindings.push(binding); });

  assert.equal(follow.resolveBinding("assistant"), null);
  assert.equal(follow.resolveSlot("assistant"), null);
  const next = event({ previousAgentId: "agent-b", newAgentId: "agent-d", revision: 2 }, { eventId: "evt-2" });
  assert.equal((await follow.apply(next)).status, "rejected");
  assert.deepEqual(store.raw().bindings, [binding]);
});

test("G5-R3-06 a stopped session resolves neither slots nor bindings", () => {
  const follow = controller(memoryStore(baseState()), { session: () => null });
  assert.deepEqual([follow.resolveSlot("assistant"), follow.resolveBinding("assistant")], [null, null]);
});

test("G5-R3-13 only one concurrent delivery claims the blocked notice", async () => {
  const store = memoryStore(baseState());
  const queued = Promise.withResolvers<void>();
  let writes = 0;
  const notices: string[] = [];
  const follow = createFollowController({
    store: { get: store.get, update: async mutator => {
      if (++writes === 2) queued.resolve();
      await queued.promise;
      return store.update(mutator);
    } },
    clock: { now: () => T2 }, texts: () => en, declaration: () => declaration,
    session: () => ({ appId }), isActive: () => true, notify: () => {},
    inspect: async () => { throw Error("unavailable"); },
    notifyBlocked: (_chat, _text, key) => { notices.push(key); },
  });
  const delivery = { ...event(), target: { kind: "slot" as const, slotId: "assistant" },
    binding: follow.resolveBinding("assistant"), session: { appId, generation: 1, check: () => null } };
  assert.deepEqual(await Promise.all([follow.consumer.consume(delivery), follow.consumer.consume(delivery)]), ["retry", "retry"]);
  assert.equal(notices.length, 1);
  assert.deepEqual(store.raw().roleFollow?.blocked, notices);
});
