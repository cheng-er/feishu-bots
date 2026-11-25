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
  patchGuardedCard(messageId: string, card: object, beforeWrite: () => boolean): Promise<GCardWireOutcome<SendResult>>;
  listPins(chatId: string): Promise<GCardPinList>;
  writeGuardedPin(operation: "create" | "delete", messageId: string, beforeWrite: () => boolean):
    Promise<GCardWireOutcome<CardkitResult>>;
}

export function isGCardChannelPort(source: F7ChannelPort): source is GCardChannelPort {
  const candidate = source as Partial<GCardChannelPort>;
  return typeof candidate.patchGuardedCard === "function" &&
    typeof candidate.listPins === "function" &&
    typeof candidate.writeGuardedPin === "function";
}

export type GCardWireOutcome<T> =
  | { kind: "cancelled_before_post" }
  | { kind: "dispatched"; result: T };
