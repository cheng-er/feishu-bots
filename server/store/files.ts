import { randomUUID } from "node:crypto";
import { open, readFile, rename, rm } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import type { ZodType } from "zod";
import { UserFacingError } from "../../shared/errors.ts";

async function renameWithRetry(temporary: string, destination: string): Promise<void> {
  const delays = [50, 100, 200];
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(temporary, destination);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (attempt >= delays.length || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) throw error;
      await delay(delays[attempt]);
    }
  }
}

export async function atomicWrite(destination: string, contents: string) {
  const temporary = destination + "." + randomUUID() + ".tmp";
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(contents);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await renameWithRetry(temporary, destination);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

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
