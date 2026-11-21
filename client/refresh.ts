import type { ErrorCode } from "../shared/errors.ts";

type Failure = { ok: false; code: ErrorCode };
export function createReader<Value extends { ok: true }>(read: () => Promise<Value | Failure>, publish: (value: Value | Failure) => void) {
  let generation = 0, busy = false, queued = false;
  async function refresh(afterAction = false) {
    if (busy) { if (afterAction) queued = true; return; }
    busy = true;
    const current = generation;
    try {
      do {
        queued = false;
        let result: Value | Failure;
        try { result = await read(); } catch { result = { ok: false, code: "PASEO_UNAVAILABLE" }; }
        if (current !== generation) return;
        if (!queued) publish(result);
      } while (queued);
    } finally { if (current === generation) busy = false; }
  }
  return { refresh, invalidate() { generation++; busy = false; queued = false; } };
}
