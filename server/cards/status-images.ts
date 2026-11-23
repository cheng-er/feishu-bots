import { statusAssets } from "../channel/feishu/status-assets.ts";

export const IMAGE_COOLDOWN_MS = 3_600_000;

type ImageSlot = "spinner" | "done" | "stopped" | "error";

const BADGES: Record<"done" | "stopped" | "error", { name: string; base64: string }> = {
  done: statusAssets.badgeDone,
  stopped: statusAssets.badgeStopped,
  error: statusAssets.badgeError,
};

export interface StatusImageDeps {
  upload(bytes: Uint8Array, name: string): Promise<string | null>;
  now(): number;
  isActive(): boolean;
  onFailure?(): void;
}

/** Upload and cache status card images in memory with per-slot failure cooldown. */
export function createStatusImages(deps: StatusImageDeps) {
  const cached = new Map<ImageSlot, string>();
  const failedUntil = new Map<ImageSlot, number>();
  const inflight = new Map<ImageSlot, Promise<string | null>>();

  function uploadAsset(asset: { name: string; base64: string }): Promise<string | null> {
    return deps.upload(Buffer.from(asset.base64, "base64"), asset.name);
  }

  function resolve(slot: ImageSlot, runner: () => Promise<string | null>): Promise<string | null> {
    const hit = cached.get(slot);
    if (hit) return Promise.resolve(hit);
    const pending = inflight.get(slot);
    if (pending) return pending;
    const blockedUntil = failedUntil.get(slot);
    if (blockedUntil !== undefined && deps.now() < blockedUntil) return Promise.resolve(null);

    const task = (async () => {
      try {
        const key = await runner();
        if (!deps.isActive()) return null;
        if (key) {
          cached.set(slot, key);
          failedUntil.delete(slot);
          return key;
        }
        failedUntil.set(slot, deps.now() + IMAGE_COOLDOWN_MS);
        deps.onFailure?.();
        return null;
      } catch {
        if (deps.isActive()) {
          failedUntil.set(slot, deps.now() + IMAGE_COOLDOWN_MS);
          deps.onFailure?.();
        }
        return null;
      } finally {
        inflight.delete(slot);
      }
    })();

    inflight.set(slot, task);
    return task;
  }

  return {
    spinner(): Promise<string | null> {
      return resolve("spinner", async () => {
        const webp = await uploadAsset(statusAssets.spinnerWebp);
        if (webp || !deps.isActive()) return webp;
        return uploadAsset(statusAssets.spinnerGif);
      });
    },
    badge(kind: "done" | "stopped" | "error"): Promise<string | null> {
      return resolve(kind, () => uploadAsset(BADGES[kind]));
    },
    clear() {
      cached.clear();
      failedUntil.clear();
      inflight.clear();
    },
  };
}
