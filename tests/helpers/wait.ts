import assert from "node:assert/strict";
import fsPromises from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

export const DEFAULT_WAIT_TIMEOUT_MS = 20_000;

const TRANSIENT_READ_CODES = new Set(["ENOENT", "EPERM", "EBUSY"]);

export async function readJsonIfPresent<T = unknown>(path: string): Promise<T | undefined> {
  let raw: string;
  try {
    raw = await fsPromises.readFile(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (typeof code === "string" && TRANSIENT_READ_CODES.has(code)) return undefined;
    throw error;
  }
  try {
    return JSON.parse(raw) as T;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

export async function waitUntil(
  condition: () => boolean | Promise<boolean>,
  message: string,
  options?: { timeoutMs?: number; intervalMs?: number },
): Promise<void> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
  const intervalMs = options?.intervalMs ?? 15;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await delay(intervalMs);
  }
  assert.ok(await condition(), `Timed out after ${timeoutMs}ms waiting for: ${message}`);
}
