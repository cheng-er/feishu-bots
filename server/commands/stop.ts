import type { Binding, Job, StopRequestRecord } from "../../shared/state.ts";
import { fillTemplate, type NoticeTone } from "../../shared/card-kit.ts";
import { stopCommand } from "../../shared/i18n/zh-CN.ts";
import { backoff } from "../core/backoff.ts";
import { cardUuid } from "../core/jobs.ts";
import { noticeCard } from "../core/render.ts";
import { jobMatchesBinding } from "../core/status-card.ts";
import type { NormalizedMessage } from "../core/types.ts";
import type { FeishuChannel } from "../channel/feishu/feishu-channel.ts";
import { createMessageThreadTarget } from "../channel/feishu/thread-reply.ts";
import { logDiagnostic } from "../diag/log.ts";
import { wait, type TimerClock } from "../paseo/deadline.ts";
import type { StopTurnOrigin } from "../paseo/agents.ts";

// G2 section B: stop is a local command. It never prompts the agent.
export const STOP_COMMAND = stopCommand;
export const STOP_CANCEL_TIMEOUT_MS = 15_000;
export const STOP_VERIFY_TIMEOUT_MS = 15_000;
export const STOP_VERIFY_POLL_MS = 250;
export const STOP_REQUEST_LIMIT = 200;
export const STOP_REQUEST_TTL_MS = 24 * 60 * 60 * 1000;

export type StopResult = "stopIdle" | "stopChanged" | "stopDone" | "stopUncertain" | "stopUnverified" | "stopRecordFailed";

export function stopReceipt(result: StopResult, texts: Record<StopResult | "stopDoneQueue" | "stopQueueOnly", string>, count: number): string {
  if (!count) return texts[result];
  if (result === "stopDone") return fillTemplate(texts.stopDoneQueue, { count });
  const cancelled = fillTemplate(texts.stopQueueOnly, { count });
  return result === "stopIdle" ? cancelled : texts[result] + "\n" + cancelled;
}

export type StopSnapshot = {
  archived: boolean;
  busy: boolean;
  activeTurnId: string | null;
};

export interface StopAgent {
  stopSnapshot(agentId: string, signal?: AbortSignal): Promise<StopSnapshot | null>;
  turnOf(
    agentId: string,
    after: { epoch: string; seq: number },
    requestId: string,
    signal?: AbortSignal,
  ): Promise<string | null>;
  turnOrigin?(
    agentId: string,
    after: { epoch: string; seq: number },
    requestId: string,
    signal?: AbortSignal,
  ): Promise<StopTurnOrigin>;
  cancelAgent(agentId: string, signal?: AbortSignal): Promise<void>;
}

export function turnHasStopped(snapshot: StopSnapshot, turnId: string): boolean {
  return !snapshot.archived && (!snapshot.busy ||
    (snapshot.activeTurnId !== null && snapshot.activeTurnId !== turnId));
}

export type StopDecision =
  | { kind: "cancel"; job: Job; turnId: string }
  | { kind: "result"; result: StopResult };

export function isStopCommand(text: string): boolean {
  return text.trim() === STOP_COMMAND;
}

export function stopRequestKey(appId: string, messageId: string): string {
  return JSON.stringify([appId, messageId]);
}

export function hasStopRequest(
  records: readonly StopRequestRecord[],
  appId: string,
  messageId: string,
  now: string,
): boolean {
  const current = Date.parse(now);
  return records.some(record => record.appId === appId && record.messageId === messageId &&
    (!Number.isFinite(current) || !Number.isFinite(Date.parse(record.createdAt)) ||
      current - Date.parse(record.createdAt) < STOP_REQUEST_TTL_MS));
}

export function rememberStopRequest(
  records: readonly StopRequestRecord[],
  appId: string,
  messageId: string,
  now: string,
): StopRequestRecord[] {
  const current = Date.parse(now);
  const kept = records.filter(record => {
    if (record.appId === appId && record.messageId === messageId) return false;
    const createdAt = Date.parse(record.createdAt);
    return !Number.isFinite(current) || !Number.isFinite(createdAt) ||
      current - createdAt < STOP_REQUEST_TTL_MS;
  });
  kept.push({ appId, messageId, createdAt: now });
  return kept.slice(Math.max(0, kept.length - STOP_REQUEST_LIMIT));
}

