import type { Job } from "../../shared/state.ts";
import { backoff } from "../core/backoff.ts";
import { logDiagnostic } from "../diag/log.ts";

export const DISPATCH_MAX_ATTEMPTS = 8;

export type DispatchStage = "submitted" | "snapshot" | "tail" | "send" | "turnOf" | "stopSnapshot";

export type DispatchFailureOutcome =
  | { kind: "exhausted" }
  | { kind: "retry"; delay: number };

/**
 * Records a non-connection dispatch error using closed error code + structured fields only
 * (never error.message) and computes exponential backoff. Only pending jobs can exhaust into
 * failDispatch; sending jobs keep backing off so replies are never dropped or duplicated.
 */
export function recordDispatchFailure(
  pendingAttempts: Map<string, number>,
  sendingAttempts: Map<string, number>,
  job: Pick<Job, "id" | "dispatch">,
  stage: DispatchStage,
  error: unknown,
): DispatchFailureOutcome {
  const rawName = error instanceof Error ? error.name : typeof error;
  const errorName = /^[A-Za-z0-9_.-]{1,64}$/.test(rawName) ? rawName : "Error";
  if (job.dispatch === "pending") {
    const attempt = (pendingAttempts.get(job.id) ?? 0) + 1;
    pendingAttempts.set(job.id, attempt);
    logDiagnostic("AGENT_UNAVAILABLE", { operation: "dispatch", stage, attempt, errorName });
    if (attempt > DISPATCH_MAX_ATTEMPTS) return { kind: "exhausted" };
    return { kind: "retry", delay: backoff(attempt - 1) };
  }
  const attempt = (sendingAttempts.get(job.id) ?? 0) + 1;
  sendingAttempts.set(job.id, attempt);
  logDiagnostic("AGENT_UNAVAILABLE", { operation: "dispatch", stage, attempt, errorName });
  return { kind: "retry", delay: backoff(attempt - 1) };
}
