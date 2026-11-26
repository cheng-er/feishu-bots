import { chmod, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, parse } from "node:path";
import { logDiagnostic } from "../diag/log.ts";
import { AppIdSchema } from "../../shared/state.ts";
import { StateStore } from "./state-store.ts";
import { SecretStore } from "./secret-store.ts";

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

// The caller injects sidecarRoot into media, stop and notification storage.
export function appDataRoot(root: string, appId: string): string {
  return join(root, "apps", AppIdSchema.parse(appId));
}

export function assembleStorage(baseRoot: string, appId?: string) {
  const root = appId === undefined ? baseRoot : appDataRoot(baseRoot, appId);
  const state = new StateStore({ root });
  const secrets = new SecretStore(root);
  return {
    root, sidecarRoot: root, state, secrets,
    async close() { await Promise.all([state.close(), secrets.close()]); },
    async drain() { await Promise.all([state.drain(), secrets.drain()]); },
  };
}
