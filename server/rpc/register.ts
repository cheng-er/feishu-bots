import type { PluginServerContext } from "@getpaseo/plugin/server";
import { status } from "../../shared/contracts.ts";
import type { ErrorCode } from "../../shared/errors.ts";
import { readStatus } from "../core/index.ts";

function failure(code: ErrorCode) {
  return { ok: false, code } as const;
}

export function registerStatus(server: PluginServerContext) {
  let active = true;
  server.handle(status, () => {
    if (!active) return failure("STOPPED");
    try {
      return { ok: true, ...readStatus() } as const;
    } catch {
      return failure("INTERNAL");
    }
  });
  return () => { active = false; };
}
