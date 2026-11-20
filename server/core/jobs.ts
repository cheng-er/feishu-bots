import type { Job, PluginState, Reply } from "../../shared/state.ts";
import type { NormalizedMessage, SendResult } from "./types.ts";
import { backoff } from "./backoff.ts";

export function createJob(message: NormalizedMessage, agentId: string, now: string): Job {
  return { id: message.messageId, chatId: message.chatId, agentId, text: message.text,
    createdAt: now, dispatch: "pending", after: null, reply: null };
}

export function markSending(job: Job, after: NonNullable<Job["after"]>): Job {
  return { ...job, dispatch: "sending", after };
}

export function markSent(job: Job): Job {
  return { ...job, dispatch: "sent" };
}

export function markDispatchFailed(job: Job): Job {
  return { ...job, dispatch: "failed" };
}

export function queueReply(job: Job, text: string, now: string): Job {
  return { ...job, reply: { text, state: "pending", attempts: 0, nextAt: now, code: null, messageId: null } };
}

export function applySendResult(job: Job, result: SendResult, now: string): Job {
  const reply = job.reply;
  if (reply?.state !== "pending") throw new Error("Send result requires a pending reply");
  const next: Reply = { ...reply };
  if (result.kind === "sent") {
    next.state = "sent";
    next.messageId = result.messageId;
    next.code = null;
  } else if (result.kind === "rejected") {
    next.state = "failed";
    next.code = result.code;
  } else {
    next.attempts += 1;
    // Pending code preserves the unknown count across rate limits and restarts.
    if (result.kind === "unknown") {
      if (reply.code === "UNKNOWN_2") {
        return { ...job, reply: { ...next, state: "failed", code: "SEND_UNCERTAIN" } };
      }
      next.code = reply.code === "UNKNOWN_1" ? "UNKNOWN_2" : "UNKNOWN_1";
    }
    const requested = result.kind === "rate_limited" ? result.retryAfterMs ?? 0 : 0;
    next.nextAt = new Date(Date.parse(now) + Math.max(requested, backoff(reply.attempts))).toISOString();
  }
  return { ...job, reply: next };
}

export function dueReplies(state: PluginState, now: string): Job[] {
  const time = Date.parse(now);
  return state.jobs.filter(({ reply }) => reply?.state === "pending" && Date.parse(reply.nextAt) <= time);
}

export function resumable(state: PluginState): Job[] {
  return state.jobs.filter(job =>
    job.dispatch === "pending" || job.dispatch === "sending" || job.reply?.state === "pending");
}