export function isStopEventExpired(createdAt: string, now: string): boolean {
  // Feishu create_time is epoch milliseconds; "0" means unknown, not 1970.
  const eventTime = /^\d+$/.test(createdAt) ? Number(createdAt) : Date.parse(createdAt);
  const current = Date.parse(now);
  if (!Number.isFinite(eventTime) || eventTime <= 0 || !Number.isFinite(current)) return false;
  return current - eventTime >= STOP_REQUEST_TTL_MS;
}

// A turn can be attributed only to jobs this binding generation recorded and actually started.
// A stopped job is terminal even if the host still reports its turn as busy.
export function stopCandidates(binding: Binding, jobs: readonly Job[], generation?: string): Job[] {
  const boundAt = Date.parse(binding.boundAt);
  if (!Number.isFinite(boundAt)) return [];
  return jobs.filter(job => {
    if (job.stoppedAt !== undefined) return false;
    if (job.dispatch !== "sending" && job.dispatch !== "sent") return false;
    // A queued final reply is still stoppable; sent or failed replies are settled.
    if (job.reply !== null && job.reply.state !== "pending") return false;
    if (job.after === null) return false;
    return jobMatchesBinding(job, binding, generation);
  }).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
}

export function pendingStopCandidate(binding: Binding, jobs: readonly Job[], generation?: string): Job | null {
  const boundAt = Date.parse(binding.boundAt);
  if (!Number.isFinite(boundAt)) return null;
  for (const job of jobs) {
    if (job.stoppedAt !== undefined || job.supersededBy !== undefined || job.turnEnded !== undefined) continue;
    if (job.dispatch !== "pending") continue;
    if (job.reply !== null && job.reply.state !== "pending") continue;
    if (!jobMatchesBinding(job, binding, generation)) continue;
    return job;
  }
  return null;
}

export function decideStop(
  binding: Binding,
  jobs: readonly Job[],
  snapshot: StopSnapshot | null,
  turnIds: ReadonlyMap<string, string | null>,
  generation?: string,
): StopDecision {
  const candidates = stopCandidates(binding, jobs, generation);
  if (!snapshot || snapshot.archived) return { kind: "result", result: "stopChanged" };
  if (!snapshot.busy) {
    // Only a job whose turn the host can still attribute counts as started and exited.
    const started = candidates.some(job => job.stoppedAt === undefined && turnIds.get(job.id) != null);
    return { kind: "result", result: started ? "stopDone" : "stopIdle" };
  }
  if (!snapshot.activeTurnId) return { kind: "result", result: "stopChanged" };
  for (const job of candidates) {
    const turnId = turnIds.get(job.id) ?? null;
    if (turnId !== null && turnId === snapshot.activeTurnId) return { kind: "cancel", job, turnId };
  }
  return { kind: "result", result: "stopChanged" };
}

const DEFAULT_TIMEOUTS = {
  cancelMs: STOP_CANCEL_TIMEOUT_MS,
  verifyMs: STOP_VERIFY_TIMEOUT_MS,
  pollMs: STOP_VERIFY_POLL_MS,
};

type Expired = { kind: "expired" };
type Timed<T> = { kind: "value"; value: T } | Expired;

function timerDeadline(ms: number, clock: TimerClock, signal?: AbortSignal) {
  let handle: unknown;
  let abort: (() => void) | undefined;
  const expired = new Promise<Expired>(resolve => {
    if (signal?.aborted) {
      resolve({ kind: "expired" });
      return;
    }
    handle = clock.setTimeout(() => resolve({ kind: "expired" }), Math.max(0, ms));
    abort = () => resolve({ kind: "expired" });
    signal?.addEventListener("abort", abort, { once: true });
  });
  return {
    expired,
    cancel() {
      clock.clearTimeout(handle);
      if (abort) signal?.removeEventListener("abort", abort);
    },
  };
}

