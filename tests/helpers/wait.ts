import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

export const DEFAULT_WAIT_TIMEOUT_MS = 20_000;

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
