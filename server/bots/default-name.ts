import type { Locale } from "../../shared/settings.ts";
import { fillTemplate } from "../../shared/card-kit.ts";
import { messages } from "../i18n.ts";

// P023: the create-bot form no longer asks for a name. The bot starts with a default name that
// the owner can change on the Feishu confirmation page; the real name is read back afterwards.

/**
 * Same limits the form used for a typed name (manager-menu step 1 in 3902412): 1-200 chars after
 * trimming, no C0 controls or DEL. P023 rework 1 also rejects C1 controls and U+2028/U+2029, so it is
 * never looser than before; the name may come from Feishu and is untrusted.
 */
export const BOT_NAME_MAX = 200;
const UNSAFE_NAME_CHARACTER = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
export function isUsableBotName(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.trim().length <= BOT_NAME_MAX &&
    !UNSAFE_NAME_CHARACTER.test(value);
}

/** P024 补 1: why a typed name cannot be used, so the owner can be told what to fix (null when usable). */
export function botNameProblem(value: unknown): "too_long" | "unusable" | null {
  if (isUsableBotName(value)) return null;
  return typeof value === "string" && !UNSAFE_NAME_CHARACTER.test(value) && value.trim().length > BOT_NAME_MAX ? "too_long" : "unusable";
}

// Leave room for a " 9999" duplicate suffix within BOT_NAME_MAX.
const MAX_SUFFIX = 9999;
const SUFFIX_ROOM = ` ${MAX_SUFFIX}`.length;

/**
 * Default bot name: "<folder display name>助手" for a preset folder, "AI 助手" for an auto-created
 * folder or a folder name that is empty, too long or contains control characters (anywhere, also at
 * the ends). A name already used by this owner's bots gets " 2", " 3", ... (compared trimmed and
 * case-insensitively). If every number up to 9999 is taken the base name is reused; Feishu allows
 * duplicate names and the owner can still rename on the confirmation page.
 */
export function defaultBotName(input: { locale: Locale; directoryName: string | null; taken: Iterable<string> }): string {
  const m = messages(input.locale);
  const raw = input.directoryName ?? "";
  const folder = UNSAFE_NAME_CHARACTER.test(raw) ? "" : raw.trim();
  const candidate = folder ? fillTemplate(m.m3FolderDefaultName, { folder }) : "";
  const base = isUsableBotName(candidate) && candidate.length <= BOT_NAME_MAX - SUFFIX_ROOM ? candidate : m.m3DefaultName;
  const key = (name: string) => name.trim().toLocaleLowerCase();
  const taken = new Set([...input.taken].filter(name => typeof name === "string").map(key));
  if (!taken.has(key(base))) return base;
  for (let n = 2; n <= MAX_SUFFIX; n++) {
    const next = `${base} ${n}`;
    if (!taken.has(key(next))) return next;
  }
  return base;
}
