import { isAbsolute as isPosixAbsolute } from "node:path/posix";
import { z } from "zod";

// The file contains server-owned paths. Card submissions contain only directory keys.
export const AUTO_DIRECTORY_KEY = "__auto__";
const absolutePath = z.string().min(1).refine((value) =>
  !value.includes("\0") && (isPosixAbsolute(value) || /^[a-zA-Z]:[\\/]/.test(value) || /^\\\\[^\\]+\\[^\\]+/.test(value)),
  "Expected an absolute path");
const directory = z.object({
  key: z.string().trim().min(1).max(128).refine((value) => value !== AUTO_DIRECTORY_KEY, "Reserved key"),
  name: z.string().min(1).max(128),
  path: absolutePath,
}).strict();
export const BotDirsConfigSchema = z.object({
  version: z.literal(1),
  directories: z.array(directory),
  autoCreateRoot: absolutePath.optional(),
}).strict().superRefine((config, ctx) => {
  const keys = new Set<string>();
  for (const [index, entry] of config.directories.entries()) {
    if (keys.has(entry.key)) ctx.addIssue({ code: "custom", message: "Duplicate directory key", path: ["directories", index, "key"] });
    keys.add(entry.key);
  }
});
export type BotDirsConfig = z.infer<typeof BotDirsConfigSchema>;
export function parseBotDirsConfig(text: string): BotDirsConfig {
  return BotDirsConfigSchema.parse(JSON.parse(text));
}
export const BOT_DIRS_FILENAME = "bot-dirs.v1.json";
export interface BotDirsReader { readText(filename: string): Promise<string> }
export async function readBotDirsConfig(reader: BotDirsReader): Promise<BotDirsConfig> {
  return parseBotDirsConfig(await reader.readText(BOT_DIRS_FILENAME));
}

const profileSchema = z.object({
  id: z.string().min(1).max(128), name: z.string().min(1).max(200), config: z.json(),
}).strict();
const snapshotSchema = z.object({ profiles: z.array(profileSchema), directories: BotDirsConfigSchema }).strict()
  .superRefine(({ profiles }, ctx) => {
    const ids = new Set<string>();
    profiles.forEach((profile, index) => {
      if (ids.has(profile.id)) ctx.addIssue({ code: "custom", message: "Duplicate profile ID", path: ["profiles", index, "id"] });
      ids.add(profile.id);
    });
  });
export type SetupSnapshot = z.infer<typeof snapshotSchema>;

// Keep this server-side with the owner and message ID. It is not a client credential.
export function createSetupSnapshot(profiles: unknown, directories: unknown): SetupSnapshot {
  return snapshotSchema.parse({ profiles, directories });
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export type SetupFormResult =
  | { ok: false; reason: "stale" | "invalid" }
  | { ok: true; value: { role: string; profileId: string; directory:
      { kind: "preset"; key: string; path: string } | { kind: "auto"; root: string } } };

export function validateSetupForm(form: unknown, saved: unknown, profiles: unknown, directories: unknown): SetupFormResult {
  const previous = snapshotSchema.safeParse(saved);
  const current = snapshotSchema.safeParse({ profiles, directories });
  if (!previous.success || !current.success || canonical(previous.data) !== canonical(current.data)) {
    return { ok: false, reason: "stale" };
  }
  const parsed = z.object({ role: z.string().trim().min(1).max(200).refine((v) => !/[\u0000-\u001f\u007f]/.test(v)),
    profile: z.string().min(1), cwd: z.string().min(1) }).safeParse(form);
  if (!parsed.success || !current.data.profiles.some((profile) => profile.id === parsed.data.profile)) {
    return { ok: false, reason: "invalid" };
  }
  const { role, profile, cwd } = parsed.data;
  if (cwd === AUTO_DIRECTORY_KEY && current.data.directories.autoCreateRoot) {
    return { ok: true, value: { role, profileId: profile, directory: { kind: "auto", root: current.data.directories.autoCreateRoot } } };
  }
  const directory = current.data.directories.directories.find((entry) => entry.key === cwd);
  return directory
    ? { ok: true, value: { role, profileId: profile, directory: { kind: "preset", key: directory.key, path: directory.path } } }
    : { ok: false, reason: "invalid" };
}
