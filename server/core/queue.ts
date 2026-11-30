import type { Job } from "../../shared/state.ts";
import type { CardAction } from "./types.ts";
import { isResumableJob } from "./jobs.ts";

export const QUEUE_LIMIT = 5;
export const PRIORITIZE_JOB = "prioritize_job";

export function agentQueue(jobs: readonly Job[], agentId: string): Job[] {
  return jobs.filter(job => job.agentId === agentId && job.stoppedAt === undefined &&
    job.legacyResult === undefined && isResumableJob(job));
}

function waiting(job: Job): boolean {
  return job.dispatch === "pending" && job.interruptOf === undefined;
}

export function queueAhead(queue: readonly Job[], job: Job): number {
  return waiting(job) ? Math.max(0, queue.findIndex(row => row.id === job.id)) : 0;
}

export function chatQueueFull(queue: readonly Job[], chatId: string): boolean {
  return queue.slice(1).filter(job => job.chatId === chatId && waiting(job)).length >= QUEUE_LIMIT;
}

export function promoteQueuedJob(jobs: Job[], agentId: string, jobId: string): Job[] {
  const queue = agentQueue(jobs, agentId);
  const job = queue.find(row => row.id === jobId);
  if (!job || !waiting(job) || queue[0] === job) return jobs;
  const next = [...jobs];
  next.splice(next.indexOf(job), 1);
  next.splice(jobs.indexOf(queue[0]), 0, job);
  return next;
}

export function cancelQueuedJobs(jobs: readonly Job[], queue: readonly Job[], matches: (job: Job) => boolean, at: string) {
  const cancelled = new Set(queue.slice(1).filter(job => waiting(job) && matches(job)).map(job => job.id));
  return {
    cancelled: [...cancelled],
    // Both fields already exist in the published format. stoppedAt fences dispatch and replies.
    jobs: jobs.map(job => cancelled.has(job.id) ? { ...job, dispatch: "failed" as const, stoppedAt: at } : job),
  };
}

export type PriorityAction =
  | { kind: "ignore" | "stale" | "forbidden" }
  | { kind: "accept"; job: Job; head: Job };

export function judgePriorityAction(jobs: readonly Job[], action: CardAction): PriorityAction {
  const value = action.value as Record<string, unknown> | null;
  if (value?.action !== PRIORITIZE_JOB) return { kind: "ignore" };
  const job = jobs.find(row => row.id === value.jobId && row.chatId === action.chatId &&
    row.card?.messageId === action.messageId);
  if (!job) return { kind: "stale" };
  if (job.ownerOpenId !== action.operatorOpenId) return { kind: "forbidden" };
  const queue = agentQueue(jobs, job.agentId);
  const head = queue[0];
  if (!head || !queueAhead(queue, job) || head.chatId !== job.chatId ||
      head.appId !== job.appId || head.boundAt !== job.boundAt || head.ownerOpenId !== job.ownerOpenId) {
    return { kind: "stale" };
  }
  return { kind: "accept", job, head };
}
