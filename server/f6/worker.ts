import type { GroupCreation } from "../../shared/state.ts";
import { UserFacingError, type ErrorCode } from "../core/errors.ts";
import { applyGroupCreateResult, applyGroupMemberResult, markGroupCreationForReview } from "../core/group-create.ts";
import type { ChatHasMemberResult, CreateChatResult, GroupCreatePort } from "../core/types.ts";
import { logDiagnostic } from "../diag/log.ts";
import { isConnectionError, type AgentPort } from "../paseo/agents.ts";
import { wait, type TimerClock } from "../paseo/deadline.ts";
import type { StateStore } from "../store/state-store.ts";

const MEMBER_RETRY_DELAYS_MS = [0, 1000, 2000] as const;
const MEMBER_CHECK_DEADLINE_MS = 15_000;

export type GroupWorkerClock = TimerClock & { now(): string };

export type GroupWorkerPort = Pick<AgentPort, "snapshot"> & { connected?(): boolean };

export interface GroupWorkerContext {
  generation: number;
  store: StateStore;
  channel: GroupCreatePort;
  port: GroupWorkerPort;
  appId: string;
  sessionSignal: AbortSignal;
  workerAbort: AbortController;
  operationId: string;
  revision: number;
}

export interface GroupWorkerDeps {
  clock: GroupWorkerClock;
  isSessionCurrent(generation: number, store: StateStore, appId: string): boolean;
  onStoreError(code: ErrorCode): void;
}

