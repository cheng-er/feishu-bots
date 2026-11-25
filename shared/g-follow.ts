import { z } from "zod";
import type { ErrorCode } from "./errors.ts";
import type { GCapabilitiesV1 } from "./g-common.ts";
import type { Approval, Binding, Job, PluginState, RoleFollowState } from "./state.ts";
import { emptyRoleFollowState } from "./state.ts";

export const G_FOLLOW_EVENT_TYPE = "role-follow";
export const G_FOLLOW_EVENT_VERSION = 1;
export const G_ROLE_FOLLOW_MAX_EVENTS = 1000;

const id = z.string().min(1).max(128);
const alias = z.string().regex(/^[a-z][a-z0-9-]{0,23}$/);

export const GRoleFollowPayloadSchema = z
  .object({
    slotId: alias,
    previousAgentId: id,
    newAgentId: id,
    revision: z.number().int().positive(),
  })
  .strict();

export type GRoleFollowPayload = z.infer<typeof GRoleFollowPayloadSchema>;

export type FollowEvent = {
  appId: string;
  producerId: string;
  eventId: string;
  type: string;
  version: number;
  expiresAt: string;
  receivedAt: string;
  destinationAlias: string;
  payload: GRoleFollowPayload;
};

export type ResolvedFollowSlot = {
  slotId: string;
  agentId: string;
  displayName: string;
};

// G6's GEventBindingTarget shape, declared locally so G5 does not import G6.
export type FollowBindingTarget = {
  bindingId: string | null;
  agentId: string;
  chatId: string;
  boundAt: string;
};

export type FollowRejectReason =
  | "not_loaded" | "stopped" | "app" | "version" | "producer" | "type" | "expired"
  | "unknown_slot" | "follow_disabled" | "rollback" | "conflict" | "previous" | "same_agent"
  | "duplicate_event_conflict" | "binding" | "occupied" | "duplicate_target" | "target"
  | "unavailable" | "state";

export type FollowPlanBinding = {
  chatId: string;
  ownerOpenId: string;
  previousAgentId: string;
  previousBoundAt: string;
  nextBoundAt: string;
};

export type FollowPlan = {
  eventKey: string;
  slotId: string;
  displayName: string;
  previousAgentId: string;
  newAgentId: string;
  revision: number;
  generation: string;
  bindings: FollowPlanBinding[];
  legacyJobs: number;
  removeJobIds: string[];
  dropApprovalIds: string[];
};

export type FollowDecision =
  | { kind: "apply"; plan: FollowPlan }
  | { kind: "duplicate"; slotId: string; revision: number }
  | { kind: "reject"; code: ErrorCode; reason: FollowRejectReason };

const ACTIVE_APPROVALS = new Set<Approval["state"]>(["sending", "open", "answering"]);

function unfinished(job: Job): boolean {
  return job.dispatch === "pending" || job.dispatch === "sending" ||
    (job.dispatch === "sent" && job.reply === null) || job.reply?.state === "pending";
}

function reject(code: ErrorCode, reason: FollowRejectReason): FollowDecision {
  return { kind: "reject", code, reason };
}

// The binding generation (boundAt) must advance even when the event timestamp
// equals the previous one, so old-generation work can never become current.
export function nextBindingGeneration(previous: string, receivedAt: string): string {
  const before = Date.parse(previous);
  if (!Number.isFinite(before)) throw new Error("INVALID_TIME");
  const received = Date.parse(receivedAt);
  return new Date(Number.isFinite(received) && received > before ? received : before + 1).toISOString();
}

export function followEventKey(producerId: string, eventId: string): string {
  return producerId + ":" + eventId;
}

export function roleFollowOf(state: PluginState): RoleFollowState {
  return state.roleFollow ?? emptyRoleFollowState();
}

function producerAllows(declaration: GCapabilitiesV1, event: FollowEvent, slotId: string): boolean {
  return declaration.producers.some(producer =>
    producer.producerId === event.producerId &&
    producer.destinations.some(destination =>
      destination.type === G_FOLLOW_EVENT_TYPE && destination.destinationAlias === event.destinationAlias &&
      "slotId" in destination.target && destination.target.slotId === slotId));
}

