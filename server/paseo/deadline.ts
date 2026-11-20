import { UserFacingError } from "../../shared/errors.ts";

export interface TimerClock {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}
export const systemClock: TimerClock = {
  setTimeout,
  clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export function wait(ms: number, signal?: AbortSignal, clock = systemClock): Promise<void> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const handle = clock.setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    function abort() {
      clock.clearTimeout(handle);
      reject(new UserFacingError("STOPPED"));
    }
    signal?.addEventListener("abort", abort, { once: true });
  });
}

export async function within<T>(operation: Promise<T>, ms: number, signal?: AbortSignal): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    return await new Promise<T>((resolve, reject) => {
      operation.then(resolve, reject);
      abort = () => reject(new UserFacingError("STOPPED"));
      if (signal?.aborted) { abort(); return; }
      signal?.addEventListener("abort", abort, { once: true });
      timer = setTimeout(() => reject(new UserFacingError("PASEO_UNAVAILABLE")), ms);
    });
  } finally {
    if (abort) signal?.removeEventListener("abort", abort);
    clearTimeout(timer);
  }
}
