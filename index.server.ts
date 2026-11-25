import type { PluginServerContext } from "@getpaseo/plugin/server";
import { preferences } from "./shared/settings.ts";
import { registerAgents, registerCredentials, registerF6, registerPairing, registerStatus } from "./server/rpc/register.ts";

import { dirname } from "node:path";
import { createRuntime } from "./server/runtime.ts";
import { dataRoot } from "./server/store/paths.ts";
import { logDiagnostic } from "./server/diag/log.ts";

export default function contribute(server: PluginServerContext) {
  const root = dataRoot();
  const runtime = createRuntime({ root, preferences: server.registerSettings(preferences), home: dirname(dirname(root)), streaming: true, approvals: true });
  const unregisterAgents = registerAgents(server);
  const unregister = registerStatus(server, runtime.status);
  const unregisterPairing = registerPairing(server, runtime.pairing);
  const unregisterCredentials = registerCredentials(server, runtime.credentials);
  const unregisterF6 = registerF6(server, runtime.f6);
  void runtime.start().catch(() => logDiagnostic("INTERNAL"));
  return () => { unregisterAgents(); unregister(); unregisterPairing(); unregisterCredentials(); unregisterF6(); return runtime.dispose(); };
}
