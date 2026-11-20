import type { Binding } from "../../shared/state.ts";
import type { NormalizedMessage } from "./types.ts";
import { isBlank } from "./text.ts";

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
