import { randomUUID } from "node:crypto";
import { open, readFile, rename, rm } from "node:fs/promises";
import type { ZodType } from "zod";
import { UserFacingError } from "../../shared/errors.ts";

export async function atomicWrite(destination: string, contents: string) {
  const temporary = destination + "." + randomUUID() + ".tmp";
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(contents);
    } finally {
      await handle.close();
    }
    await rename(temporary, destination);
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
