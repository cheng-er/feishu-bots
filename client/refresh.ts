import type { ErrorCode } from "../shared/errors.ts";

type Failure = { ok: false; code: ErrorCode };
export function createReader<Value extends { ok: true }>(read: () => Promise<Value | Failure>, publish: (value: Value | Failure) => void) {
  let generation = 0;
  return {
    invalidate() { generation++; },
    async refresh() {
      const current = ++generation;
      let result: Value | { ok: false; code: ErrorCode };
      try { result = await read(); } catch { result = { ok: false, code: "PASEO_UNAVAILABLE" }; }
      if (current === generation) publish(result);
    },
  };
}
