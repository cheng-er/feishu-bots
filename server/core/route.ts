import type { Binding } from "../../shared/state.ts";
import { roleAcknowledgements } from "../../shared/i18n/zh-CN.ts";
import type { NormalizedMessage } from "./types.ts";
import { isBlank } from "./text.ts";
import { stripMentions } from "./mentions.ts";

type Route = { kind: "dispatch"; agentId: string }
  | { kind: "ignore"; reason: "UNBOUND_CHAT" | "NOT_OWNER" | "NOT_USER" | "EMPTY" };

export function route(message: NormalizedMessage, bindings: Binding[]): Route {
  if (message.senderType !== "user") return { kind: "ignore", reason: "NOT_USER" };
  const binding = bindings.find(entry => entry.chatId === message.chatId);
  if (!binding) return { kind: "ignore", reason: "UNBOUND_CHAT" };
  if (message.senderOpenId !== binding.ownerOpenId) return { kind: "ignore", reason: "NOT_OWNER" };
  if (isBlank(message.text)) return { kind: "ignore", reason: "EMPTY" };
  return { kind: "dispatch", agentId: binding.agentId };
}

export function roleText(message: NormalizedMessage, ownerOpenId: string, botOpenId: string | null): string | null {
  if (message.senderType !== "user" || message.senderOpenId !== ownerOpenId || message.media) return null;
  if (message.chatType === "group" &&
      (!botOpenId || !message.mentions.some(mention => mention.openId === botOpenId))) return null;
  const text = botOpenId ? stripMentions(message.text, message.mentions, botOpenId) : message.text.trim();
  return isBlank(text) ? null : text;
}

const acknowledgements = new Set(roleAcknowledgements);

export function isRoleAcknowledgement(text: string): boolean {
  return acknowledgements.has(text.replace(/^[\p{P}\s]+|[\p{P}\s]+$/gu, ""));
}
