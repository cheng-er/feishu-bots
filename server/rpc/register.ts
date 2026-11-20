import type { PluginRpcContract, RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { status } from "../../shared/contracts.ts";
import { UserFacingError, type ErrorCode } from "../../shared/errors.ts";
import { readStatus } from "../core/index.ts";
import { logDiagnostic } from "../diag/log.ts";

type Failure = { ok: false; code: ErrorCode };
type Handler<C extends PluginRpcContract, R> =
  (input: RpcInput<C>, context: PluginHandlerContext) => R | Promise<R>;

function failure(error: unknown): Failure {
  if (error instanceof UserFacingError) return { ok: false, code: error.code };
  logDiagnostic("INTERNAL");
  return { ok: false, code: "INTERNAL" };
}

export function registerRpc<C extends PluginRpcContract>(
  server: { handle(contract: C, handler: Handler<C, RpcOutput<C> | Failure>): void },
  contract: C,
  handler: Handler<C, RpcOutput<C>>,
) {
  server.handle(contract, (input, context) => {
    try {
      const result = handler(input, context);
      return result instanceof Promise ? result.catch(failure) : result;
    } catch (error) {
      return failure(error);
    }
  });
}

export function registerStatus(server: Pick<PluginServerContext, "handle">) {
  let active = true;
  registerRpc(server, status, () => {
    if (!active) throw new UserFacingError("STOPPED");
    return { ok: true, ...readStatus() };
  });
  return () => { active = false; };
}
