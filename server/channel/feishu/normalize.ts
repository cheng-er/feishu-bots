import { z } from "zod";
import type { Mention, NormalizedMessage } from "../../core/types.ts";

const record = z.record(z.string(), z.unknown());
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
    mentions: z.array(z.unknown()).optional(),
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

const post = z.object({
  title: z.string().optional(),
  content: z.array(z.array(z.object({
    tag: z.string(), text: z.string().optional(), user_id: z.string().optional(),
  }))),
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
  const lines = body.content.map(row => row.map(node => {
    if (node.tag === "at") return node.user_id ?? "";
    return node.text ?? "";
  }).join(""));
  if (body.title) lines.unshift(body.title);
  return lines.join("\n");
}

export function normalizeEvent(raw: unknown, botOpenId: string | null): NormalizedMessage | null {
  const envelope = record.safeParse(raw).data;
  if (!envelope) return null;
  const header = record.safeParse(envelope.header).data;
  const type = header?.event_type ?? envelope.event_type;
  if (type !== undefined && type !== "im.message.receive_v1") return null;
  const event = receive.safeParse(envelope.event ?? envelope).data;
  if (!event) return null;
  const { message, sender } = event;
  const text = readText(message.message_type, message.content);
  if (text === null) return null;
  return {
    messageId: message.message_id, chatId: message.chat_id, chatType: message.chat_type,
    senderOpenId: sender.sender_id.open_id,
    senderType: sender.sender_type === "user" || sender.sender_type === "app" ? sender.sender_type : "unknown",
    text, mentions: (message.mentions ?? []).flatMap(normalizeMention), createdAt: message.create_time,
  };
}
