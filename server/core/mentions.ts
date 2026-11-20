import type { Mention } from "./types.ts";

export function stripMentions(text: string, mentions: Mention[], botOpenId: string | null): string {
  const replacements = new Map<string, string>();
  for (const mention of mentions) {
    if (!mention.key) continue;
    const self = botOpenId === null ? mention.mentionedType === "bot" : mention.openId === botOpenId;
    const replacement = !self && mention.name ? "@" + mention.name : "";
    replacements.set(mention.key, replacement);
    if (!mention.key.startsWith("@")) replacements.set("@" + mention.key, replacement);
  }
  if (!replacements.size) return text.trim();
  const keys = [...replacements.keys()].sort((a, b) => b.length - a.length);
  const pattern = keys.map(key => key.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&")).join("|");
  return text.replace(new RegExp(pattern, "g"), key => replacements.get(key)!).trim();
}
