import type { TimerClock } from "../paseo/deadline.ts";

export type BoundedStreamRead =
  | { kind: "ok"; bytes: Uint8Array }
  | { kind: "too_large" }
  | { kind: "timeout" }
  | { kind: "cancelled" }
  | { kind: "failed" };

type Destroyable = { destroy?: (error?: Error) => void };

function closeStream(stream: unknown) {
  const destroy = (stream as Destroyable | null)?.destroy;
  if (typeof destroy !== "function") return;
  try {
    destroy.call(stream);
  } catch {
    // A failing close must not replace the read result.
  }
}

export function closeMediaStream(stream: unknown) {
  closeStream(stream);
}

// Reads a platform stream up to a hard byte ceiling. The deadline settles even
// when the stream has no destroy(), and a failing close never changes a
// completed too_large/failed classification.
export async function readBoundedStream(
  stream: AsyncIterable<Uint8Array>,
  maxBytes: number,
  timeoutMs: number,
  clock: TimerClock,
  signal?: AbortSignal,
): Promise<BoundedStreamRead> {
  if (signal?.aborted) {
    closeStream(stream);
    return { kind: "cancelled" };
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  let timedOut = false;
  let cancelled = false;
  let finished = false;
  const deadline = Promise.withResolvers<"timeout">();
  const timer = clock.setTimeout(() => {
    timedOut = true;
    closeStream(stream);
    deadline.resolve("timeout");
  }, timeoutMs);
  const abort = Promise.withResolvers<"cancelled">();
  const onAbort = () => {
    cancelled = true;
    closeStream(stream);
    abort.resolve("cancelled");
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  const iterator = stream[Symbol.asyncIterator]();
  try {
    for (;;) {
      const next = iterator.next();
      next.catch(() => {});
      const winner = await Promise.race([
        next.then(step => ({ kind: "step" as const, step })),
        deadline.promise.then(kind => ({ kind })),
        abort.promise.then(kind => ({ kind })),
      ]);
      if (winner.kind === "timeout" || timedOut) return { kind: "timeout" };
      if (winner.kind === "cancelled" || cancelled || signal?.aborted) return { kind: "cancelled" };
      const step = winner.step;
      if (step.done) {
        finished = true;
        break;
      }
      const chunk = step.value;
      if (!(chunk instanceof Uint8Array)) return { kind: "failed" };
      total += chunk.byteLength;
      if (total > maxBytes) return { kind: "too_large" };
      chunks.push(chunk);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { kind: "ok", bytes };
  } catch {
    if (timedOut) return { kind: "timeout" };
    if (cancelled || signal?.aborted) return { kind: "cancelled" };
    return { kind: "failed" };
  } finally {
    clock.clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    if (!finished) closeStream(stream);
  }
}
