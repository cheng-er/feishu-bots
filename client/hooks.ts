import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRpc } from "@getpaseo/plugin/client";
import { agentsList, bindingsList, credentialsGet, status } from "../shared/contracts.ts";
import type { ErrorCode } from "../shared/errors.ts";
import { createReader } from "./refresh.ts";

type Reply<Value> = Value | { ok: false; code: ErrorCode };
function useReader<Value extends { ok: true }>(call: (input: {}) => Promise<Reply<Value>>) {
  const [value, setValue] = useState<Value>();
  const [error, setError] = useState<ErrorCode | null>(null);
  const reader = useMemo(() => createReader(() => call({}), result => {
    if (result.ok) setValue(result);
    setError(result.ok ? null : result.code);
  }), [call]);
  useEffect(() => () => reader.invalidate(), [reader]);
  return { value, error, refresh: reader.refresh };
}
export function useDashboard() {
  const connection = useReader(useRpc(status));
  const credentials = useReader(useRpc(credentialsGet));
  const agents = useReader(useRpc(agentsList));
  const list = useReader(useRpc(bindingsList));
  const refresh = useCallback(() => {
    void connection.refresh(); void credentials.refresh(); void list.refresh(); void agents.refresh();
  }, [connection.refresh, credentials.refresh, list.refresh, agents.refresh]);
  useEffect(() => {
    refresh();
    const interval = setInterval(refresh, 5000);
    return () => clearInterval(interval);
  }, [refresh]);
  return { connection, credentials, list, agents, refresh };
}
export type Dashboard = ReturnType<typeof useDashboard>;

export function useAction(refresh: () => void) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<ErrorCode | null>(null);
  const locked = useRef(false);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  async function run<Value extends { ok: true }>(name: string, call: () => Promise<Reply<Value>>, done: (result: Value) => void) {
    if (locked.current) return;
    locked.current = true; setBusy(name); setError(null);
    try {
      const result = await call();
      if (!live.current) return;
      if (result.ok) { done(result); refresh(); }
      else setError(result.code);
    } catch { if (live.current) setError("PASEO_UNAVAILABLE"); }
    finally { locked.current = false; if (live.current) setBusy(null); }
  }
  return { busy, error, run };
}
