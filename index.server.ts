import type { PluginServerContext } from "@getpaseo/plugin/server";
import { preferences } from "./shared/settings.ts";
import { registerAgents, registerCredentials, registerF6, registerPairing, registerStatus } from "./server/rpc/register.ts";

import { dirname } from "node:path";
import { createRuntime } from "./server/runtime.ts";
import { dataRoot } from "./server/store/paths.ts";
import { logDiagnostic } from "./server/diag/log.ts";
import { createF7AgentTool } from "./server/f7/agent-tool.ts";
import { createNoticeAgentTool } from "./server/notices/tool.ts";

export default function contribute(server: PluginServerContext) {
  const root = dataRoot();
  const runtime = createRuntime({ root, preferences: server.registerSettings(preferences), home: dirname(dirname(root)), streaming: true, approvals: true });
  const unregisterAgents = registerAgents(server);
  const unregister = registerStatus(server, runtime.status);
  const unregisterPairing = registerPairing(server, runtime.pairing);
  const unregisterCredentials = registerCredentials(server, runtime.credentials);
  const unregisterF6 = registerF6(server, runtime.f6);
  const f7 = createF7AgentTool(root, runtime.readF7Session, runtime.locale);
  const g6 = createNoticeAgentTool(runtime.notices, runtime.locale);
  let unregisterF7: (() => void) | undefined;
  try {
    unregisterF7 = server.addHook("agent.open.before", async ({ request }, { signal }) => {
      if (!signal.aborted && request.purpose === "interactive" && request.background === false) {
        const tools = [...request.tools];
        if (f7.approved(request.agentId)) tools.push(f7.tool);
        if (g6.approved(request.agentId)) tools.push(g6.tool);
        if (tools.length !== request.tools.length) return { ...request, tools };
      }
    });
  } catch {
    f7.stop();
    logDiagnostic("INTERNAL", { operation: "f7.register" });
  }
  void runtime.start().catch(() => logDiagnostic("INTERNAL"));
  return () => {
    f7.stop();
    try {
      unregisterF7?.();
    } catch {
      logDiagnostic("INTERNAL", { operation: "f7.unregister" });
    }
    unregisterAgents();
    unregister();
    unregisterPairing();
    unregisterCredentials();
    unregisterF6();
    return runtime.dispose();
  };
}
