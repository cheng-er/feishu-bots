import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { atomicWrite, readJsonStrict } from "./files.ts";
import { ensureDir } from "./paths.ts";

const credentials = z.object({ appId: z.string().min(1), appSecret: z.string().min(1) }).strict();
export type Credentials = z.infer<typeof credentials>;

export function readAppSecret(root: string): Promise<Credentials | null> {
  return readJsonStrict(join(root, "secrets", "app.json"), credentials);
}

export async function writeAppSecret(root: string, value: Credentials): Promise<void> {
  const parsed = credentials.safeParse(value);
  if (!parsed.success) throw new Error("Invalid app credentials");
  const folder = join(root, "secrets");
  await ensureDir(folder);
  await atomicWrite(join(folder, "app.json"), JSON.stringify(parsed.data));
}

export function secretHint(value: Credentials | null) {
  return value && value.appSecret.length >= 8 ? value.appSecret.slice(-4) : null;
}

export async function deleteAppSecret(root: string) {
  try {
    await unlink(join(root, "secrets", "app.json"));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
