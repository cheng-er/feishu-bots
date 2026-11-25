import type { CardkitResult, F7ChannelPort, SendResult } from "../core/types.ts";

export type GCardPinItem = {
  messageId: string;
  operatorId: string | null;
  operatorIdType: string | null;
  createTime: string | null;
  // True only when the current channel can prove this bot created the pin.
  own: boolean;
};

export type GCardPinList =
  | { kind: "ok"; messageIds: readonly string[]; items: readonly GCardPinItem[] }
  | { kind: "rate_limited"; retryAfterMs: number | null }
  | { kind: "rejected"; code: string }
  | { kind: "unknown" };

export interface GCardChannelPort extends F7ChannelPort {
  patchCard(messageId: string, card: object): Promise<SendResult>;
  listPins(chatId: string): Promise<GCardPinList>;
  pinMessage(messageId: string): Promise<CardkitResult>;
  unpinMessage(messageId: string): Promise<CardkitResult>;
}

export function isGCardChannelPort(source: F7ChannelPort): source is GCardChannelPort {
  const candidate = source as Partial<GCardChannelPort>;
  return typeof candidate.patchCard === "function" &&
    typeof candidate.listPins === "function" &&
    typeof candidate.pinMessage === "function" &&
    typeof candidate.unpinMessage === "function";
}

export type GCardWireOutcome =
  | { kind: "cancelled_before_post" }
  | { kind: "not_dispatched"; result: SendResult }
  | { kind: "dispatched"; result: SendResult };

export type GuardedGCardChannel = GCardChannelPort & {
  sendF7Card(chatId: string, card: object, uuid: string, beforePost: () => boolean): Promise<GCardWireOutcome>;
};

export function isGuardedGCardChannel(source: F7ChannelPort): source is GuardedGCardChannel {
  return typeof (source as Partial<GuardedGCardChannel>).sendF7Card === "function";
}