export function decideRoleFollow(input: {
  declaration: GCapabilitiesV1;
  state: PluginState;
  appId: string;
  now: string;
  event: FollowEvent;
}): FollowDecision {
  const { declaration, state, appId, now, event } = input;
  if (event.type !== G_FOLLOW_EVENT_TYPE) return reject("G_INVALID_DATA", "type");
  if (appId !== declaration.appId || event.appId !== appId) return reject("G_NOT_AUTHORIZED", "app");
  if (event.version !== G_FOLLOW_EVENT_VERSION) return reject("G_INVALID_DATA", "version");
  const expiry = Date.parse(event.expiresAt);
  if (!Number.isFinite(expiry) || expiry <= Date.parse(now)) return reject("G_INVALID_DATA", "expired");

  const key = followEventKey(event.producerId, event.eventId);
  const recorded = roleFollowOf(state).events.find(entry => entry.key === key);
  if (recorded) {
    return recorded.slotId === event.payload.slotId && recorded.revision === event.payload.revision &&
      recorded.newAgentId === event.payload.newAgentId
      ? { kind: "duplicate", slotId: recorded.slotId, revision: recorded.revision }
      : reject("G_INVALID_DATA", "duplicate_event_conflict");
  }

  const slot = declaration.roleSlots.find(entry => entry.slotId === event.payload.slotId);
  if (!slot) return reject("G_NOT_AUTHORIZED", "unknown_slot");
  if (!producerAllows(declaration, event, slot.slotId)) return reject("G_NOT_AUTHORIZED", "producer");
  if (!slot.allowFollow) return reject("G_NOT_AUTHORIZED", "follow_disabled");
  if (event.payload.previousAgentId === event.payload.newAgentId) return reject("G_INVALID_DATA", "same_agent");

  const persisted = roleFollowOf(state).slots.find(entry => entry.slotId === slot.slotId);
  const currentAgentId = persisted?.agentId ?? slot.agentId;
  const currentRevision = persisted?.revision ?? 0;
  if (event.payload.revision < currentRevision) return reject("G_REQUEST_CONFLICT", "rollback");
  if (event.payload.revision === currentRevision) {
    return currentAgentId === event.payload.newAgentId
      ? { kind: "duplicate", slotId: slot.slotId, revision: currentRevision }
      : reject("G_REQUEST_CONFLICT", "conflict");
  }
  if (event.payload.previousAgentId !== currentAgentId) return reject("G_REQUEST_CONFLICT", "previous");

  const followedChats = new Set<string>();
  const bindings: FollowPlanBinding[] = [];
  for (const declared of declaration.bindings.filter(entry => entry.followSlotId === slot.slotId)) {
    const binding: Binding | undefined = state.bindings.find(entry => entry.chatId === declared.chatId);
    if (!binding) continue;
    if (binding.agentId !== currentAgentId) return reject("G_REQUEST_CONFLICT", "binding");
    if (followedChats.has(binding.chatId)) return reject("G_REQUEST_CONFLICT", "duplicate_target");
    followedChats.add(binding.chatId);
    bindings.push({
      chatId: binding.chatId,
      ownerOpenId: binding.ownerOpenId,
      previousAgentId: binding.agentId,
      previousBoundAt: binding.boundAt,
      nextBoundAt: nextBindingGeneration(binding.boundAt, event.receivedAt),
    });
  }
  // One new incumbent cannot own two chats: state uniqueness would reject the write.
  if (bindings.length > 1) return reject("G_REQUEST_CONFLICT", "duplicate_target");
  for (const binding of bindings) {
    const occupied = state.bindings.find(entry =>
      entry.agentId === event.payload.newAgentId && entry.chatId !== binding.chatId);
    if (occupied) return reject("G_REQUEST_CONFLICT", "occupied");
  }

  const removeJobIds = state.jobs
    .filter(entry => followedChats.has(entry.chatId) && entry.agentId === currentAgentId &&
      (entry.dispatch === "pending" || entry.dispatch === "sending"))
    .map(entry => entry.id);
  const legacyJobs = state.jobs
    .filter(entry => followedChats.has(entry.chatId) && entry.agentId === currentAgentId && unfinished(entry)).length;
  const dropApprovalIds = state.approvals
    .filter(entry => followedChats.has(entry.chatId) && entry.agentId === currentAgentId &&
      ACTIVE_APPROVALS.has(entry.state))
    .map(entry => entry.id);

  return {
    kind: "apply",
    plan: {
      eventKey: key,
      slotId: slot.slotId,
      displayName: slot.displayName,
      previousAgentId: currentAgentId,
      newAgentId: event.payload.newAgentId,
      revision: event.payload.revision,
      generation: bindings[0]?.nextBoundAt ?? event.receivedAt,
      bindings,
      legacyJobs,
      removeJobIds,
      dropApprovalIds,
    },
  };
}

// Applies a plan to a StateStore draft in one mutator; callers decide before
// touching the draft, so every rejection leaves the committed state unchanged.
export function applyFollowPlan(draft: PluginState, plan: FollowPlan, now: string): void {
  const current = draft.roleFollow ?? emptyRoleFollowState();
  const slots = current.slots.filter(entry => entry.slotId !== plan.slotId);
  slots.push({ slotId: plan.slotId, agentId: plan.newAgentId, revision: plan.revision, updatedAt: now });

  const events = current.events.filter(entry => entry.key !== plan.eventKey);
  events.push({
    key: plan.eventKey, slotId: plan.slotId, revision: plan.revision,
    newAgentId: plan.newAgentId, at: now,
  });
  draft.roleFollow = {
    slots,
    events: events.length > G_ROLE_FOLLOW_MAX_EVENTS ? events.slice(events.length - G_ROLE_FOLLOW_MAX_EVENTS) : events,
  };

  const moved = new Map(plan.bindings.map(entry => [entry.chatId, entry.nextBoundAt]));
  draft.bindings = draft.bindings.map(entry => {
    const nextBoundAt = moved.get(entry.chatId);
    return nextBoundAt === undefined ? entry : { ...entry, agentId: plan.newAgentId, boundAt: nextBoundAt };
  });

  const removed = new Set(plan.removeJobIds);
  draft.jobs = draft.jobs.filter(entry => !removed.has(entry.id));

  const dropped = new Set(plan.dropApprovalIds);
  draft.approvals = draft.approvals.map(entry => dropped.has(entry.id)
    ? { ...entry, state: "dropped", chosen: null, note: null, nextAt: now }
    : entry);
}
