import type { PluginState } from "../../../shared/state.ts";
import { cardUuid } from "../../core/jobs.ts";
import { statusCardUuid } from "../../core/status-card.ts";
import type { NormalizedMessage, ReplyThreadTarget } from "../../core/types.ts";
import type { FeishuChannel } from "./feishu-channel.ts";

export type ThreadDestinationMap = ReturnType<typeof createThreadDestinationMap>;

const fallbackHandlers = new WeakMap<ReplyThreadTarget, () => boolean>();

/**
 * Records a non-rate-limit reply business error for a thread target.
 * Returns true if the caller should log the single per-job fallback diagnostic.
 */
export function recordThreadFallback(target: ReplyThreadTarget): boolean {
  const handler = fallbackHandlers.get(target);
  return handler ? handler() : true;
}

export function createThreadDestinationMap() {
  const targets = new Map<string, ReplyThreadTarget>();
  const fallbackLogged = new Set<string>();

  return {
    remember(
      jobId: string,
      message: Pick<NormalizedMessage, "chatId" | "chatType" | "messageId" | "threadId" | "rootId">,
    ) {
      if (message.chatType !== "group") return;
      fallbackLogged.delete(jobId);
      const target: ReplyThreadTarget = Object.freeze({
        chatId: message.chatId,
        replyToMessageId: message.messageId,
        replyInThread: true as const,
        ...(message.threadId ? { threadId: message.threadId } : {}),
        ...(message.rootId ? { rootId: message.rootId } : {}),
      });
      fallbackHandlers.set(target, () => {
        targets.delete(jobId);
        if (fallbackLogged.has(jobId)) return false;
        fallbackLogged.add(jobId);
        return true;
      });
      targets.set(jobId, target);
    },
    get(jobId: string): ReplyThreadTarget | undefined {
      return targets.get(jobId);
    },
    forget(jobId: string) {
      targets.delete(jobId);
      fallbackLogged.delete(jobId);
    },
    reset() {
      targets.clear();
      fallbackLogged.clear();
    },
  };
}

export function createThreadedStatusChannel(
  source: FeishuChannel,
  getState: () => PluginState,
  destinations: ThreadDestinationMap,
) {
  const targetForStatus = (chatId: string, uuid: string) => {
    const job = getState().jobs.find(row => statusCardUuid(row.id) === uuid && row.chatId === chatId);
    return job ? destinations.get(job.id) : undefined;
  };
  return {
    sendCard(
      chatId: string,
      card: object,
      uuid: string,
      options?: { silent?: boolean; beforePost?: () => boolean; guard?: "stop" | "reply" },
    ) {
      const replyTo = targetForStatus(chatId, uuid);
      return source.sendCard(chatId, card, uuid, replyTo ? { ...options, replyTo } : options);
    },
    patchCard: (messageId: string, card: object) => source.patchCard(messageId, card),
    uploadImage: (bytes: Uint8Array, name: string) => source.uploadImage(bytes, name),
    createCardEntity: (card: object) => source.createCardEntity(card),
    sendCardEntity(chatId: string, cardId: string, uuid: string) {
      return source.sendCardEntity(chatId, cardId, uuid, targetForStatus(chatId, uuid));
    },
    updateCardEntity: (cardId: string, card: object, sequence: number) =>
      source.updateCardEntity(cardId, card, sequence),
    streamCardContent: (cardId: string, elementId: string, content: string, sequence: number) =>
      source.streamCardContent(cardId, elementId, content, sequence),
    setCardStreaming: (cardId: string, settings: object, sequence: number) =>
      source.setCardStreaming(cardId, settings, sequence),
  };
}

export function createThreadedNoticeChannel(
  source: Pick<FeishuChannel, "sendCard">,
  getState: () => PluginState,
  destinations: ThreadDestinationMap,
): Pick<FeishuChannel, "sendCard"> {
  return {
    sendCard(chatId, card, uuid, options) {
      const job = getState().jobs.find(row => cardUuid("media:" + row.id, 0) === uuid && row.chatId === chatId);
      const replyTo = job ? destinations.get(job.id) : undefined;
      return source.sendCard(chatId, card, uuid, replyTo ? { ...options, replyTo } : options);
    },
  };
}

export function createMessageThreadTarget(
  message: Pick<NormalizedMessage, "chatId" | "chatType" | "messageId" | "threadId" | "rootId">,
): ReplyThreadTarget | undefined {
  if (message.chatType !== "group") return undefined;
  return Object.freeze({
    chatId: message.chatId,
    replyToMessageId: message.messageId,
    replyInThread: true as const,
    ...(message.threadId ? { threadId: message.threadId } : {}),
    ...(message.rootId ? { rootId: message.rootId } : {}),
  });
}