export async function executeStop(input: {
  binding: Binding;
  generation?: string;
  jobs: readonly Job[];
  reloadJobs?: () => readonly Job[];
  agent: StopAgent;
  clock: TimerClock & { now(): string };
  signal?: AbortSignal;
  stillCurrent: () => boolean;
  timeouts?: Partial<typeof DEFAULT_TIMEOUTS>;
  stopPending?: (job: Job) => Promise<StopResult | null | void> | StopResult | null | void;
  prepareCancel?: (job: Job, turnId: string) => Promise<StopResult | null>;
  checkCancel?: (job: Job) => StopResult | null;
  onStopped?: (job: Job) => Promise<StopResult | void> | void;
}): Promise<StopResult> {
  const timeouts = { ...DEFAULT_TIMEOUTS, ...input.timeouts };
  const { binding, agent, signal, stillCurrent } = input;
  if (!stillCurrent()) return "stopChanged";

  let activeJobs: readonly Job[] = input.jobs;
  if (input.stopPending) {
    const pending = pendingStopCandidate(binding, activeJobs, input.generation);
    if (pending) {
      try {
        const outcome = await input.stopPending(pending);
        if (outcome !== null) return outcome ?? "stopDone";
      } catch {
        return stillCurrent() ? "stopRecordFailed" : "stopChanged";
      }
      if (!stillCurrent()) return "stopChanged";
      if (input.reloadJobs) activeJobs = input.reloadJobs();
    }
  }

  let snapshot: StopSnapshot | null;
  try {
    snapshot = await agent.stopSnapshot(binding.agentId, signal);
  } catch {
    return stillCurrent() ? "stopUncertain" : "stopChanged";
  }
  if (!stillCurrent()) return "stopChanged";

  const turnIds = new Map<string, string | null>();
  let unknownOrigin = false;
  if (snapshot && !snapshot.archived) {
    const turnOrigin = agent.turnOrigin;
    for (const job of stopCandidates(binding, activeJobs, input.generation)) {
      try {
        if (turnOrigin) {
          const origin = await turnOrigin(binding.agentId, job.after!, job.id, signal);
          if (origin.kind === "ours") {
            turnIds.set(job.id, origin.turnId);
          } else {
            turnIds.set(job.id, null);
            if (origin.kind === "unknown") unknownOrigin = true;
          }
        } else {
          turnIds.set(job.id, await agent.turnOf(binding.agentId, job.after!, job.id, signal));
        }
      } catch {
        return stillCurrent() ? "stopUncertain" : "stopChanged";
      }
      if (!stillCurrent()) return "stopChanged";
    }
  }

  const decision = decideStop(binding, activeJobs, snapshot, turnIds, input.generation);
  if (decision.kind === "result" && decision.result !== "stopDone") {
    if (decision.result === "stopChanged" && unknownOrigin) return "stopUnverified";
    return decision.result;
  }

  // G2b: only a positively confirmed stop reports its job to the caller. The cancel
  // path names the job directly; an idle "done" uses the newest attributed turn.
  const stoppedJob = (): Job | null => {
    if (decision.kind === "cancel") return decision.job;
    return stopCandidates(binding, activeJobs, input.generation).find(job => turnIds.get(job.id) != null) ?? null;
  };
  const confirmStopped = async (): Promise<StopResult> => {
    const job = stoppedJob();
    if (job !== null && input.onStopped) return await input.onStopped(job) ?? "stopDone";
    return "stopDone";
  };

  if (decision.kind === "cancel" && input.prepareCancel) {
    const result = await input.prepareCancel(decision.job, decision.turnId);
    if (result !== null) return result;
    if (!stillCurrent()) return "stopChanged";
  }

  // Refresh after attribution before confirming completion or checking whether cancel is safe.
  let current: StopSnapshot | null;
  try {
    current = await agent.stopSnapshot(binding.agentId, signal);
  } catch {
    return stillCurrent() ? "stopUncertain" : "stopChanged";
  }
  if (!stillCurrent()) return "stopChanged";
  if (!current || current.archived) return "stopUncertain";
  if (!current.busy) return confirmStopped();
  if (decision.kind === "result") {
    const liveTurn = current.activeTurnId;
    return liveTurn !== null && ![...turnIds.values()].includes(liveTurn) ? confirmStopped() : "stopUncertain";
  }
  if (current.activeTurnId !== decision.turnId) return "stopChanged";
  const blocked = input.checkCancel?.(decision.job);
  if (blocked) return blocked;

  // No await between the checks above and this call.
  const cancelDeadline = timerDeadline(timeouts.cancelMs, input.clock, signal);
  try {
    const outcome: Timed<void> = await Promise.race([
      agent.cancelAgent(binding.agentId, signal).then(() => ({ kind: "value" as const, value: undefined })),
      cancelDeadline.expired,
    ]);
    if (outcome.kind === "expired") return stillCurrent() ? "stopUncertain" : "stopChanged";
  } catch {
    return stillCurrent() ? "stopUncertain" : "stopChanged";
  } finally {
    cancelDeadline.cancel();
  }
  if (!stillCurrent()) return "stopChanged";

  // R5/R8: the whole verification budget runs on the injected timers.
  const budget = timerDeadline(timeouts.verifyMs, input.clock, signal);
  try {
    for (;;) {
      let outcome: Timed<StopSnapshot | null>;
      try {
        outcome = await Promise.race([
          agent.stopSnapshot(binding.agentId, signal).then(value => ({ kind: "value" as const, value })),
          budget.expired,
        ]);
      } catch {
        return stillCurrent() ? "stopUncertain" : "stopChanged";
      }
      if (outcome.kind === "expired") return stillCurrent() ? "stopUncertain" : "stopChanged";
      if (!stillCurrent()) return "stopChanged";
      const live = outcome.value;
      if (!live) return "stopUncertain";
      if (turnHasStopped(live, decision.turnId)) return confirmStopped();
      // Running with no turn id (or still the checked turn) is not proof that this turn stopped.
      const pollAbort = new AbortController();
      const pollSignal = signal ? AbortSignal.any([signal, pollAbort.signal]) : pollAbort.signal;
      try {
        const waited: Timed<void> = await Promise.race([
          wait(Math.max(1, timeouts.pollMs), pollSignal, input.clock).then(() => ({ kind: "value" as const, value: undefined })),
          budget.expired,
        ]);
        if (waited.kind === "expired") return stillCurrent() ? "stopUncertain" : "stopChanged";
      } catch {
        return stillCurrent() ? "stopUncertain" : "stopChanged";
      } finally {
        pollAbort.abort();
      }
    }
  } finally {
    budget.cancel();
  }
}

