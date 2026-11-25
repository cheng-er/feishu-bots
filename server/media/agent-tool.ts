import { defineAgentTool, type AgentToolResult } from "@getpaseo/plugin/server";
import { GSendFileInputSchema, G_TOOL_NAMES, type GOperationResult } from "../../shared/g-common.ts";
import type { Locale } from "../../shared/settings.ts";
import { logDiagnostic } from "../diag/log.ts";
import { messages } from "../i18n.ts";
import { MediaRequestStore } from "../store/media-files.ts";
import type { MediaCapabilitySource } from "./capabilities.ts";
import { createMediaOutbound, type MediaSessionSnapshot } from "./outbound.ts";

function toolResult(result: GOperationResult, texts: ReturnType<typeof messages>): AgentToolResult {
  if (result.status === "confirmed") return { structuredContent: result, text: texts.mediaSent };
  if (result.status === "queued") return { structuredContent: result, text: texts.mediaQueued };
  if (result.status === "uncertain") return { structuredContent: result, text: texts.mediaUncertain, isError: true };
  const text = (texts as Record<string, string>)[`err${result.code}`] ?? texts.mediaRejected;
  return { structuredContent: result, text, isError: true };
}

// G1: one tool for approved foreground interactive agents. The plugin reloads
// the operator declaration and rechecks it both when contributing and running.
export function createMediaAgentTool(
  root: string,
  capabilities: MediaCapabilitySource,
  readSession: () => MediaSessionSnapshot,
  locale: () => Locale,
  now: () => string,
) {
  const requests = new MediaRequestStore({ root });
  const outbound = createMediaOutbound({ readSession, capabilities, requests, now });
  let ready = false;
  void requests.load().then(() => { ready = true; }).catch(() => {
    logDiagnostic("INTERNAL", { operation: "media.requests" });
  });

  const tool = defineAgentTool({
    name: G_TOOL_NAMES.sendFile,
    description: "Send one ordinary file below the agent's working directory to its linked Feishu group. " +
      "Relative path only; reuse the request ID for the same file.",
    input: GSendFileInputSchema,
    async execute(input, context) {
      let texts = messages();
      try {
        texts = messages(locale());
        if (!ready) return toolResult({ status: "rejected", code: "INTERNAL", retryAfterMs: null }, texts);
        const result = await outbound.send({ agentId: context.agent.id, input, signal: context.signal });
        return toolResult(result, texts);
      } catch {
        logDiagnostic("INTERNAL", { operation: "media.tool" });
        return toolResult({ status: "rejected", code: "INTERNAL", retryAfterMs: null }, texts);
      }
    },
  });

  return {
    tool,
    approved: (agentId: string) => ready && outbound.authorized(agentId),
    stop() {
      return requests.close();
    },
  };
}
