import { defineAgentTool, type AgentToolResult } from "@getpaseo/plugin/server";
import { G_TOOL_NAMES, GNotifyInputSchema, type GOperationResult } from "../../shared/g-common.ts";
import type { Locale } from "../../shared/settings.ts";
import { logDiagnostic } from "../diag/log.ts";
import { messages } from "../i18n.ts";
import type { NoticeManager } from "./manager.ts";

function resultText(result: GOperationResult, texts: ReturnType<typeof messages>): string {
  switch (result.status) {
    case "queued": return texts.noticeQueued;
    case "confirmed": return texts.noticeSent;
    case "uncertain": return texts.noticeUncertain;
    case "rejected": return texts[`err${result.code}`];
  }
}

function toolResult(result: GOperationResult, texts: ReturnType<typeof messages>): AgentToolResult {
  const text = resultText(result, texts);
  return result.status === "rejected"
    ? { structuredContent: result, text, isError: true }
    : { structuredContent: result, text };
}

export function createNoticeAgentTool(manager: NoticeManager, locale: () => Locale) {
  const tool = defineAgentTool({
    name: G_TOOL_NAMES.notify,
    description: "Send a notification to your linked Feishu group. Reuse the request ID for the same notification.",
    input: GNotifyInputSchema,
    async execute(input, context) {
      let texts = messages();
      try {
        texts = messages(locale());
        const result = await manager.submitTool({
          agentId: context.agent.id,
          background: context.agent.background,
          input,
          signal: context.signal,
        });
        return toolResult(result, texts);
      } catch {
        logDiagnostic("INTERNAL", { operation: "notices.tool" });
        return toolResult({ status: "rejected", code: "INTERNAL", retryAfterMs: null }, texts);
      }
    },
  });
  return { tool, approved: (agentId: string) => manager.approved(agentId) };
}