/** Runs and fences async F6 Feishu HTTP creation and member verification tasks. */
export function createGroupWorker(deps: GroupWorkerDeps) {
  const active = new Map<string, AbortController>();
  const inflight = new Set<Promise<void>>();

  function isContextValid(ctx: GroupWorkerContext): boolean {
    return !ctx.sessionSignal.aborted
      && !ctx.workerAbort.signal.aborted
      && deps.isSessionCurrent(ctx.generation, ctx.store, ctx.appId);
  }

  function reportStoreFailure(ctx: GroupWorkerContext, error: unknown, operation: string) {
    if (!isContextValid(ctx)) return;
    const code: ErrorCode = error instanceof UserFacingError ? error.code : "STORE_CORRUPT";
    deps.onStoreError(code);
    logDiagnostic(code, { operation });
  }

  async function checkAgentSnapshot(
    ctx: GroupWorkerContext,
    agentId: string,
    signal: AbortSignal,
  ): Promise<"ok" | "gone" | "unavailable" | "aborted"> {
    if (!isContextValid(ctx) || signal.aborted) return "aborted";
    if (ctx.port.connected?.() === false) return "unavailable";
    try {
      const snapshot = await ctx.port.snapshot(agentId, signal);
      if (!isContextValid(ctx) || signal.aborted) return "aborted";
      return !snapshot || snapshot.archived ? "gone" : "ok";
    } catch (error) {
      if (!isContextValid(ctx) || signal.aborted) return "aborted";
      if (!isConnectionError(error) && !(error instanceof UserFacingError && error.code === "PASEO_UNAVAILABLE")) {
        logDiagnostic("PASEO_UNAVAILABLE", { operation: "f6.snapshot" });
      }
      return "unavailable";
    }
  }

  async function markReview(ctx: GroupWorkerContext, code: ErrorCode): Promise<void> {
    if (!isContextValid(ctx)) return;
    try {
      await ctx.store.update(draft => {
        if (!isContextValid(ctx)) return;
        const change = markGroupCreationForReview(
          draft,
          { operationId: ctx.operationId, revision: ctx.revision },
          code,
          deps.clock.now(),
        );
        if (change.kind === "updated") Object.assign(draft, change.state);
      });
    } catch (error) {
      reportStoreFailure(ctx, error, "f6.markReview");
    }
  }

  async function run(
    initialCtx: GroupWorkerContext,
    initialOp: GroupCreation,
    options?: { checkAgentFirst?: boolean },
  ): Promise<void> {
    let ctx = initialCtx;
    let op = initialOp;

    if (op.state === "creating") {
      if (!isContextValid(ctx)) return;
      const createSignal = AbortSignal.any([ctx.sessionSignal, ctx.workerAbort.signal]);
      let createResult: CreateChatResult;
      try {
        createResult = await ctx.channel.createChat(
          { name: op.name, openId: op.openId, uuid: op.uuid },
          createSignal,
        );
      } catch {
        if (!isContextValid(ctx)) return;
        logDiagnostic("F6_CREATE_UNCERTAIN", { operation: "f6.createChat" });
        createResult = { kind: "unknown", code: "F6_CREATE_UNCERTAIN" };
      }

      if (!isContextValid(ctx)) return;

      let nextOp: GroupCreation | null = null;
      try {
        await ctx.store.update(draft => {
          if (!isContextValid(ctx)) return;
          const now = deps.clock.now();
          const change = applyGroupCreateResult(
            draft,
            { operationId: ctx.operationId, revision: ctx.revision },
            createResult,
            now,
          );
          if (change.kind === "updated") {
            Object.assign(draft, change.state);
            nextOp = change.operation;
            return;
          }
          // If the record already moved to review while this worker remained current, preserve chatId safely.
          if (createResult.kind === "created") {
            const index = draft.groupCreations.findIndex(item => item.id === ctx.operationId);
            const current = index >= 0 ? draft.groupCreations[index] : undefined;
            if (
              current
              && current.appId === ctx.appId
              && draft.f6AppId === ctx.appId
              && current.state === "needs_reconciliation"
              && current.chatId === null
            ) {
              const updated: GroupCreation = {
                ...current,
                chatId: createResult.chatId,
                external: createResult.external,
                code: createResult.external === true ? "F6_EXTERNAL_CHAT" : current.code,
                updatedAt: now,
                revision: current.revision + 1,
              };
              const list = [...draft.groupCreations];
              list[index] = updated;
              draft.groupCreations = list;
            }
          }
        });
      } catch (error) {
        reportStoreFailure(ctx, error, "f6.saveChat");
        return;
      }

      if (!nextOp) return;
      op = nextOp;
      if (op.state !== "checking_member") return;
      ctx = { ...ctx, revision: op.revision };
    }

    if (op.state !== "checking_member" || op.chatId === null) return;
    if (!isContextValid(ctx)) return;

    const deadlineAbort = new AbortController();
    let deadlineTimer: unknown | undefined = deps.clock.setTimeout(() => {
      deadlineTimer = undefined;
      deadlineAbort.abort();
    }, MEMBER_CHECK_DEADLINE_MS);

    function clearDeadline() {
      if (deadlineTimer !== undefined) {
        deps.clock.clearTimeout(deadlineTimer);
        deadlineTimer = undefined;
      }
    }

    ctx.sessionSignal.addEventListener("abort", clearDeadline, { once: true });
    ctx.workerAbort.signal.addEventListener("abort", clearDeadline, { once: true });
    const checkSignal = AbortSignal.any([ctx.sessionSignal, ctx.workerAbort.signal, deadlineAbort.signal]);

    try {
      if (options?.checkAgentFirst) {
        const availability = await checkAgentSnapshot(ctx, op.agentId, checkSignal);
        if (availability === "aborted") {
          if (isContextValid(ctx) && deadlineAbort.signal.aborted) {
            await markReview(ctx, "PASEO_UNAVAILABLE");
          }
          return;
        }
        if (availability !== "ok") {
          await markReview(ctx, availability === "gone" ? "AGENT_GONE" : "PASEO_UNAVAILABLE");
          return;
        }
      }

      let lastResult: ChatHasMemberResult = { kind: "unknown", code: "F6_MEMBER_UNCONFIRMED" };
      for (let attempt = 0; attempt < MEMBER_RETRY_DELAYS_MS.length; attempt++) {
        if (attempt > 0) {
          try {
            await wait(MEMBER_RETRY_DELAYS_MS[attempt], checkSignal, deps.clock);
          } catch {
            if (!isContextValid(ctx)) return;
            lastResult = { kind: "unknown", code: "F6_MEMBER_UNCONFIRMED" };
            break;
          }
        }
        if (!isContextValid(ctx)) return;
        if (deadlineAbort.signal.aborted) {
          lastResult = { kind: "unknown", code: "F6_MEMBER_UNCONFIRMED" };
          break;
        }
        let result: ChatHasMemberResult;
        try {
          result = await ctx.channel.chatHasMember(op.chatId, op.openId, checkSignal);
        } catch {
          if (!isContextValid(ctx)) return;
          result = { kind: "unknown", code: "F6_MEMBER_UNCONFIRMED" };
        }
        if (!isContextValid(ctx)) return;
        lastResult = result;
        if (result.kind !== "absent") break;
      }

      if (lastResult.kind === "present") {
        const availability = await checkAgentSnapshot(ctx, op.agentId, checkSignal);
        if (availability === "aborted") {
          if (isContextValid(ctx) && deadlineAbort.signal.aborted) {
            await markReview(ctx, "PASEO_UNAVAILABLE");
          }
          return;
        }
        if (availability !== "ok") {
          await markReview(ctx, availability === "gone" ? "AGENT_GONE" : "PASEO_UNAVAILABLE");
          return;
        }
      }

      if (!isContextValid(ctx)) return;
      try {
        await ctx.store.update(draft => {
          if (!isContextValid(ctx)) return;
          const change = applyGroupMemberResult(
            draft,
            { operationId: ctx.operationId, revision: ctx.revision },
            lastResult,
            deps.clock.now(),
          );
          if (change.kind === "updated") Object.assign(draft, change.state);
        });
      } catch (error) {
        reportStoreFailure(ctx, error, "f6.commitMember");
      }
    } finally {
      clearDeadline();
      ctx.sessionSignal.removeEventListener("abort", clearDeadline);
      ctx.workerAbort.signal.removeEventListener("abort", clearDeadline);
    }
  }

  function launch(
    ctx: Omit<GroupWorkerContext, "workerAbort">,
    op: GroupCreation,
    options?: { checkAgentFirst?: boolean },
  ) {
    active.get(op.id)?.abort();
    const workerAbort = new AbortController();
    active.set(op.id, workerAbort);
    const fullCtx: GroupWorkerContext = { ...ctx, workerAbort };
    const task = run(fullCtx, op, options)
      .catch(error => {
        if (isContextValid(fullCtx)) {
          logDiagnostic("INTERNAL", {
            operation: "f6.worker",
            error: error instanceof Error ? error.name : typeof error,
          });
        }
      })
      .finally(() => {
        if (active.get(op.id) === workerAbort) active.delete(op.id);
        inflight.delete(task);
      });
    inflight.add(task);
  }

  function cancel(operationId: string) {
    const controller = active.get(operationId);
    if (!controller) return;
    active.delete(operationId);
    controller.abort();
  }

  function stop(): Promise<unknown> {
    for (const controller of active.values()) controller.abort();
    active.clear();
    return Promise.allSettled([...inflight]);
  }

  return { launch, cancel, stop };
}
