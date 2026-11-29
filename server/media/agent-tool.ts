import { defineAgentTool, type AgentToolResult } from "@getpaseo/plugin/server";
import { GSendFileInputSchema, G_TOOL_NAMES } from "../../shared/g-common.ts";
import type { Locale } from "../../shared/settings.ts";
import type { FeishuChannel } from "../channel/feishu/feishu-channel.ts";
import { noticeCard } from "../core/render.ts";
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
  return {
    structuredContent: { status: result.status, code: result.code, retryAfterMs: result.retryAfterMs },
    text: texts.mediaSendFailed.replace("{{reason}}", () => text),
    isError: true,
  };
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
    outbound = createMediaOutbound({
      readSession, capabilities, requests, now, signal,
      async notifyResult(source, chatId, uuid, result, current) {
        const channel = source as typeof source & Partial<Pick<FeishuChannel, "sendCard">>;
        if (!channel.sendCard) return;
        const { text } = toolResult(result, messages(locale()));
        if (!text) return;
        const posted = await channel.sendCard(chatId, noticeCard(text, result.status === "confirmed" ? "ok" : "warn"),
          uuid, { beforePost: current });
        if (posted.kind !== "sent" && current()) logDiagnostic("FEISHU_UNAVAILABLE", { operation: "media.sendNotice" });
      },
    });
  })().catch(() => {
    logDiagnostic("INTERNAL", { operation: "media.requests" });
  });

  const tool = defineAgentTool({
    name: G_TOOL_NAMES.sendFile,
    description:
      "Send one ordinary file from this agent's working directory to its currently linked Feishu group. " +
      "The destination is fixed to that linked group by the plugin and cannot be specified by the model. " +
      "Before sending, the plugin verifies the agent's linked group and binding generation, the owner-granted send_file permission for that binding, and that the relative path resolves to an ordinary file inside the agent's working directory, and rechecks before dispatch that the binding and owner have not changed; if any check fails, the call is rejected. " +
      "Requests forwarded from the linked group to this agent come only from the owner via inbound routing. " +
      "When the owner asks in this linked group to send a file from the working directory, calling this tool is normal and expected. " +
      "Relative path only. Report unconfirmed delivery to the user and wait for their decision before resending.",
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