export async function deliverStopNotice(input: {
  source: Pick<FeishuChannel, "sendCard"> | undefined;
  chatId: string;
  text: string;
  key: string;
  tone: NoticeTone;
  message?: Pick<NormalizedMessage, "chatId" | "chatType" | "messageId" | "threadId" | "rootId">;
  clock: TimerClock;
  signal: AbortSignal;
  stillCurrent: () => boolean;
}): Promise<void> {
  if (!input.source || input.signal.aborted || !input.stillCurrent()) return;
  const replyTo = input.message ? createMessageThreadTarget(input.message) : undefined;
  const card = noticeCard(input.text, input.tone);
  const uuid = cardUuid(input.key, 0);
  try {
    for (let attempt = 0; attempt < 3 && !input.signal.aborted; attempt++) {
      if (!input.stillCurrent()) return;
      const result = await input.source.sendCard(input.chatId, card, uuid, {
        beforePost: input.stillCurrent,
        ...(replyTo ? { replyTo } : {}),
      });
      if (input.signal.aborted || result.kind === "sent") return;
      if (result.kind === "rejected") {
        logDiagnostic("FEISHU_REJECTED", { operation: "notice" });
        return;
      }
      const limited = result.kind === "rate_limited";
      if (attempt === 2) {
        logDiagnostic(limited ? "FEISHU_RATE_LIMIT" : "SEND_UNCERTAIN", { operation: "notice" });
        return;
      }
      const delay = backoff(attempt);
      await wait(limited ? Math.min(10_000, result.retryAfterMs ?? delay) : delay, input.signal, input.clock);
    }
  } catch {
    if (!input.signal.aborted && input.stillCurrent()) logDiagnostic("INTERNAL", { operation: "notice" });
  }
}
