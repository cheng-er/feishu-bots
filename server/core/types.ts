export type Mention = {
  key: string;
  name: string | null;
  openId: string | null;
  mentionedType: "user" | "bot" | "unknown";
};

export type NormalizedMessage = {
  messageId: string;
  chatId: string;
  chatType: "p2p" | "group";
  senderOpenId: string;
  senderType: "user" | "app" | "unknown";
  text: string;
  mentions: Mention[];
  createdAt: string;
};

export type SendResult =
  | { kind: "sent"; messageId: string }
  | { kind: "rate_limited"; retryAfterMs: number | null }
  | { kind: "rejected"; code: string }
  | { kind: "unknown" };
