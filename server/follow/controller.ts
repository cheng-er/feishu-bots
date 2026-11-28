import type { ErrorCode } from "../../shared/errors.ts";
import { escapeMarkdown } from "../../shared/card-kit.ts";
import {
  G_FOLLOW_EVENT_TYPE,
  GRoleFollowPayloadSchema,
  applyFollowPlan,
  authorizationMatches,
  followSlotAuthority,
  decideRoleFollow,
  renderFollowText,
  roleFollowOf,
  type FollowConsumption,
  type FollowConsumer,
  type FollowDecision,
  type FollowDelivery,
  type FollowEvent,
  type FollowInput,
  type FollowBindingTarget,
  type FollowPlan,
  type FollowRejectReason,
  type FollowSession,
  type GRoleFollowPayload,
  type ResolvedFollowSlot,
} from "../../shared/g-follow.ts";
import type { GCapabilitiesV1 } from "../../shared/g-common.ts";
import { ROLE_FOLLOW_SUMMARY_MAX_ATTEMPTS } from "../../shared/state.ts";
import type { Approval, Binding, Job, PluginState, RoleFollowSummary } from "../../shared/state.ts";
import { UserFacingError } from "../core/errors.ts";
import { authorizeBindingStatus } from "../pairing/status-authorization.ts";
import { logDiagnostic } from "../diag/log.ts";

export type FollowApplyOutcome =
  | {
    status: "applied"; slotId: string; previousAgentId: string; newAgentId: string; revision: number;
    generation: string; bindings: number; legacyJobs: number; notification: boolean;
  }
  | { status: "duplicate"; slotId: string; revision: number }
  | { status: "rejected"; code: ErrorCode; reason: FollowRejectReason };

export type SummaryDeliveryResult = "sent" | "rejected" | "rate_limited" | "unknown";

export type SummaryDelivery = (record: RoleFollowSummary, text: string) => Promise<SummaryDeliveryResult>;

export interface FollowStore {
  get(): PluginState;
  update(mutator: (draft: PluginState) => void, beforePublish?: () => void): Promise<PluginState>;
}

export interface FollowControllerDeps {
  store: FollowStore | (() => FollowStore);
  clock: {
    now(): string;
    setTimeout?(fn: () => void, ms: number): unknown;
    clearTimeout?(handle: unknown): void;
  };
  texts: () => { bindingFollowed: string; bindingFollowBlocked: string };
  declaration: () => GCapabilitiesV1 | null;
  session: () => FollowSession | null;
  roleOwned?: (agentId: string) => boolean;
  inspect: (agentId: string) => Promise<{ archived: boolean } | null>;
  notify: (chatId: string, text: string, key: string) => void;
  notifyBlocked?: (chatId: string, text: string, key: string) => void;
  deliver?: SummaryDelivery;
  isActive: () => boolean;
}

export interface FollowController {
  apply(event: FollowInput, context?: {
    session?: FollowSession; target?: FollowDelivery["target"]; binding?: FollowBindingTarget | null;
  }): Promise<FollowApplyOutcome>;
  flush(force?: boolean): Promise<Set<string>>;
  resolveSlot(slotId: string): ResolvedFollowSlot | null;
  resolveBinding(slotId: string): FollowBindingTarget | null;
  isCurrentBinding(expected: { appId?: string; chatId: string; ownerOpenId?: string; agentId: string; boundAt: string }): boolean;
  consumer: FollowConsumer;
  stop(): void;
}

const ABORT = Symbol("follow-abort");
const RETRY_REASONS = new Set<FollowRejectReason>(["stopped", "session", "unavailable", "state"]);

function rejected(code: ErrorCode, reason: FollowRejectReason): FollowApplyOutcome {
  return { status: "rejected", code, reason };
}

function activeApproval(approval: Approval, binding: Binding | undefined, appId: string | undefined): boolean {
  return approval.boundAt != null && (approval.appId === undefined || approval.appId === appId) &&
    binding !== undefined && binding.chatId === approval.chatId && binding.agentId === approval.agentId &&
    binding.boundAt === approval.boundAt;
}

