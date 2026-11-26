import { chmod, mkdir } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, resolve } from "node:path";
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

// Host reloads may evaluate a fresh bundle in the same process; retain leases
// across bundles so a retired runtime cannot overlap a replacement writer.
const storageLeasesKey = Symbol.for("feishu-bots.active-storage-roots");
const realm = globalThis as typeof globalThis & { [storageLeasesKey]?: Map<string, symbol> };

function storageIdentity(root: string): string {
  let ancestor = resolve(root);
  const missing: string[] = [];
  for (;;) {
    try {
      const canonical = resolve(realpathSync.native(ancestor), ...missing.reverse());
      return process.platform === "win32" ? canonical.toLowerCase() : canonical;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = dirname(ancestor);
      if (parent === ancestor) throw error;
      missing.push(basename(ancestor));
      ancestor = parent;
    }
  }
}

export function assembleStorage(baseRoot: string, appId?: string) {
  const root = appId === undefined ? baseRoot : appDataRoot(baseRoot, appId);
  const key = storageIdentity(root);
  const leases = realm[storageLeasesKey] ??= new Map();
  if (leases.has(key)) throw new Error("Storage root already active");
  const lease = Symbol("storage lease");
  leases.set(key, lease);
  const state = new StateStore({ root });
  const secrets = new SecretStore(root);
  let closing: Promise<void> | undefined;
  return {
    root, sidecarRoot: root, state, secrets,
    close() {
      return closing ??= Promise.allSettled([state.close(), secrets.close()]).then(results => {
        const failure = results.find(result => result.status === "rejected");
        if (failure) {
          closing = undefined;
          throw failure.reason;
        }
        if (leases.get(key) === lease) leases.delete(key);
      });
    },
    async drain() { await Promise.all([state.drain(), secrets.drain()]); },
  };
}
