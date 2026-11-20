import type { PluginServerContext } from "@getpaseo/plugin/server";
import { registerPairing, registerStatus } from "./server/rpc/register.ts";

import { dirname } from "node:path";
import { createRuntime } from "./server/runtime.ts";
import { dataRoot } from "./server/store/paths.ts";
import { logDiagnostic } from "./server/diag/log.ts";

export default function contribute(server: PluginServerContext) {
  const root = dataRoot();
  const runtime = createRuntime({ root, home: dirname(dirname(root)) });
  const unregister = registerStatus(server, runtime.status);
  const unregisterPairing = registerPairing(server, runtime.pairing);
  void runtime.start().catch(() => logDiagnostic("INTERNAL"));
  return () => { unregister(); unregisterPairing(); return runtime.stop(); };
}
