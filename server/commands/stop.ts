import type { Binding, Job } from "../../shared/state.ts";
import { stopCommand } from "../../shared/i18n/zh-CN.ts";
import { wait, within, type TimerClock } from "../paseo/deadline.ts";

// G2 section B: stop is a local command. It never prompts the agent.
export const STOP_COMMAND = stopCommand;
export const STOP_CANCEL_TIMEOUT_MS = 15_000;
export const STOP_VERIFY_TIMEOUT_MS = 15_000;
export const STOP_VERIFY_POLL_MS = 250;

export type StopResult = "stopIdle" | "stopChanged" | "stopDone" | "stopUncertain";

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
  cancelAgent(agentId: string, signal?: AbortSignal): Promise<void>;
}

export type StopDecision =
  | { kind: "cancel"; job: Job; turnId: string }
  | { kind: "result"; result: StopResult };

export function isStopCommand(text: string): boolean {
  return text === STOP_COMMAND;
}

// A turn can be attributed only to jobs this binding generation recorded and actually started.
export function stopCandidates(binding: Binding, jobs: readonly Job[]): Job[] {
  const boundAt = Date.parse(binding.boundAt);
  if (!Number.isFinite(boundAt)) return [];
  return jobs.filter(job => {
    if (job.chatId !== binding.chatId || job.agentId !== binding.agentId) return false;
    if (job.dispatch !== "sending" && job.dispatch !== "sent") return false;
    if (job.reply !== null || job.after === null) return false;
    const createdAt = Date.parse(job.createdAt);
    return Number.isFinite(createdAt) && createdAt >= boundAt;
  }).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
}

export function decideStop(
  binding: Binding,
  jobs: readonly Job[],
  snapshot: StopSnapshot | null,
  turnIds: ReadonlyMap<string, string | null>,
): StopDecision {
  const candidates = stopCandidates(binding, jobs);
  if (!snapshot || snapshot.archived) return { kind: "result", result: "stopChanged" };
  if (!snapshot.busy) return { kind: "result", result: candidates.length > 0 ? "stopDone" : "stopIdle" };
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

export async function executeStop(input: {
  binding: Binding;
  jobs: readonly Job[];
  agent: StopAgent;
  clock: TimerClock & { now(): string };
  signal?: AbortSignal;
  stillCurrent: () => boolean;
  timeouts?: Partial<typeof DEFAULT_TIMEOUTS>;
}): Promise<StopResult> {
  const timeouts = { ...DEFAULT_TIMEOUTS, ...input.timeouts };
  const { binding, agent, signal, stillCurrent } = input;

  let snapshot: StopSnapshot | null;
  try {
    snapshot = await agent.stopSnapshot(binding.agentId, signal);
  } catch {
    return stillCurrent() ? "stopUncertain" : "stopChanged";
  }
  if (!stillCurrent()) return "stopChanged";

  const turnIds = new Map<string, string | null>();
  if (snapshot?.busy && snapshot.activeTurnId) {
    for (const job of stopCandidates(binding, input.jobs)) {
      try {
        turnIds.set(job.id, await agent.turnOf(binding.agentId, job.after!, job.id, signal));
      } catch {
        return stillCurrent() ? "stopUncertain" : "stopChanged";
      }
      if (!stillCurrent()) return "stopChanged";
    }
  }

  const decision = decideStop(binding, input.jobs, snapshot, turnIds);
  if (decision.kind === "result") return decision.result;

  try {
    // Exactly one cancel request. The host interface has no conditional cancel.
    await within(agent.cancelAgent(binding.agentId, signal), timeouts.cancelMs, signal);
  } catch {
    return stillCurrent() ? "stopUncertain" : "stopChanged";
  }
  if (!stillCurrent()) return "stopChanged";

  const deadline = Date.parse(input.clock.now()) + timeouts.verifyMs;
  for (;;) {
    let live: StopSnapshot | null;
    try {
      live = await agent.stopSnapshot(binding.agentId, signal);
    } catch {
      return stillCurrent() ? "stopUncertain" : "stopChanged";
    }
    if (!stillCurrent()) return "stopChanged";
    if (!live) return "stopUncertain";
    // A new turn is the documented check-to-host race; it is not cancelled here.
    if (!live.busy || live.activeTurnId !== decision.turnId) return "stopDone";
    const remaining = deadline - Date.parse(input.clock.now());
    if (remaining <= 0) return "stopUncertain";
    try {
      await wait(Math.min(timeouts.pollMs, remaining), signal, input.clock);
    } catch {
      return stillCurrent() ? "stopUncertain" : "stopChanged";
    }
  }
}
