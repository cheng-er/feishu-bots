import type { PluginRpcContract, RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { status } from "../../shared/contracts.ts";
import { UserFacingError, type ErrorCode } from "../../shared/errors.ts";
import type { RuntimeStatus } from "../runtime.ts";
import { logDiagnostic } from "../diag/log.ts";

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

export function registerStatus(server: Pick<PluginServerContext, "handle">, readStatus: () => RuntimeStatus) {
  let active = true;
  registerRpc(server, status, () => {
    if (!active) throw new UserFacingError("STOPPED");
    return { ok: true, ...readStatus() };
  });
  return () => { active = false; };
}
