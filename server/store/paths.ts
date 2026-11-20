import { chmod, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export function dataRoot(env = process.env): string {
  return join(env.PASEO_HOME || join(homedir(), ".paseo"), "plugin-data", "feishu-bots");
}

export async function ensureDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") await chmod(path, 0o700);
}
