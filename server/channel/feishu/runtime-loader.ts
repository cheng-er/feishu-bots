import type * as Lark from "@larksuiteoapi/node-sdk";

export type LarkModule = typeof Lark;

export async function loadLark(): Promise<LarkModule> {
  if (typeof require === "undefined") return import("@larksuiteoapi/node-sdk");

  // The bundled SDK probes its own package.json while building its User-Agent.
  // The host supplies no module directory. Scope the sentinel to synchronous
  // initialization so other async work never observes it.
  const directoryKey = "__dirname";
  const needsDirectory = !(directoryKey in globalThis);
  if (needsDirectory) Object.defineProperty(globalThis, directoryKey, { value: "/", configurable: true });
  try {
    return require("@larksuiteoapi/node-sdk") as LarkModule;
  } finally {
    if (needsDirectory) Reflect.deleteProperty(globalThis, directoryKey);
  }
}
