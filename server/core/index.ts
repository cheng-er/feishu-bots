export function readStatus() {
  return { connected: false };
}

export { stripMentions } from "./mentions.ts";
export { route } from "./route.ts";
export { isSeen, remember } from "./dedupe.ts";
export { MAX_REPLY_ATTEMPTS, createJob, markSending, markSent, markDispatchFailed, queueReply,
  applySendResult, applyCardResult, cardUuid, dueReplies, resumable } from "./jobs.ts";
export { backoff } from "./backoff.ts";
export { renderReply } from "./render.ts";
