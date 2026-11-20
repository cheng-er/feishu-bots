import { z } from "zod";
import type { MembershipEvent, Mention, NormalizedMessage } from "../../core/types.ts";
import { logDiagnostic } from "../../diag/log.ts";

const record = z.looseObject({});
let ignored = 0;

export function ignoredEventCount(): number {
  return ignored;
}

function ignore() {
  ignored++;
  return null;
}

function reject(reason: "event_shape" | "chat_type" | "message_content") {
  logDiagnostic("FEISHU_REJECTED", { reason });
  return null;
}
const membershipHeader = z.object({
  event_id: z.string().min(1),
  event_type: z.enum(["im.chat.member.bot.added_v1", "im.chat.member.bot.deleted_v1"]),
});
const membershipBody = z.object({
  chat_id: z.string().min(1),
  operator_id: z.unknown().optional(),
});

export function normalizeMembership(raw: unknown): MembershipEvent | null {
  const envelope = record.safeParse(raw).data;
  const header = membershipHeader.safeParse(envelope?.header ?? raw).data;
  const body = membershipBody.safeParse(envelope?.event ?? raw).data;
  if (!header || !body) return reject("event_shape");
  return {
    eventId: header.event_id,
    kind: header.event_type === "im.chat.member.bot.added_v1" ? "bot_added" : "bot_removed",
    chatId: body.chat_id,
    operatorOpenId: z.object({ open_id: z.string().min(1) }).safeParse(body.operator_id).data?.open_id ?? null,
  };
}

const receive = z.object({
  sender: z.object({
    sender_id: z.object({ open_id: z.string().min(1) }),
    sender_type: z.string().optional(),
  }),
  message: z.object({
    message_id: z.string().min(1),
    chat_id: z.string().min(1),
    chat_type: z.enum(["group", "p2p"]),
    create_time: z.string(),
    message_type: z.enum(["text", "post"]),
    content: z.string(),
    mentions: z.array(z.unknown()).nullish(),
  }),
});

const mention = z.object({
  key: z.string().min(1),
  name: z.string().nullish(),
  id: z.object({ open_id: z.string().nullish() }).nullish(),
  mentioned_type: z.unknown(),
});

function normalizeMention(raw: unknown): Mention[] {
  const parsed = mention.safeParse(raw);
  if (!parsed.success) return [];
  const { key, name, id, mentioned_type } = parsed.data;
  return [{
    key, name: name ?? null, openId: id?.open_id ?? null,
    mentionedType: mentioned_type === "bot" || mentioned_type === "user" ? mentioned_type : "unknown",
  }];
}

const postNode = z.object({
  tag: z.string(), text: z.string().optional(), user_id: z.string().optional(),
});
const post = z.object({
  title: z.string().optional(),
  content: z.array(z.array(z.unknown())),
});

function readText(type: "text" | "post", raw: string): string | null {
  let content: unknown;
  try {
    content = JSON.parse(raw);
  } catch {
    return null;
  }
  if (type === "text") {
    return z.object({ text: z.string() }).safeParse(content).data?.text ?? null;
  }
  const localized = record.safeParse(content).data;
  const body = post.safeParse(content).data ?? Object.values(localized ?? {})
    .map(value => post.safeParse(value).data).find(value => value !== undefined);
  if (!body) return null;
  const lines = body.content.map(row => row.map(value => {
    const node = postNode.safeParse(value).data;
    if (!node) return "";
    if (node.tag === "at") return node.user_id ?? "";
    return node.text ?? "";
  }).join(""));
  if (body.title) lines.unshift(body.title);
  return lines.join("\n");
}

export function normalizeEvent(raw: unknown, botOpenId: string | null): NormalizedMessage | null {
  const envelope = record.safeParse(raw).data;
  if (!envelope) return reject("event_shape");
  const header = record.safeParse(envelope.header).data;
  const type = header?.event_type ?? envelope.event_type;
  if (typeof type === "string" && type !== "im.message.receive_v1") return ignore();
  const payload = envelope.event ?? envelope;
  const parsed = receive.safeParse(payload);
  if (!parsed.success) {
    const message = record.safeParse(record.safeParse(payload).data?.message).data;
    if (typeof message?.message_type === "string" && !["text", "post"].includes(message.message_type)) return ignore();
    if (parsed.error.issues.some(issue => issue.path[1] === "chat_type")) return reject("chat_type");
    return reject("event_shape");
  }
  const event = parsed.data;
  const { message, sender } = event;
  const text = readText(message.message_type, message.content);
  if (text === null) return reject("message_content");
  return {
    messageId: message.message_id, chatId: message.chat_id, chatType: message.chat_type,
    senderOpenId: sender.sender_id.open_id,
    senderType: sender.sender_type === "user" || sender.sender_type === "app" ? sender.sender_type : "unknown",
    text, mentions: (message.mentions ?? []).flatMap(normalizeMention), createdAt: message.create_time,
  };
}
