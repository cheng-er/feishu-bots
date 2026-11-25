import type { ErrorCode } from "../../shared/errors.ts";
import {
  G_FOLLOW_EVENT_TYPE,
  GRoleFollowPayloadSchema,
  applyFollowPlan,
  decideRoleFollow,
  type FollowDecision,
  type FollowEvent,
  type FollowBindingTarget,
  type FollowPlan,
  type FollowRejectReason,
  type GRoleFollowPayload,
  type ResolvedFollowSlot,
} from "../../shared/g-follow.ts";
import type { GCapabilitiesV1 } from "../../shared/g-common.ts";
import type { PluginState } from "../../shared/state.ts";
import { logDiagnostic } from "../diag/log.ts";

export type FollowApplyOutcome =
  | {
    status: "applied"; slotId: string; previousAgentId: string; newAgentId: string; revision: number;
    generation: string; bindings: number; legacyJobs: number; notification: boolean;
  }
  | { status: "duplicate"; slotId: string; revision: number }
  | { status: "rejected"; code: ErrorCode; reason: FollowRejectReason };

export type FollowEventConsumer = {
  readonly type: string;
  readonly payload: typeof GRoleFollowPayloadSchema;
  consume(event: FollowEvent): Promise<void>;
};

export interface FollowControllerDeps {
  store: {
    get(): PluginState;
    update(mutator: (draft: PluginState) => void): Promise<PluginState>;
  };
  clock: { now(): string };
  texts: () => { bindingFollowed: string };
  declaration: () => GCapabilitiesV1 | null;
  session: () => { appId: string } | null;
  inspect: (agentId: string) => Promise<{ archived: boolean } | null>;
  notify: (chatId: string, text: string, key: string) => void;
  isActive: () => boolean;
}

export interface FollowController {
  apply(event: FollowEvent): Promise<FollowApplyOutcome>;
  resolveSlot(slotId: string): ResolvedFollowSlot | null;
  resolveBinding(slotId: string): FollowBindingTarget | null;
  consumer: FollowEventConsumer;
}

const ABORT = Symbol("follow-abort");

function rejected(code: ErrorCode, reason: FollowRejectReason): FollowApplyOutcome {
  return { status: "rejected", code, reason };
}

export function createFollowController(deps: FollowControllerDeps): FollowController {
  function settle(decision: FollowDecision): FollowApplyOutcome {
    if (decision.kind === "duplicate") {
      return { status: "duplicate", slotId: decision.slotId, revision: decision.revision };
    }
    if (decision.kind === "apply") throw new Error("UNEXPECTED_APPLY");
    logDiagnostic(decision.code, { operation: "follow.event" });
    return rejected(decision.code, decision.reason);
  }

  async function apply(event: FollowEvent): Promise<FollowApplyOutcome> {
    if (!deps.isActive()) return rejected("STOPPED", "stopped");
    const declaration = deps.declaration();
    if (!declaration) return rejected("G_NOT_AUTHORIZED", "not_loaded");
    const session = deps.session();
    if (!session) return rejected("STOPPED", "stopped");

    const now = deps.clock.now();
    const first = decideRoleFollow({ declaration, state: deps.store.get(), appId: session.appId, now, event });
    if (first.kind !== "apply") return settle(first);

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

    let applied: FollowPlan | null = null;
    let concurrent: FollowDecision | null = null;
    try {
      await deps.store.update(draft => {
        const fresh = decideRoleFollow({
          declaration, state: draft, appId: session.appId, now: deps.clock.now(), event,
        });
        if (fresh.kind !== "apply") {
          concurrent = fresh;
          throw ABORT;
        }
        applyFollowPlan(draft, fresh.plan, deps.clock.now());
        applied = fresh.plan;
      });
    } catch (error) {
      if (error === ABORT && concurrent) return settle(concurrent);
      logDiagnostic("INTERNAL", { operation: "follow.state" });
      return rejected("INTERNAL", "state");
    }
    if (!applied) {
      logDiagnostic("INTERNAL", { operation: "follow.state" });
      return rejected("INTERNAL", "state");
    }

    const plan: FollowPlan = applied;
    let notification = false;
    for (const binding of plan.bindings) {
      const text = deps.texts().bindingFollowed
        .replace("{{target}}", plan.displayName)
        .replace("{{count}}", String(plan.legacyJobs));
      try {
        deps.notify(binding.chatId, text, "follow:" + plan.eventKey + ":" + binding.chatId);
        notification = true;
      } catch {
        logDiagnostic("INTERNAL", { operation: "follow.notify" });
      }
    }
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

  function declaration(): GCapabilitiesV1 | null {
    try {
      return deps.declaration();
    } catch {
      return null;
    }
  }

  function resolveSlot(slotId: string): ResolvedFollowSlot | null {
    const current = declaration();
    const slot = current?.roleSlots.find(entry => entry.slotId === slotId);
    if (!current || !slot) return null;
    try {
      const persisted = (deps.store.get().roleFollow?.slots ?? []).find(entry => entry.slotId === slotId);
      return { slotId, agentId: persisted?.agentId ?? slot.agentId, displayName: slot.displayName };
    } catch {
      return null;
    }
  }

  function resolveBinding(slotId: string): FollowBindingTarget | null {
    const current = declaration();
    const declared = current?.bindings.find(entry => entry.followSlotId === slotId);
    const resolved = resolveSlot(slotId);
    if (!declared || !resolved) return null;
    try {
      const binding = deps.store.get().bindings.find(entry => entry.chatId === declared.chatId);
      if (!binding || binding.agentId !== resolved.agentId) return null;
      return { bindingId: null, agentId: binding.agentId, chatId: binding.chatId, boundAt: binding.boundAt };
    } catch {
      return null;
    }
  }

  const consumer: FollowEventConsumer = {
    type: G_FOLLOW_EVENT_TYPE,
    payload: GRoleFollowPayloadSchema,
    async consume(event) {
      try {
        await apply(event);
      } catch {
        logDiagnostic("INTERNAL", { operation: "follow.event" });
      }
    },
  };

  return { apply, resolveSlot, resolveBinding, consumer };
}
