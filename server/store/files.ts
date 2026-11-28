import { randomUUID } from "node:crypto";
import { renameSync } from "node:fs";
import { open, readFile, rename, rm } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import type { ZodType } from "zod";
import { UserFacingError } from "../core/errors.ts";

// Host reloads evaluate a fresh bundle in the same realm. Keep just the sources
// of already-submitted, retired renames until the syscall settles or unlink succeeds.
const retiringKey = Symbol.for("feishu-bots.retiring-state-renames");
const realm = globalThis as typeof globalThis & { [retiringKey]?: Map<string, string> };

async function revokeSource(destination: string, temporary: string) {
  const delays = [50, 100, 200];
  for (let attempt = 0; ; attempt++) {
    try {
      await rm(temporary, { force: true });
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (attempt >= delays.length || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) throw error;
      await delay(delays[attempt]);
    }
  }
  forgetSource(destination, temporary);
}

function forgetSource(destination: string, temporary: string) {
  const retired = realm[retiringKey];
  if (retired?.get(destination) !== temporary) return;
  retired.delete(destination);
  if (!retired.size) delete realm[retiringKey];
}

// Each StateStore serializes writes, so at most one temporary can be in rename.
export class StateWriteFence {
  private closed = false;
  private publishing?: string;
  private readonly destination: string;

  constructor(destination: string) { this.destination = destination; }

  async beforeLoad() {
    this.assertOpen();
    const retired = realm[retiringKey]?.get(this.destination);
    if (retired) await revokeSource(this.destination, retired);
    this.assertOpen();
  }

  assertOpen() {
    if (this.closed) throw new UserFacingError("STOPPED");
  }

  beforeRename(temporary: string) {
    this.assertOpen();
    this.publishing = temporary;
  }

  afterRename() {
    if (this.publishing) forgetSource(this.destination, this.publishing);
    this.publishing = undefined;
  }

  async close() {
    this.closed = true;
    // A rename already submitted to fs cannot be aborted. Revoke its unique
    // source too: it has either been consumed already or can no longer publish.
    if (this.publishing) {
      (realm[retiringKey] ??= new Map()).set(this.destination, this.publishing);
      await revokeSource(this.destination, this.publishing);
    }
  }
}

// Preserve original line anchor on atomicWrite for D7 doc reference check.
async function renameWithRetry(temporary: string, destination: string, fence?: StateWriteFence, beforePublish?: () => void, delays: readonly number[] = [50, 100, 200]): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    beforePublish?.();
    fence?.beforeRename(temporary);
    try {
      // Guarded writes commit in the same turn as authorization. An async
      // rename could publish after the caller that authorized it is retired.
      if (beforePublish) renameSync(temporary, destination);
      else await rename(temporary, destination);
      return;
    } catch (error) {
      fence?.assertOpen();
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (attempt >= delays.length || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) throw error;
      await delay(delays[attempt]);
    } finally {
      fence?.afterRename();
    }
  }
}

export async function atomicWrite(destination: string, contents: string, fence?: StateWriteFence, beforePublish?: () => void, options?: { renameDelays?: readonly number[] }) {
  fence?.assertOpen();
  const temporary = destination + "." + randomUUID() + ".tmp";
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(contents);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await renameWithRetry(temporary, destination, fence, beforePublish, options?.renameDelays);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

// Bounded Windows AV/indexer/reader lock backoff for durable JSON store renames.
export const STORE_RENAME_DELAYS = [5, 10, 20, 40, 80, 150, 300, 500, 800, 1000] as const;

export class StoreCorruptError extends UserFacingError {
  readonly path: string;

  constructor(path: string) {
    super("STORE_CORRUPT", `STORE_CORRUPT: ${path}`);
    this.name = "StoreCorruptError";
    this.path = path;
  }
}

export async function readJsonStrict<T>(path: string, schema: ZodType<T>): Promise<T | null> {
  let contents: string;
  try {
    contents = await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch {
    throw new StoreCorruptError(path);
  }
  const result = schema.safeParse(parsed);
  if (!result.success) throw new StoreCorruptError(path);
  return result.data;
}
