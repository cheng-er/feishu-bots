import { chmod, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, parse } from "node:path";
import { logDiagnostic } from "../diag/log.ts";

export function dataRoot(env = process.env): string {
  const home = env.PASEO_HOME?.trim();
  // A single leading separator on Windows still depends on the current drive.
  if (home && isAbsolute(home) && (process.platform !== "win32" || parse(home).root.length > 1)) {
    return join(home, "plugin-data", "feishu-bots");
  }
  if (home) logDiagnostic("INTERNAL", { reason: "PASEO_HOME requires an absolute path" });
  return join(homedir(), ".paseo", "plugin-data", "feishu-bots");
}

export async function ensureDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") await chmod(path, 0o700);
}
