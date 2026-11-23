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

// F3: what the agent is doing in the turn for one job. Types only; no text enters a card.
export type AgentProgress = {
  turnFound: boolean;
  phase: "thinking" | "tool" | "writing";
  waiting: boolean;
};

// F1: the bot joined or left a chat (im.chat.member.bot.added_v1 / deleted_v1).
export type MembershipEvent = {
  eventId: string;
  kind: "bot_added" | "bot_removed";
  chatId: string;
  operatorOpenId: string | null;
};
