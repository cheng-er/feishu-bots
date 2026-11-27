import { z } from "zod";
import type { ErrorCode } from "./errors.ts";
import type { GCapabilitiesV1 } from "./g-common.ts";
import type {
  GEventBindingTarget, GEventConsumer, GEventDelivery, GEventSession, GEventTarget,
} from "./g-events.ts";
import type { Approval, Binding, Job, PluginState, RoleFollowState } from "./state.ts";
import { emptyRoleFollowState } from "./state.ts";

export const G_FOLLOW_EVENT_TYPE = "role-follow";
export const G_FOLLOW_EVENT_VERSION = 1;
export const G_ROLE_FOLLOW_MAX_EVENTS = 1000;

// Reject hidden formatting, separators and surrogate code points in identifiers.
const forbiddenId = /[\p{C}\p{Zl}\p{Zp}]/u;
const id = z.string().min(1).max(128).refine(value => value.trim() === value && !forbiddenId.test(value));
const alias = z.string().regex(/^[a-z][a-z0-9-]{0,23}$/);

export const GRoleFollowPayloadSchema = z
  .object({
    slotId: alias,
    previousAgentId: id,
    newAgentId: id,
    revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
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

// G6's current shapes are imported from the merged shared port.
export type FollowBindingTarget = GEventBindingTarget;
export type FollowSession = GEventSession;
export type FollowTarget = GEventTarget;
export type FollowDelivery = GEventDelivery<GRoleFollowPayload>;
export type FollowInput = Omit<FollowEvent, "payload"> & {
  payload: unknown;
  target?: GEventTarget;
  binding?: GEventBindingTarget | null;
  session?: GEventSession;
};
export type FollowConsumption = "settled" | "retry" | "uncertain";
export type FollowConsumer = GEventConsumer<typeof GRoleFollowPayloadSchema.shape>;

export type FollowRejectReason =
  | "not_loaded" | "stopped" | "session" | "app" | "version" | "producer" | "type" | "payload"
  | "expired" | "unknown_slot" | "follow_disabled" | "rollback" | "conflict" | "previous"
  | "same_agent" | "duplicate_event_conflict" | "binding" | "occupied" | "duplicate_target"
  | "target" | "ROLE_OWNED" | "unavailable" | "state";

export type FollowPlanBinding = {
  chatId: string;
  ownerOpenId: string;
  previousAgentId: string;
  previousBoundAt: string;
  nextBoundAt: string;
};

export type FollowPlanSummary = {
  key: string;
  appId: string;
  chatId: string;
  ownerOpenId: string;
  agentId: string;
  boundAt: string;
  displayName: string;
  count: number;
};

export type FollowPlanAuthorization = {
  appId: string;
  revision: number;
  chatId?: string;
  ownerOpenId?: string;
  agentId?: string;
  boundAt?: string;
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
  authorization: FollowPlanAuthorization;
  summaries: FollowPlanSummary[];
  legacyJobs: number;
  removeJobIds: string[];
  terminalizeJobIds: string[];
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
  const next = Number.isFinite(received) && received > before ? received : before + 1;
  const iso = new Date(next).toISOString();
  if (!Number.isFinite(Date.parse(iso))) throw new Error("INVALID_TIME");
  return iso;
}

export function followEventKey(appId: string, producerId: string, eventId: string): string {
  return appId + ":" + producerId + ":" + eventId;
}

export function roleFollowOf(state: PluginState): RoleFollowState {
  return state.roleFollow ?? emptyRoleFollowState();
}

export function renderFollowText(template: string, target: string, count: number): string {
  return template.replace(/\{\{(target|count)\}\}/g, (_match, key: string) =>
    key === "target" ? target : String(count));
}

function producerAllows(declaration: GCapabilitiesV1, event: FollowEvent, slotId: string): boolean {
  return declaration.producers.some(producer =>
    producer.producerId === event.producerId &&
    producer.destinations.some(destination =>
      destination.type === G_FOLLOW_EVENT_TYPE && destination.destinationAlias === event.destinationAlias &&
      "slotId" in destination.target && destination.target.slotId === slotId));
}

export function authorizationMatches(
  expected: { chatId?: string; ownerOpenId?: string; agentId?: string; boundAt?: string },
  binding: Binding,
): boolean {
  return expected.chatId === binding.chatId && expected.ownerOpenId === binding.ownerOpenId &&
    expected.agentId === binding.agentId && expected.boundAt === binding.boundAt;
}

// A recorded unbound revision does not authorize a binding that appears later.
export function followSlotAuthority(
  declaration: GCapabilitiesV1, state: PluginState, slot: GCapabilitiesV1["roleSlots"][number],
) {
  const rf = roleFollowOf(state);
  const declared = declaration.bindings.find(entry => entry.followSlotId === slot.slotId);
  const binding = declared && state.bindings.find(entry => entry.chatId === declared.chatId);
  const persisted = rf.slots?.find(entry => entry.slotId === slot.slotId);
  const prior = rf.authorizations?.find(entry => entry.slotId === slot.slotId);
  const recorded = slot.allowFollow && prior && persisted && prior.appId === declaration.appId && prior.revision === persisted.revision;
  if (recorded) {
    const authorized = prior.chatId === undefined ? binding === undefined : !!binding && authorizationMatches(prior, binding);
    return { agentId: persisted.agentId, revision: prior.revision, binding, authorized };
  }
  const legacy = slot.allowFollow && !prior && persisted && binding &&
    binding.agentId === persisted.agentId && binding.boundAt === declared?.boundAt;
  const agentId = legacy ? persisted.agentId : slot.agentId;
  const authorized = binding === undefined || (binding.agentId === agentId && binding.boundAt === declared?.boundAt);
  return { agentId, revision: legacy ? persisted.revision : 0, binding, authorized };
}

export function rememberFollowBinding(state: PluginState, { chatId, boundAt }: Binding): void {
  const rf = roleFollowOf(state);
  const existing = rf.bindingGenerations?.[chatId];
  if (!Number.isFinite(Date.parse(boundAt)) || (existing !== undefined && Date.parse(existing) >= Date.parse(boundAt))) return;
  state.roleFollow = { ...rf, bindingGenerations: { ...rf.bindingGenerations, [chatId]: boundAt } };
}

export function decideRoleFollow(input: {
  declaration: GCapabilitiesV1;
  state: PluginState;
  appId: string;
  now: string;
  event: FollowEvent;
  expectedBinding?: FollowBindingTarget | null;
}): FollowDecision {
  const { declaration, state, appId, now, event } = input;
  if (event.type !== G_FOLLOW_EVENT_TYPE) return reject("G_INVALID_DATA", "type");
  if (appId !== declaration.appId || event.appId !== appId) return reject("G_NOT_AUTHORIZED", "app");
  if (event.version !== G_FOLLOW_EVENT_VERSION) return reject("G_INVALID_DATA", "version");
  if (!Number.isFinite(Date.parse(now))) return reject("G_INVALID_DATA", "state");
  const expiry = Date.parse(event.expiresAt);
  if (!Number.isFinite(expiry) || expiry <= Date.parse(now)) return reject("G_INVALID_DATA", "expired");

  const payload = GRoleFollowPayloadSchema.safeParse(event.payload);
  if (!payload.success) return reject("G_INVALID_DATA", "payload");
  const follow = payload.data;

  const slot = declaration.roleSlots.find(entry => entry.slotId === follow.slotId);
  if (!slot) return reject("G_NOT_AUTHORIZED", "unknown_slot");
  if (!producerAllows(declaration, event, slot.slotId)) return reject("G_NOT_AUTHORIZED", "producer");
  if (!slot.allowFollow) return reject("G_NOT_AUTHORIZED", "follow_disabled");

  const key = followEventKey(appId, event.producerId, event.eventId);
  const recorded = (roleFollowOf(state).events ?? []).find(entry => entry.key === key);
  if (recorded) {
    return recorded.slotId === follow.slotId && recorded.revision === follow.revision &&
      recorded.previousAgentId === follow.previousAgentId && recorded.newAgentId === follow.newAgentId
      ? { kind: "duplicate", slotId: recorded.slotId, revision: recorded.revision }
      : reject("G_INVALID_DATA", "duplicate_event_conflict");
  }

  if (follow.previousAgentId === follow.newAgentId) return reject("G_INVALID_DATA", "same_agent");

  const view = followSlotAuthority(declaration, state, slot);
  let nextBoundAt: string | undefined;
  try {
    if (view.binding) nextBoundAt = nextBindingGeneration(view.binding.boundAt, event.receivedAt);
  } catch {
    return reject("G_INVALID_DATA", "state");
  }
  if (!view.authorized) return reject("G_REQUEST_CONFLICT", "binding");
  const { agentId: currentAgentId, revision: currentRevision, binding } = view;

  if (follow.revision < currentRevision) return reject("G_REQUEST_CONFLICT", "rollback");
  if (follow.revision === currentRevision) {
    return currentAgentId === follow.newAgentId && follow.previousAgentId === currentAgentId
      ? { kind: "duplicate", slotId: slot.slotId, revision: currentRevision }
      : reject("G_REQUEST_CONFLICT", "conflict");
  }
  if (follow.previousAgentId !== currentAgentId) return reject("G_REQUEST_CONFLICT", "previous");

  if (input.expectedBinding) {
    const expected = input.expectedBinding;
    const binding = state.bindings.find(entry => entry.chatId === expected.chatId);
    if (!binding || binding.agentId !== expected.agentId || binding.boundAt !== expected.boundAt ||
        (expected.appId !== undefined && expected.appId !== appId)) {
      return reject("G_NOT_AUTHORIZED", "binding");
    }
  }

  const bindings: FollowPlanBinding[] = binding ? [{
    chatId: binding.chatId,
    ownerOpenId: binding.ownerOpenId,
    previousAgentId: binding.agentId,
    previousBoundAt: binding.boundAt,
    nextBoundAt: nextBoundAt!,
  }] : [];

  const occupied = binding ? state.bindings.find(entry =>
    entry.agentId === follow.newAgentId && entry.chatId !== binding.chatId) : undefined;
  if (occupied) return reject("G_REQUEST_CONFLICT", "occupied");

  const followedChats = new Set(bindings.map(entry => entry.chatId));
  const removeJobIds = state.jobs
    .filter(entry => followedChats.has(entry.chatId) && entry.agentId === currentAgentId &&
      (entry.dispatch === "pending" || (entry.dispatch === "sending" && entry.sendStartedAt === undefined)))
    .map(entry => entry.id);
  const terminalizeJobIds = state.jobs
    .filter(entry => followedChats.has(entry.chatId) && entry.agentId === currentAgentId &&
      entry.dispatch === "sent" && (entry.reply === null || entry.reply.state === "pending"))
    .map(entry => entry.id);
  const legacyJobs = state.jobs
    .filter(entry => followedChats.has(entry.chatId) && entry.agentId === currentAgentId && unfinished(entry)).length;
  const dropApprovalIds = state.approvals
    .filter(entry => followedChats.has(entry.chatId) && entry.agentId === currentAgentId &&
      ACTIVE_APPROVALS.has(entry.state))
    .map(entry => entry.id);

  const summaries: FollowPlanSummary[] = bindings.map(entry => ({
    key: "follow:" + event.producerId + ":" + event.eventId + ":" + entry.chatId,
    appId,
    chatId: entry.chatId,
    ownerOpenId: entry.ownerOpenId,
    agentId: follow.newAgentId,
    boundAt: entry.nextBoundAt,
    displayName: slot.displayName,
    count: legacyJobs,
  }));

  return {
    kind: "apply",
    plan: {
      eventKey: key,
      slotId: slot.slotId,
      displayName: slot.displayName,
      previousAgentId: currentAgentId,
      newAgentId: follow.newAgentId,
      revision: follow.revision,
      generation: nextBoundAt ?? event.receivedAt,
      bindings,
      authorization: {
        appId,
        revision: follow.revision,
        ...(binding ? {
          chatId: binding.chatId,
          ownerOpenId: binding.ownerOpenId,
          agentId: follow.newAgentId,
          boundAt: nextBoundAt!,
        } : {}),
      },
      summaries,
      legacyJobs,
      removeJobIds,
      terminalizeJobIds,
      dropApprovalIds,
    },
  };
}

// Applies a plan to a StateStore draft in one mutator; callers decide before
// touching the draft, so every rejection leaves the committed state unchanged.
export function applyFollowPlan(draft: PluginState, plan: FollowPlan, now: string): void {
  const current = draft.roleFollow ?? emptyRoleFollowState();
  const slots = (current.slots ?? []).filter(entry => entry.slotId !== plan.slotId);
  slots.push({ slotId: plan.slotId, agentId: plan.newAgentId, revision: plan.revision, updatedAt: now });

  const events = (current.events ?? []).filter(entry => entry.key !== plan.eventKey);
  events.push({
    key: plan.eventKey, slotId: plan.slotId, revision: plan.revision,
    previousAgentId: plan.previousAgentId, newAgentId: plan.newAgentId, appId: plan.authorization.appId, at: now,
  });

  const authorizations = (current.authorizations ?? []).filter(entry => entry.slotId !== plan.slotId);
  authorizations.push({
    slotId: plan.slotId,
    appId: plan.authorization.appId,
    revision: plan.authorization.revision,
    ...(plan.authorization.chatId === undefined ? {} : {
      chatId: plan.authorization.chatId,
      ownerOpenId: plan.authorization.ownerOpenId!,
      agentId: plan.authorization.agentId!,
      boundAt: plan.authorization.boundAt!,
    }),
    updatedAt: now,
  });

  const summaries = (current.summaries ?? []).filter(entry => !plan.summaries.some(next => next.key === entry.key));
  for (const summary of plan.summaries) {
    summaries.push({ ...summary, attempts: 0, nextAt: now, createdAt: now, status: "pending" });
  }

  draft.roleFollow = {
    ...current,
    slots,
    events: events.length > G_ROLE_FOLLOW_MAX_EVENTS ? events.slice(events.length - G_ROLE_FOLLOW_MAX_EVENTS) : events,
    authorizations,
    summaries: summaries.slice(-500),
  };

  const moved = new Map(plan.bindings.map(entry => [entry.chatId, entry.nextBoundAt]));
  draft.bindings = draft.bindings.map(entry => {
    const next = moved.get(entry.chatId);
    if (next === undefined) return entry;
    const binding = { ...entry, agentId: plan.newAgentId, boundAt: next };
    rememberFollowBinding(draft, binding);
    return binding;
  });

  const removed = new Set(plan.removeJobIds);
  const terminal = new Set(plan.terminalizeJobIds);
  draft.jobs = draft.jobs
    .filter(entry => !removed.has(entry.id))
    .map(entry => terminal.has(entry.id)
      ? { ...entry, dispatch: "failed", legacyResult: "accepted" as const }
      : entry);

  const dropped = new Set(plan.dropApprovalIds);
  draft.approvals = draft.approvals.map(entry => dropped.has(entry.id)
    ? { ...entry, state: "dropped", chosen: null, note: null, nextAt: now }
    : entry);
}

export function expectedBindingMatches(
  state: PluginState,
  expected: FollowBindingTarget,
): boolean {
  const binding = state.bindings.find(entry => entry.chatId === expected.chatId);
  return binding !== undefined && binding.agentId === expected.agentId && binding.boundAt === expected.boundAt;
}
