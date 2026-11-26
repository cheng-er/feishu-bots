import type { Job, PluginState, Reply } from "../../shared/state.ts";
import type { NormalizedMessage, SendResult } from "./types.ts";
import { backoff } from "./backoff.ts";
import { isBlank } from "./text.ts";

export const MAX_REPLY_ATTEMPTS = 50;

function timestamp(now: string): number {
  const time = Date.parse(now);
  if (!Number.isFinite(time)) throw new Error("INVALID_TIME");
  return time;
}

function truncate(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const splitsPair = /[\uD800-\uDBFF]/.test(text[limit - 1]) && /[\uDC00-\uDFFF]/.test(text[limit]);
  return text.slice(0, splitsPair ? limit - 1 : limit);
}

export function cardUuid(jobId: string, cardIndex: number): string {
  const key = jobId + ":" + cardIndex;
  if (key.length <= 50) return key;
  // FNV-1a over UTF-8, with a separate namespace from the literal keys ending in :index.
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(key)) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  }
  return "fb-" + hash.toString(16).padStart(16, "0");
}

export function createJob(message: NormalizedMessage, agentId: string, now: string): Job {
  timestamp(now);
  const job = { id: message.messageId, chatId: message.chatId, agentId, text: truncate(message.text, 12000),
    createdAt: now, dispatch: "pending" as const, after: null, reply: null, card: null };
  // Text jobs keep their historical shape; the store schema fills media on write.
  return (message.media ? { ...job, media: null } : job) as Job;
}

export function markSending(job: Job, after: NonNullable<Job["after"]>): Job {
  if (job.dispatch !== "pending") throw new Error("ILLEGAL_TRANSITION");
  return { ...job, dispatch: "sending", after };
}

export function markSent(job: Job): Job {
  if (job.dispatch !== "sending") throw new Error("ILLEGAL_TRANSITION");
  return { ...job, dispatch: "sent" };
}

export function markDispatchFailed(job: Job): Job {
  if (job.dispatch !== "pending" && job.dispatch !== "sending") throw new Error("ILLEGAL_TRANSITION");
  return { ...job, dispatch: "failed", after: null };
}

export function queueReply(job: Job, text: string, now: string, outcome: Reply["outcome"] = "reply"): Job {
  if ((job.dispatch !== "sent" && job.dispatch !== "failed") || job.reply !== null) throw new Error("ILLEGAL_TRANSITION");
  timestamp(now);
  const content = truncate(text, 60000);
  if (isBlank(content)) throw new Error("EMPTY_REPLY");
  return { ...job, reply: { text: content, state: "pending", attempts: 0, cardsSent: 0,
    nextAt: now, code: null, messageId: null, outcome } };
}

export function applySendResult(job: Job, result: SendResult, now: string): Job {
  return applyCardResult(job, 0, 1, result, now);
}

export function applyCardResult(job: Job, cardIndex: number, totalCards: number, result: SendResult, now: string): Job {
  const time = timestamp(now);
  const reply = job.reply;
  if (!reply || !Number.isInteger(totalCards) || totalCards < 1 || totalCards > 100 ||
      !Number.isInteger(cardIndex) || cardIndex < 0 || cardIndex >= totalCards) throw new Error("ILLEGAL_TRANSITION");
  // The single-card API is idempotent on terminal replies, including a replay of index zero.
  if (totalCards === 1 && reply.state === "sent" && reply.cardsSent === 1) return job;
  if (cardIndex !== reply.cardsSent) throw new Error("ILLEGAL_TRANSITION");
  if (reply.state !== "pending") return job;
  const next: Reply = { ...reply };
  if (result.kind === "sent") {
    next.cardsSent = cardIndex + 1;
    if (cardIndex === 0) next.messageId = result.messageId;
    if (next.cardsSent === totalCards) {
      next.state = "sent";
      next.code = null;
    } else {
      next.nextAt = now;
    }
  } else if (result.kind === "rejected") {
    next.state = "failed";
    next.code = result.code;
  } else {
    // Older pending snapshots may already exceed the cap. Preserve their count.
    if (next.attempts < MAX_REPLY_ATTEMPTS) next.attempts += 1;
    const thirdUnknown = result.kind === "unknown" && reply.code === "UNKNOWN_2"
      && reply.attempts < MAX_REPLY_ATTEMPTS;
    if (thirdUnknown || next.attempts >= MAX_REPLY_ATTEMPTS) {
      next.state = "failed";
      next.code = thirdUnknown ? "SEND_UNCERTAIN" : "FEISHU_RATE_LIMIT";
      return { ...job, reply: next };
    }
    // Pending code preserves the unknown count across rate limits and restarts.
    if (result.kind === "unknown") {
      next.code = reply.code === "UNKNOWN_1" ? "UNKNOWN_2" : "UNKNOWN_1";
    }
    const hint = result.kind === "rate_limited" ? result.retryAfterMs ?? 0 : 0;
    const requested = Number.isFinite(hint) ? Math.min(3600000, Math.max(0, hint)) : 0;
    next.nextAt = new Date(time + Math.max(requested, backoff(reply.attempts))).toISOString();
  }
  return { ...job, reply: next };
}

export function dueReplies(state: PluginState, now: string): Job[] {
  const time = timestamp(now);
  return state.jobs.filter(job =>
    !withoutReply(job) && job.reply?.state === "pending" && Date.parse(job.reply.nextAt) <= time);
}

export function withoutReply(job: Job): boolean {
  return job.supersededBy !== undefined || job.turnEnded === "canceled";
}

export function resumable(state: PluginState): Job[] {
  return state.jobs.filter(job => !withoutReply(job) && (
    job.dispatch === "pending" || job.dispatch === "sending" ||
    (job.dispatch === "sent" && job.reply === null) || job.reply?.state === "pending"));
}

export function canInterrupt(previous: Job, next: Job): boolean {
  return previous.dispatch === "sent" && previous.reply === null && previous.turnEnded === undefined &&
    next.dispatch === "pending" && previous.chatId === next.chatId && previous.agentId === next.agentId &&
    previous.boundAt === next.boundAt && previous.appId === next.appId && previous.ownerOpenId === next.ownerOpenId;
}

export function clearInterrupt(job: Job): Job {
  const { interruptOf, interruptRequested, interruptAttempts, ...next } = job;
  return next;
}

export function settleInterrupt(previous: Job | undefined, next: Job, now: string): { previous: Job | undefined; next: Job } {
  return {
    next: clearInterrupt(next),
    previous: previous && !previous.supersededBy && previous.reply === null &&
      previous.stoppedAt === undefined && previous.turnEnded !== "completed"
      ? { ...previous, supersededBy: { id: next.id, at: now } }
      : previous,
  };
}
