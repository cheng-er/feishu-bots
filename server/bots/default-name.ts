import type { Locale } from "../../shared/settings.ts";

// P023: the create-bot form no longer asks for a name. The bot starts with a default name that
// the owner can change on the Feishu confirmation page; the real name is read back afterwards.

/** Same limits the form used for a typed name (manager-menu step 1): 1-200 chars, no control characters. */
export const BOT_NAME_MAX = 200;
export function isUsableBotName(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.trim().length <= BOT_NAME_MAX &&
    !/[\u0000-\u001f\u007f]/.test(value);
}

const DEFAULTS: Record<Locale, { generic: string; forFolder: (folder: string) => string }> = {
  "zh-CN": { generic: "AI 助手", forFolder: folder => `${folder}助手` },
  en: { generic: "AI Assistant", forFolder: folder => `${folder} Assistant` },
};
// Leave room for a " 99" duplicate suffix within BOT_NAME_MAX.
const SUFFIX_ROOM = 4;

/**
 * Default bot name: "<folder display name>助手" for a preset folder, "AI 助手" for an auto-created
 * folder or a folder name that is empty, too long or contains control characters. A name already
 * used by this owner's bots gets " 2", " 3", ... (compared trimmed and case-insensitively).
 */
export function defaultBotName(input: { locale: Locale; directoryName: string | null; taken: Iterable<string> }): string {
  const words = DEFAULTS[input.locale] ?? DEFAULTS.en;
  const folder = input.directoryName?.trim() ?? "";
  const candidate = folder ? words.forFolder(folder) : "";
  const base = isUsableBotName(candidate) && candidate.length <= BOT_NAME_MAX - SUFFIX_ROOM ? candidate : words.generic;
  const key = (name: string) => name.trim().toLocaleLowerCase();
  const taken = new Set([...input.taken].filter(name => typeof name === "string").map(key));
  if (!taken.has(key(base))) return base;
  for (let n = 2; n < 1000; n++) {
    const next = `${base} ${n}`;
    if (!taken.has(key(next))) return next;
  }
  return `${base} ${Date.now() % 100000}`;
}
