import { defineAgentTool, type AgentToolResult } from "@getpaseo/plugin/server";
import { GSendFileInputSchema, G_TOOL_NAMES } from "../../shared/g-common.ts";
import type { Locale } from "../../shared/settings.ts";
import { logDiagnostic } from "../diag/log.ts";
import { messages } from "../i18n.ts";
import { MediaRequestStore } from "../store/media-files.ts";
import type { MediaCapabilitySource } from "./capabilities.ts";
import { createMediaOutbound, type MediaSendResult, type MediaSessionSnapshot } from "./outbound.ts";

function toolResult(result: MediaSendResult, texts: ReturnType<typeof messages>): AgentToolResult {
  if (result.status === "confirmed") return { structuredContent: result, text: texts.mediaSent };
  if (result.status === "queued") return { structuredContent: result, text: texts.mediaQueued };
  if (result.status === "uncertain") return { structuredContent: result, text: texts.mediaUncertain, isError: true };
  const text = result.code === "G_INVALID_DATA" && "reason" in result
    ? result.reason === "too_large" ? texts.mediaTooLarge
      : result.reason === "unsafe_path" ? texts.mediaUnsafePath
      : result.reason === "host_failed" ? texts.mediaRejected
      : texts.mediaInvalidType
    : (texts as Record<string, string>)[`err${result.code}`] ?? texts.mediaRejected;
  return { structuredContent: { status: result.status, code: result.code, retryAfterMs: result.retryAfterMs }, text, isError: true };
}

// G1: one tool for approved foreground interactive agents. The plugin reloads
// the operator declaration and rechecks it both when contributing and running.
export function createMediaAgentTool(
  root: string,
  capabilities: MediaCapabilitySource,
  readSession: () => MediaSessionSnapshot,
  locale: () => Locale,
  now: () => string,
  signal?: AbortSignal,
) {
  let requests: MediaRequestStore | undefined;
  let outbound: ReturnType<typeof createMediaOutbound> | undefined;
  void (async () => {
    requests = new MediaRequestStore({ root, signal });
    await requests.load();
    outbound = createMediaOutbound({ readSession, capabilities, requests, now, signal });
  })().catch(() => {
    logDiagnostic("INTERNAL", { operation: "media.requests" });
  });

  const tool = defineAgentTool({
    name: G_TOOL_NAMES.sendFile,
    description: "Send one ordinary file from this agent's working directory to its linked Feishu group (the owner's own bound group). " +
      "The destination is fixed by the plugin and cannot be specified by the model. " +
      "The plugin verifies the group's send_file permission, owner-only sender authorization, and working directory path boundaries, rejecting the call if any check fails. " +
      "When the owner asks in this linked group to send a file from the working directory, calling this tool is normal and expected. " +
      "Relative path only; reuse the request ID for the same file.",
    input: GSendFileInputSchema,
    async execute(input, context) {
      let texts = messages();
      try {
        texts = messages(locale());
        if (!outbound) return toolResult({ status: "rejected", code: "INTERNAL", retryAfterMs: null }, texts);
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
    approved: (agentId: string) => outbound?.authorized(agentId) ?? false,
    async stop() {
      await requests?.close();
    },
  };
}
