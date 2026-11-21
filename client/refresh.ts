import type { ErrorCode } from "../shared/errors.ts";

type Failure = { ok: false; code: ErrorCode };
export function createReader<Value extends { ok: true }>(read: () => Promise<Value | Failure>, publish: (value: Value | Failure) => void) {
  let generation = 0, busy = false, queued = false;
  let cancelRead: (() => void) | undefined;
  const failure: Failure = { ok: false, code: "PASEO_UNAVAILABLE" };
  async function refresh(afterAction = false) {
    if (busy) { if (afterAction) queued = true; return; }
    busy = true;
    const current = generation;
    try {
      do {
        queued = false;
        let result: Value | Failure;
        let timedOut = false;
        const deadline = new Promise<Failure>(resolve => {
          const timer = setTimeout(() => {
            timedOut = true;
            resolve(failure);
          }, 10_000);
          cancelRead = () => { clearTimeout(timer); resolve(failure); };
        });
        const cancel = cancelRead;
        try { result = await Promise.race([read(), deadline]); }
        catch { result = failure; }
        finally {
          cancel?.();
          if (current === generation) cancelRead = undefined;
        }
        if (current !== generation) return;
        if (timedOut || !queued) publish(result);
      } while (queued);
    } finally { if (current === generation) busy = false; }
  }
  return { refresh, invalidate() { generation++; cancelRead?.(); cancelRead = undefined; busy = false; queued = false; } };
}
