import type * as Lark from "@larksuiteoapi/node-sdk";
import { UserFacingError } from "../../../shared/errors.ts";
import { logDiagnostic } from "../../diag/log.ts";

export type LarkModule = typeof Lark;

export async function loadLark(): Promise<LarkModule> {
  try {
    if (typeof require === "undefined") return await import("@larksuiteoapi/node-sdk");
    // SDK 1.76.0 only uses this path to probe ../ and ../../package.json.
    // A NUL component survives both resolutions and cannot name a real file.
    const directoryKey = "__dirname";
    const needsDirectory = !(directoryKey in globalThis);
    if (needsDirectory) Object.defineProperty(globalThis, directoryKey, {
      value: "/feishu-bots\0/sdk/lib", configurable: true,
    });
    try {
      return require("@larksuiteoapi/node-sdk") as LarkModule;
    } finally {
      if (needsDirectory) Reflect.deleteProperty(globalThis, directoryKey);
    }
  } catch (error) {
    logDiagnostic("FEISHU_UNAVAILABLE", { errorName: error instanceof Error ? error.name : "Unknown" });
    throw new UserFacingError("FEISHU_UNAVAILABLE");
  }
}
