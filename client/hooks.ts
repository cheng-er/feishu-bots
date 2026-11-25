import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRpc } from "@getpaseo/plugin/client";
import { agentsList, bindingsList, credentialsGet, f6Get, status, type F6GetOutput } from "../shared/contracts.ts";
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
function useF6Reader(call: (input: {}) => Promise<F6GetOutput>) {
  const [state, setState] = useState<{
    value?: Extract<F6GetOutput, { ok: true }>;
    error: ErrorCode | null;
    readId: number;
  }>({ error: null, readId: 0 });
  const counter = useRef(0);
  const activeRead = useRef(0);
  const reader = useMemo(() => createReader(
    () => {
      activeRead.current = ++counter.current;
      return call({});
    },
    result => {
      const completedId = activeRead.current;
      setState(prev => ({
        value: result.ok ? result : prev.value,
        error: result.ok ? null : result.code,
        readId: result.ok ? completedId : prev.readId,
      }));
    },
  ), [call]);
  useEffect(() => () => reader.invalidate(), [reader]);
  const startedReadId = useCallback(() => counter.current, []);
  return { value: state.value, error: state.error, readId: state.readId, startedReadId, refresh: reader.refresh };
}
export function useDashboard() {
  const connection = useReader(useRpc(status));
  const credentials = useReader(useRpc(credentialsGet));
  const agents = useReader(useRpc(agentsList));
  const list = useReader(useRpc(bindingsList));
  const f6 = useF6Reader(useRpc(f6Get));
  const [revision, setRevision] = useState(0);
  const prevAppId = useRef<string | null | undefined>(undefined);
  const readAll = useCallback((afterAction = false) => {
    void connection.refresh(afterAction); void credentials.refresh(afterAction); void list.refresh(afterAction); void agents.refresh(afterAction); void f6.refresh(afterAction);
  }, [connection.refresh, credentials.refresh, list.refresh, agents.refresh, f6.refresh]);
  useEffect(() => {
    if (!credentials.value) return;
    const nextAppId = credentials.value.appId;
    if (prevAppId.current !== undefined && prevAppId.current !== nextAppId) {
      void f6.refresh(true);
    }
    prevAppId.current = nextAppId;
  }, [credentials.value, f6.refresh]);
  useEffect(() => {
    readAll();
    const interval = setInterval(readAll, 5000);
    return () => clearInterval(interval);
  }, [readAll]);
  const refresh = useCallback(() => { setRevision(value => value + 1); readAll(true); }, [readAll]);
  return { connection, credentials, list, agents, f6, revision, refresh };
}
export type Dashboard = ReturnType<typeof useDashboard>;

export function useAction({ refresh, connection, credentials, revision }: Dashboard) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<ErrorCode | null>(null);
  useEffect(() => setError(null), [connection.value?.state, credentials?.value?.appId, revision]);
  const locked = useRef(false);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  async function run<Value extends { ok: true }>(
    name: string,
    call: () => Promise<Reply<Value>>,
    done: (result: Value) => void,
    accept?: () => boolean,
  ) {
    if (locked.current) return;
    locked.current = true; setBusy(name); setError(null);
    try {
      const result = await call();
      if (!live.current || (accept && !accept())) return;
      if (result.ok) { done(result); refresh(); }
      else setError(result.code);
    } catch { if (live.current && (!accept || accept())) setError("PASEO_UNAVAILABLE"); }
    finally { locked.current = false; if (live.current) setBusy(null); }
  }
  return { busy, error, run };
}
