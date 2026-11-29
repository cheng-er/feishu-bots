import type { ErrorCode } from "../../shared/errors.ts";
import type { CardTemplateV1, F7SendInput } from "../../shared/f7-cards.ts";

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
  senderUnionId?: string;
  senderType: "user" | "app" | "unknown";
  text: string;
  mentions: Mention[];
  createdAt: string;
  // G1: one attachment per message. fileKey is only valid for this message.
  media?: MediaAttachment | null;
  postImages?: MediaAttachment[];
  // P025-R3: optional thread coordinates from Feishu receive event.
  threadId?: string;
  rootId?: string;
};

export type ReplyThreadTarget = {
  chatId: string;
  replyToMessageId: string;
  replyInThread: true;
  threadId?: string;
  rootId?: string;
};

// G1: the one resource key extracted from an image or file message.
export type MediaAttachment = {
  kind: "image" | "file";
  fileKey: string;
  fileName: string | null;
};

export type MediaResourceStream = AsyncIterable<Uint8Array> & { destroy?(error?: Error): void };

// G1: opening a Feishu message resource yields a bounded stream to read.
export type MediaResourceOpen =
  | { kind: "opened"; stream: MediaResourceStream; contentType: string | null; declaredSize: number | null }
  | { kind: "rate_limited"; retryAfterMs: number | null }
  | { kind: "rejected"; code: string }
  | { kind: "unknown" };

export interface MediaSourcePort {
  openResource(
    input: { messageId: string; fileKey: string; kind: "image" | "file" },
    signal?: AbortSignal,
  ): Promise<MediaResourceOpen>;
}

// G1: the host connection uploads bytes and returns a frozen uploaded_file reference.
export type HostUploadResult =
  | { kind: "uploaded"; file: { id: string; fileName: string; mimeType: string; size: number; path: string } }
  | { kind: "failed"; error: string }
  | { kind: "unknown" };

export interface HostMediaPort {
  uploadFile(
    input: { fileName: string; mimeType: string; bytes: Uint8Array; requestId?: string },
    signal?: AbortSignal,
  ): Promise<HostUploadResult>;
}

export type MediaUploadResult =
  | { kind: "uploaded"; key: string }
  | { kind: "rate_limited"; retryAfterMs: number | null }
  | { kind: "rejected"; code: string }
  | { kind: "unknown" };

export type GuardedMediaSend =
  | { kind: "cancelled_before_post" }
  | { kind: "not_dispatched"; result: SendResult }
  | { kind: "dispatched"; result: SendResult };

export interface MediaChannelPort extends MediaSourcePort {
  uploadMedia(
    input: { kind: "image" | "file"; fileName: string; bytes: Uint8Array },
    signal?: AbortSignal,
  ): Promise<MediaUploadResult>;
  sendMediaMessage(
    chatId: string,
    kind: "image" | "file",
    key: string,
    uuid: string,
    signal?: AbortSignal,
  ): Promise<SendResult>;
  sendMediaMessageGuarded?(
    chatId: string,
    kind: "image" | "file",
    key: string,
    uuid: string,
    beforePost: () => boolean,
    signal?: AbortSignal,
  ): Promise<GuardedMediaSend>;
}

export type SendResult =
  | { kind: "sent"; messageId: string }
  | { kind: "rate_limited"; retryAfterMs: number | null }
  | { kind: "rejected"; code: string }
  | { kind: "unknown" };

// P025-S: one collected step from a turn's timeline for the collapsible status panel.
export type ToolStepAction = "read" | "search" | "shell" | "edit" | "browse" | "other";

export type ProgressStep =
  | { kind: "tool"; action: ToolStepAction; name: string; target: string | null }
  | { kind: "text"; text: string };

// F3: what the agent is doing in the turn for one job.
export type AgentProgress = {
  turnFound: boolean;
  phase: "thinking" | "tool" | "writing";
  waiting: boolean;
  // P022-B4: ids of the requests behind `waiting` when the reader knows them ("" = unreadable entry).
  // Absent means unknown, and the waiting flag is then trusted as is.
  pendingIds?: string[];
  // P025-S: ordered tool calls and intermediate narration segments before the final text.
  steps?: ProgressStep[];
};

