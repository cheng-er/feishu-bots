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