export function createFollowController(deps: FollowControllerDeps): FollowController {
  const store = (): FollowStore => typeof deps.store === "function" ? deps.store() : deps.store;
  let flushing: Promise<Set<string>> | undefined;
  let summaryTimer: unknown;

  function settle(decision: FollowDecision): FollowApplyOutcome {
    if (decision.kind === "duplicate") {
      return { status: "duplicate", slotId: decision.slotId, revision: decision.revision };
    }
    if (decision.kind === "apply") throw new Error("UNEXPECTED_APPLY");
    logDiagnostic(decision.code, { operation: "follow.event" });
    return rejected(decision.code, decision.reason);
  }

  function sessionOf(override?: FollowSession): FollowSession | null {
    return override ?? deps.session();
  }

  function sessionFailure(session: FollowSession | null): ErrorCode | null {
    if (!session || !deps.isActive()) return "STOPPED";
    if (session.check) return session.check();
    const current = deps.session();
    if (!current || current.appId !== session.appId ||
        (session.generation !== undefined && current.generation !== session.generation)) return "STOPPED";
    return current.check ? current.check() : null;
  }

  function bindingFor(state: PluginState, chatId: string): Binding | undefined {
    return state.bindings.find(entry => entry.chatId === chatId);
  }

  function deliveryTargetValid(event: FollowInput, target: FollowDelivery["target"] | undefined): boolean {
    if (!target) return true;
    return target.kind !== "slot" || target.slotId === (event.payload as GRoleFollowPayload | undefined)?.slotId;
  }

  async function apply(event: FollowInput, context: {
    session?: FollowSession; target?: FollowDelivery["target"]; binding?: FollowBindingTarget | null;
  } = {}): Promise<FollowApplyOutcome> {
    if (!event || typeof event !== "object") return rejected("G_INVALID_DATA", "payload");
    if (!deps.isActive()) return rejected("STOPPED", "stopped");
    const declaration = deps.declaration();
    if (!declaration) return rejected("G_NOT_AUTHORIZED", "not_loaded");
    const session = sessionOf(context.session ?? ("session" in event ? event.session : undefined));
    const initialFailure = sessionFailure(session);
    if (initialFailure || !session) {
      logDiagnostic(initialFailure ?? "STOPPED", { operation: "follow.session" });
      return rejected(initialFailure ?? "STOPPED", "session");
    }
    if (event?.type !== G_FOLLOW_EVENT_TYPE) return rejected("G_INVALID_DATA", "type");
    if (event.appId !== session.appId || declaration.appId !== session.appId) {
      return rejected("G_NOT_AUTHORIZED", "app");
    }
    if (event.version !== 1) return rejected("G_INVALID_DATA", "version");
    const payload = GRoleFollowPayloadSchema.safeParse(event.payload);
    if (!payload.success) return rejected("G_INVALID_DATA", "payload");
    const normalized: FollowEvent = { ...event, payload: payload.data as GRoleFollowPayload };
    if (!deliveryTargetValid(normalized, context.target ?? ("target" in event ? event.target : undefined))) {
      return rejected("G_NOT_AUTHORIZED", "target");
    }

    const activeStore = store();
    const now = deps.clock.now();
    const expected = context.binding ?? ("binding" in event ? event.binding : undefined) ?? undefined;
    const first = decideRoleFollow({
      declaration, state: activeStore.get(), appId: session.appId, now, event: normalized,
      expectedBinding: expected ?? null,
    });
    if (first.kind === "duplicate") {
      try { await flush(true); } catch { logDiagnostic("INTERNAL", { operation: "follow.notify" }); }
      return settle(first);
    }
    if (first.kind !== "apply") return settle(first);

    if (deps.roleOwned?.(first.plan.newAgentId)) return rejected("G_NOT_AUTHORIZED", "ROLE_OWNED");

    try {
      const target = await deps.inspect(first.plan.newAgentId);
      if (!target || target.archived) {
        logDiagnostic("AGENT_GONE", { operation: "follow.target" });
        return rejected("AGENT_GONE", "target");
      }
    } catch {
      logDiagnostic("PASEO_UNAVAILABLE", { operation: "follow.target" });
      return rejected("PASEO_UNAVAILABLE", "unavailable");
    }

    if (deps.roleOwned?.(first.plan.newAgentId)) return rejected("G_NOT_AUTHORIZED", "ROLE_OWNED");
    const afterInspect = sessionFailure(session);
    if (afterInspect) return rejected(afterInspect, "session");
    if (store() !== activeStore) return rejected("STOPPED", "session");

    let applied: FollowPlan | null = null;
    let concurrent: FollowDecision | null = null;
    let aborted: ErrorCode | null = null;
    let roleBlocked = false;
    try {
      await activeStore.update(draft => {
        const failure = sessionFailure(session);
        if (failure) {
          aborted = failure;
          throw ABORT;
        }
        const fresh = decideRoleFollow({
          declaration, state: draft, appId: session.appId, now: deps.clock.now(), event: normalized,
          expectedBinding: expected ?? null,
        });
        if (fresh.kind !== "apply") {
          concurrent = fresh;
          throw ABORT;
        }
        if (deps.roleOwned?.(fresh.plan.newAgentId)) { roleBlocked = true; aborted = "G_NOT_AUTHORIZED"; throw ABORT; }
        applyFollowPlan(draft, fresh.plan, deps.clock.now());
        for (const moved of fresh.plan.bindings) {
          const binding = bindingFor(draft, moved.chatId);
          if (binding?.groupStatusAuthorization?.appId === session.appId) {
            authorizeBindingStatus(draft, session.appId, moved.chatId);
          }
        }
        applied = fresh.plan;
      }, () => {
        const failure = sessionFailure(session);
        if (failure || deps.roleOwned?.(first.plan.newAgentId)) {
          roleBlocked = !failure;
          aborted = failure ?? "G_NOT_AUTHORIZED";
          throw ABORT;
        }
      });
    } catch (error) {
      if (error === ABORT) {
        if (aborted) return rejected(aborted, roleBlocked ? "ROLE_OWNED" : "session");
        if (concurrent) return settle(concurrent);
      }
      logDiagnostic("INTERNAL", { operation: "follow.state" });
      return rejected("INTERNAL", "state");
    }
    if (!applied) {
      logDiagnostic("INTERNAL", { operation: "follow.state" });
      return rejected("INTERNAL", "state");
    }

    const plan: FollowPlan = applied;
    let delivered = new Set<string>();
    try {
      delivered = await flush();
    } catch {
      logDiagnostic("INTERNAL", { operation: "follow.notify" });
    }
    const notification = plan.summaries.length > 0 &&
      plan.summaries.every(summary => delivered.has(summary.key));
    return {
      status: "applied",
      slotId: plan.slotId,
      previousAgentId: plan.previousAgentId,
      newAgentId: plan.newAgentId,
      revision: plan.revision,
      generation: plan.generation,
      bindings: plan.bindings.length,
      legacyJobs: plan.legacyJobs,
      notification,
    };
  }

  async function deliver(record: RoleFollowSummary): Promise<SummaryDeliveryResult> {
    // 通知卡是 markdown：接手的机器人名字先转义。
    const text = renderFollowText(deps.texts().bindingFollowed, escapeMarkdown(record.displayName), record.count);
    if (deps.deliver) return await deps.deliver(record, text);
    try {
      deps.notify(record.chatId, text, record.key);
      return "sent";
    } catch {
      return "rate_limited";
    }
  }

  function clearSummaryTimer() {
    if (summaryTimer !== undefined) {
      deps.clock.clearTimeout?.(summaryTimer);
      summaryTimer = undefined;
    }
  }

  function scheduleSummaryWake(nextAt: string) {
    clearSummaryTimer();
    if (!deps.clock.setTimeout) return;
    const delay = Math.max(0, Date.parse(nextAt) - Date.parse(deps.clock.now()));
    summaryTimer = deps.clock.setTimeout(() => {
      summaryTimer = undefined;
      void flush().catch(() => logDiagnostic("INTERNAL", { operation: "follow.summary" }));
    }, Math.min(delay, 60_000));
  }

  async function doFlush(force: boolean, session: FollowSession): Promise<Set<string>> {
    const sent = new Set<string>();
    const activeStore = store();
    const now = deps.clock.now();
    const currentSession = () => !sessionFailure(session) && store() === activeStore;
    const update = (mutate: Parameters<FollowStore["update"]>[0]) => activeStore.update(draft => {
      if (!currentSession()) throw new UserFacingError("STOPPED");
      mutate(draft);
    });
    // A persisted "sending" means the POST may have been confirmed before the
    // process stopped. Reconcile it as uncertain and never resend the same UUID.
    const recovering = (roleFollowOf(activeStore.get()).summaries ?? []).filter(entry => entry.status === "sending");
    if (recovering.length > 0) {
      await update(draft => {
        const rf = roleFollowOf(draft);
        draft.roleFollow = {
          ...rf,
          summaries: (rf.summaries ?? []).map(entry =>
            entry.status === "sending" ? { ...entry, status: "uncertain" as const } : entry),
        };
      });
    }
    if (!currentSession()) return sent;
    const due = (roleFollowOf(activeStore.get()).summaries ?? []).filter(entry =>
      entry.status === "pending" && (force || Date.parse(entry.nextAt) <= Date.parse(now)));
    for (const summary of due) {
      if (!currentSession()) return sent;
      const current = (roleFollowOf(activeStore.get()).summaries ?? []).find(entry => entry.key === summary.key);
      if (!current || current.status !== "pending") continue;
      const binding = bindingFor(activeStore.get(), current.chatId);
      if (current.appId !== session.appId || !binding || !authorizationMatches(current, binding)) {
        await update(draft => {
          const rf = roleFollowOf(draft);
          draft.roleFollow = { ...rf, summaries: (rf.summaries ?? []).filter(entry => entry.key !== current.key) };
        });
        if (!currentSession()) return sent;
        logDiagnostic("G_NOT_AUTHORIZED", { operation: "follow.summary" });
        continue;
      }
      let claimed = false;
      let exhausted = false;
      await update(draft => {
        const rf = roleFollowOf(draft);
        const summaries = [...(rf.summaries ?? [])];
        const index = summaries.findIndex(entry => entry.key === current.key && entry.status === "pending");
        if (index < 0) return;
        const row = summaries[index];
        exhausted = row.attempts >= ROLE_FOLLOW_SUMMARY_MAX_ATTEMPTS;
        claimed = !exhausted;
        summaries[index] = exhausted ? { ...row, status: "exhausted" }
          : { ...row, status: "sending", attempts: row.attempts + 1, nextAt: now };
        draft.roleFollow = { ...rf, summaries };
      });
      if (!currentSession()) return sent;
      if (exhausted) logDiagnostic("FEISHU_RATE_LIMIT", { operation: "follow.summary", reason: "attempt_limit" });
      if (!claimed) continue;
      const result = await deliver(current);
      if (!currentSession()) return sent;
      if (result === "sent") sent.add(current.key);
      let retryAt: string | undefined;
      await update(draft => {
        const rf = roleFollowOf(draft);
        const summaries = [...(rf.summaries ?? [])];
        const index = summaries.findIndex(entry => entry.key === current.key);
        if (index < 0) return;
        if (result === "sent" || result === "rejected") {
          summaries.splice(index, 1);
        } else if (result === "rate_limited") {
          const row = summaries[index];
          exhausted = row.attempts >= ROLE_FOLLOW_SUMMARY_MAX_ATTEMPTS;
          if (exhausted) {
            summaries[index] = { ...row, status: "exhausted" };
          } else {
            retryAt = new Date(Date.parse(now) + Math.min(60_000, 1000 * 2 ** row.attempts)).toISOString();
            summaries[index] = { ...row, status: "pending", nextAt: retryAt };
          }
        } else {
          summaries[index] = { ...summaries[index], status: "uncertain" };
        }
        draft.roleFollow = { ...rf, summaries };
      });
      if (!currentSession()) return sent;
      if (exhausted) logDiagnostic("FEISHU_RATE_LIMIT", { operation: "follow.summary", reason: "attempt_limit" });
      if (retryAt) scheduleSummaryWake(retryAt);
    }
    const waiting = (roleFollowOf(activeStore.get()).summaries ?? [])
      .filter(entry => entry.status === "pending")
      .sort((a, b) => Date.parse(a.nextAt) - Date.parse(b.nextAt))[0];
    if (waiting) scheduleSummaryWake(waiting.nextAt);
    return sent;
  }

  function flush(force = false): Promise<Set<string>> {
    const session = deps.session();
    if (!session || sessionFailure(session)) return Promise.resolve(new Set());
    if (flushing) return flushing;
    const run = doFlush(force, session).catch(error => {
      if (sessionFailure(session)) return new Set<string>();
      throw error;
    }).finally(() => {
      if (flushing === run) flushing = undefined;
    });
    return flushing = run;
  }

  function stop() {
    clearSummaryTimer();
    flushing = undefined;
  }

  function declaration(): GCapabilitiesV1 | null {
    try {
      return deps.declaration();
    } catch {
      return null;
    }
  }

  function authorizedView(slotId: string) {
    const current = declaration();
    const session = deps.session();
    if (!current || !session || session.appId !== current.appId || sessionFailure(session)) return null;
    const slot = current.roleSlots.find(entry => entry.slotId === slotId);
    if (!slot) return null;
    try {
      return { slot, appId: session.appId, ...followSlotAuthority(current, store().get(), slot) };
    } catch {
      return null;
    }
  }

  function resolveSlot(slotId: string): ResolvedFollowSlot | null {
    const view = authorizedView(slotId);
    // The active App can resolve its declared slot before any followed revision.
    if (!view || (view.revision > 0 && !view.authorized)) return null;
    return { slotId, agentId: view.agentId, displayName: view.slot.displayName };
  }

  function resolveBinding(slotId: string): FollowBindingTarget | null {
    const view = authorizedView(slotId);
    if (!view?.authorized || !view.binding) return null;
    return {
      bindingId: null, agentId: view.binding.agentId, chatId: view.binding.chatId,
      boundAt: view.binding.boundAt, appId: view.appId, revision: view.revision,
    };
  }

  function isCurrentBinding(expected: {
    appId?: string; chatId: string; ownerOpenId?: string; agentId: string; boundAt: string;
  }): boolean {
    if (!deps.isActive()) return false;
    const session = deps.session();
    if (!session) return false;
    if (expected.appId !== undefined && expected.appId !== session.appId) return false;
    const binding = bindingFor(store().get(), expected.chatId);
    return binding !== undefined && binding.agentId === expected.agentId && binding.boundAt === expected.boundAt &&
      (expected.ownerOpenId === undefined || binding.ownerOpenId === expected.ownerOpenId);
  }

  function consumption(outcome: FollowApplyOutcome): FollowConsumption {
    if (outcome.status === "applied" || outcome.status === "duplicate") return "settled";
    return RETRY_REASONS.has(outcome.reason) ? "retry" : "settled";
  }

  const consumer: FollowConsumer = {
    type: G_FOLLOW_EVENT_TYPE,
    payload: GRoleFollowPayloadSchema,
    async consume(event) {
      try {
        const parsed = GRoleFollowPayloadSchema.safeParse(event.payload);
        if (!parsed.success) {
          logDiagnostic("G_INVALID_DATA", { operation: "follow.event" });
          return "settled";
        }
        const outcome = await apply(event);
        if (outcome.status === "rejected" && (outcome.reason === "target" || outcome.reason === "ROLE_OWNED" || outcome.reason === "unavailable") &&
            event.binding !== null && event.binding !== undefined && deps.notifyBlocked &&
            isCurrentBinding(event.binding) && !sessionFailure(event.session ?? null)) {
          const key = "follow-blocked:" + event.appId + ":" + event.producerId + ":" + event.eventId;
          const binding = event.binding;
          const activeStore = store();
          let claimed = false;
          try {
            await activeStore.update(draft => {
              const rf = roleFollowOf(draft);
              const blocked = rf.blocked ?? [];
              if (blocked.includes(key) || store() !== activeStore || sessionFailure(event.session ?? null) ||
                  !isCurrentBinding(binding)) return;
              draft.roleFollow = { ...rf, blocked: [...blocked, key].slice(-1000) };
              claimed = true;
            });
            if (claimed && store() === activeStore && !sessionFailure(event.session ?? null) && isCurrentBinding(binding)) {
              deps.notifyBlocked(binding.chatId, deps.texts().bindingFollowBlocked, key);
            }
          } catch {
            logDiagnostic("INTERNAL", { operation: "follow.blocked" });
          }
        }
        return consumption(outcome);
      } catch {
        logDiagnostic("INTERNAL", { operation: "follow.event" });
        return "retry";
      }
    },
  };

  return { apply, flush, resolveSlot, resolveBinding, isCurrentBinding, consumer, stop };
}