// F1: the bot joined or left a chat (im.chat.member.bot.added_v1 / deleted_v1).
export type MembershipEvent = {
  eventId: string;
  kind: "bot_added" | "bot_removed";
  chatId: string;
  operatorOpenId: string | null;
};

// F4: one item of the agent turn, reduced for the streaming preview. break = any non-assistant row.
export type TurnItem =
  | { kind: "assistant"; messageId: string | null; text: string }
  | { kind: "break" };

// F4: incremental read position inside one agent timeline. turnId is null until the request's turn is found.
export type TurnCursor = { epoch: string; seq: number; turnId: string | null };

export type TurnRead =
  | { kind: "items"; cursor: TurnCursor; items: TurnItem[]; more: boolean }
  | { kind: "reset" };

export type TurnEnd = "completed" | "canceled" | "failed";

// F4: result of a cardkit call that returns no id.
export type CardkitResult =
  | { kind: "ok" }
  | { kind: "rate_limited"; retryAfterMs: number | null }
  | { kind: "rejected"; code: string }
  | { kind: "unknown" };

export type EntityResult = { kind: "created"; cardId: string } | Exclude<CardkitResult, { kind: "ok" }>;

// F5: one pending Paseo permission request, normalized. Paseo "mode" is folded into "other".
export type PermissionDetailType = "shell" | "read" | "edit" | "write" | "search" | "fetch";

export type PermissionRequest = {
  requestId: string;
  kind: "tool" | "plan" | "question" | "other";
  name: string;
  title: string | null;
  description: string | null;
  detail: string | null;
  detailType?: PermissionDetailType | null;
  targetPath?: string | null;
  command?: string | null;
  toolName?: string | null;
  cwd?: string | null;
  expiresAt?: string | null;
  planText: string | null;
  actions: { id: string; label: string; behavior: "allow" | "deny" }[];
  questions: { header: string | null; question: string; options: string[]; multiSelect: boolean }[];
};

export type PermissionReply =
  | { behavior: "allow"; selectedActionId?: string; updatedInput?: Record<string, unknown> }
  | { behavior: "deny"; selectedActionId?: string; message?: string };

export type RespondResult = { kind: "resolved" | "gone" | "invalid" | "busy" | "uncertain" };

// F5: a Feishu card.action.trigger callback, normalized, and what the handler returns.
export type CardAction = { operatorOpenId: string; chatId: string; messageId: string; value: unknown; formValue?: unknown; option?: string };
export type CardActionResponse = {
  toast?: { type: "info" | "error"; content: string };
  card?: { type: "raw"; data: object };
};

export type CreateChatInput = { name: string; openId: string; uuid: string };
export type GroupRequestError =
  | { kind: "rate_limited"; retryAfterMs: number | null }
  | { kind: "rejected"; code: ErrorCode }   // Documented, definitive refusal of this HTTP attempt.
  | { kind: "unknown"; code: ErrorCode };  // Includes in-progress and malformed results.
export type CreateChatResult =
  | { kind: "created"; chatId: string; external: boolean | null }
  | GroupRequestError;
export type ChatHasMemberResult = { kind: "present" } | { kind: "absent" } | GroupRequestError;

export interface GroupCreatePort {
  createChat(input: CreateChatInput, signal?: AbortSignal): Promise<CreateChatResult>;
  chatHasMember(chatId: string, openId: string, signal?: AbortSignal): Promise<ChatHasMemberResult>;
}

export interface F7ChannelPort {
  isCardGroup(chatId: string): Promise<boolean>;
  sendCard(chatId: string, card: object, uuid: string): Promise<SendResult>;
}

export type RenderExtensionCard = (
  template: CardTemplateV1,
  input: F7SendInput,
) => { ok: true; card: object } | { ok: false; code: "F7_INVALID_DATA" };
