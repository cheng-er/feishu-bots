import type { PluginRpcContract, RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import {
  agentsList, bindingsList, bindingsRemove, pairingCreate, pairingCancel, botsList, botsDisable,
  credentialsClear, credentialsGet, credentialsTest, credentialsSave, connectionRestart, status,
  f6Get, f6StartIdentity, f6CreateChat, f6Retry, f6Abandon,
} from "../../shared/contracts.ts";
import { UserFacingError, type ErrorCode } from "../core/errors.ts";
import type { createRuntime, RuntimeStatus } from "../runtime.ts";
import { logDiagnostic } from "../diag/log.ts";
import { listAgents } from "../paseo/list-agents.ts";
type Failure = { ok: false; code: ErrorCode };
type Handler<C extends PluginRpcContract, R> =
  (input: RpcInput<C>, context: PluginHandlerContext) => R | Promise<R>;

function isThenable<T>(value: T | PromiseLike<T>): value is PromiseLike<T> {
  return typeof (value as PromiseLike<T> | null)?.then === "function";
}

function failure(rpc: string, error: unknown): Failure {
  if (error instanceof UserFacingError) return { ok: false, code: error.code };
  logDiagnostic("INTERNAL", { rpc, error: error instanceof Error ? error.name : typeof error });
  return { ok: false, code: "INTERNAL" };
}

export function registerRpc<C extends PluginRpcContract>(
  server: { handle(contract: C, handler: Handler<C, RpcOutput<C> | Failure>): void },
  contract: C,
  handler: (input: RpcInput<C>, context: PluginHandlerContext) => RpcOutput<C> | PromiseLike<RpcOutput<C>>,
) {
  server.handle(contract, (input, context) => {
    try {
      const result = handler(input, context);
      return isThenable(result) ? Promise.resolve(result).catch(error => failure(contract.name, error)) : result;
    } catch (error) {
      return failure(contract.name, error);
    }
  });
}

export function registerAgents(server: Pick<PluginServerContext, "handle">) {
  const lifetime = new AbortController();
  registerRpc(server, agentsList, (_input, context) => {
    if (lifetime.signal.aborted) throw new UserFacingError("STOPPED");
    return listAgents(context.paseo, lifetime.signal);
  });
  return () => lifetime.abort();
}

export async function readToolInjection(readConfig: () => Promise<unknown>): Promise<"enabled" | "disabled" | "unknown"> {
  try {
    const value = await readConfig() as { mcp?: { enabled?: unknown; injectIntoAgents?: unknown } } | null;
    const mcp = value?.mcp;
    if (mcp?.enabled === false || mcp?.injectIntoAgents === false) return "disabled";
    if (mcp?.enabled === true && mcp?.injectIntoAgents === true) return "enabled";
  } catch { /* An unavailable daemon config is unknown, not a status failure. */ }
  return "unknown";
}

export function registerStatus(server: Pick<PluginServerContext, "handle">, readStatus: () => RuntimeStatus,
  readConfig?: () => Promise<unknown>) {
  let active = true;
  registerRpc(server, status, (_input, context) => {
    if (!active) throw new UserFacingError("STOPPED");
    const reader = readConfig ?? (context?.paseo ? async () => (await context.paseo.config.get()).config : undefined);
    if (!reader) return { ok: true, ...readStatus() };
    return readToolInjection(reader).then(toolInjection => {
      if (!active) throw new UserFacingError("STOPPED");
      return { ok: true as const, ...readStatus(), toolInjection };
    });
  });
  return () => { active = false; };
}

export function registerPairing(server: Pick<PluginServerContext, "handle">, api: ReturnType<typeof createRuntime>["pairing"]) {
  let active = true;
  function guard() {
    if (!active) throw new UserFacingError("STOPPED");
  }
  registerRpc<typeof pairingCreate>(server, pairingCreate, async ({ agentId }) => {
    guard();
    return { ok: true, ...await api.create(agentId) };
  });
  registerRpc<typeof pairingCancel>(server, pairingCancel, async ({ agentId }) => {
    guard();
    return { ok: true, ...await api.cancel(agentId) };
  });
  registerRpc<typeof bindingsList>(server, bindingsList, async () => {
    guard();
    return { ok: true, ...await api.list() };
  });
  registerRpc<typeof bindingsRemove>(server, bindingsRemove, async ({ chatId }) => {
    guard();
    return { ok: true, ...await api.remove(chatId) };
  });
  return () => { active = false; };
}

export function registerCredentials(server: Pick<PluginServerContext, "handle">, api: ReturnType<typeof createRuntime>["credentials"]) {
  let active = true;
  function guard() {
    if (!active) throw new UserFacingError("STOPPED");
  }
  registerRpc<typeof credentialsGet>(server, credentialsGet, async () => {
    guard();
    return { ok: true, ...await api.get() };
  });
  registerRpc<typeof credentialsTest>(server, credentialsTest, async input => {
    guard();
    return { ok: true, ...await api.test(input) };
  });
  registerRpc<typeof credentialsSave>(server, credentialsSave, async input => {
    guard();
    return { ok: true, ...await api.save(input) };
  });
  registerRpc<typeof credentialsClear>(server, credentialsClear, async () => {
    guard();
    return { ok: true, ...await api.clear() };
  });
  registerRpc<typeof connectionRestart>(server, connectionRestart, async () => {
    guard();
    await api.restart();
    return { ok: true };
  });
  return () => { active = false; };
}

export function registerF6(server: Pick<PluginServerContext, "handle">, api: ReturnType<typeof createRuntime>["f6"],
  select?: (appId: string) => ReturnType<typeof createRuntime>["f6"] | undefined) {
  const lifetime = new AbortController();
  function guard() {
    if (lifetime.signal.aborted) throw new UserFacingError("STOPPED");
  }
  function forApp(appId?: string) {
    if (appId === undefined) return api;
    const selected = select?.(appId);
    if (!selected) throw new UserFacingError("NOT_CONFIGURED");
    return selected;
  }
  registerRpc<typeof f6Get>(server, f6Get, input => {
    guard();
    return { ok: true, ...forApp(input.appId).get() };
  });
  registerRpc<typeof f6StartIdentity>(server, f6StartIdentity, async input => {
    guard();
    return { ok: true, ...await forApp(input.appId).startIdentity() };
  });
  registerRpc<typeof f6CreateChat>(server, f6CreateChat, async (input, context) => {
    guard();
    const { appId, ...request } = input;
    return { ok: true, ...await forApp(appId).create(request, context.paseo, lifetime.signal) };
  });
  registerRpc<typeof f6Retry>(server, f6Retry, async input => {
    guard();
    const { appId, ...request } = input;
    return { ok: true, ...await forApp(appId).retry(request) };
  });
  registerRpc<typeof f6Abandon>(server, f6Abandon, async input => {
    guard();
    const { appId, ...request } = input;
    return { ok: true, ...await forApp(appId).abandon(request) };
  });
  return () => lifetime.abort();
}

/** Runtime adapter shared with management. disable must validate generation and perform
 * in-flight checking, confirmation and stopping atomically; reject unsafe/stale actions. */
export interface BotStatusSource {
  list(): Promise<import("../../shared/contracts.ts").BotStatusRow[]>;
  disable(appId: string, generation: string, inFlightGeneration?: string): Promise<void>;
}
export function registerBotStatus(server: Pick<PluginServerContext, "handle">, source: BotStatusSource) {
  let active = true;
  function guard() { if (!active) throw new UserFacingError("STOPPED"); }
  registerRpc<typeof botsList>(server, botsList, async () => {
    guard();
    const rows = await source.list();
    guard();
    return { ok: true, bots: rows.map(({ appId, name, status, profile, cwd, generation, inFlightCount, inFlightGeneration }) =>
      ({ appId, name, status, profile, cwd, generation, ...(inFlightCount === undefined ? {} : { inFlightCount }), ...(inFlightGeneration === undefined ? {} : { inFlightGeneration }) })) };
  });
  registerRpc<typeof botsDisable>(server, botsDisable, async ({ appId, generation, inFlightGeneration }) => {
    guard();
    await source.disable(appId, generation, inFlightGeneration);
    return { ok: true };
  });
  return () => { active = false; };
}
