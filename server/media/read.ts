import type { TimerClock } from "../paseo/deadline.ts";

export type BoundedStreamRead =
  | { kind: "ok"; bytes: Uint8Array }
  | { kind: "too_large" }
  | { kind: "timeout" }
  | { kind: "failed" };

type Destroyable = { destroy?: (error?: Error) => void };

// Reads a platform stream up to a hard byte ceiling. Exceeding the ceiling or
// the injected deadline destroys the stream instead of buffering further data.
export async function readBoundedStream(
  stream: AsyncIterable<Uint8Array>,
  maxBytes: number,
  timeoutMs: number,
  clock: TimerClock,
): Promise<BoundedStreamRead> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  let timedOut = false;
  const destroyable = stream as Destroyable;
  const timer = clock.setTimeout(() => {
    timedOut = true;
    destroyable.destroy?.(new Error("media_timeout"));
  }, timeoutMs);
  const iterator = stream[Symbol.asyncIterator]();
  try {
    for (;;) {
      let step: IteratorResult<Uint8Array>;
      try {
        step = await iterator.next();
      } catch {
        return timedOut ? { kind: "timeout" } : { kind: "failed" };
      }
      if (timedOut) return { kind: "timeout" };
      if (step.done) break;
      const chunk = step.value;
      if (!(chunk instanceof Uint8Array)) return { kind: "failed" };
      total += chunk.byteLength;
      if (total > maxBytes) {
        destroyable.destroy?.();
        return { kind: "too_large" };
      }
      chunks.push(chunk);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { kind: "ok", bytes };
  } finally {
    clock.clearTimeout(timer);
  }
}
