import { defineAgentTool, type AgentToolResult } from "@getpaseo/plugin/server";
import { F7SendInputSchema, type F7SendOutput } from "../../shared/f7-cards.ts";
import type { Locale } from "../../shared/settings.ts";
import { renderExtensionCard } from "../core/extension-card.ts";
import { logDiagnostic } from "../diag/log.ts";
import { messages } from "../i18n.ts";
import { EMPTY_CARD_REGISTRY, loadRegistry } from "./registry.ts";
import { createF7SendController, type F7SessionSnapshot } from "./send.ts";
import type { SharedCardBudget } from "../extensions/budget.ts";

function toolResult(result: F7SendOutput, texts: ReturnType<typeof messages>): AgentToolResult {
  if (result.ok) return { structuredContent: result, text: texts.f7Sent };
  const text = result.code === "SEND_UNCERTAIN" ? texts.f7SendUncertain : texts[`err${result.code}`];
  return { structuredContent: result, text, isError: true };
}

export function createF7AgentTool(
  root: string,
  readSession: () => F7SessionSnapshot,
  locale: () => Locale,
  budget?: SharedCardBudget,
) {
  const unload = new AbortController();
  let registry = EMPTY_CARD_REGISTRY;
  const controller = createF7SendController({
    nowMs: () => performance.now(),
    getRegistry: () => ({ version: registry.version, cards: [...registry.cards] }),
    readSession,
    renderCard: renderExtensionCard,
    ...(budget ? { budget } : {}),
  });

  const tool = defineAgentTool({
    name: "feishu_bots_send_card",
    description: "Send an approved custom card to its linked Feishu group. Reuse the request ID for the same publication.",
    input: F7SendInputSchema,
    async execute(input, context) {
      let texts = messages();
      try {
        texts = messages(locale());
        const result = await controller.send({ agentId: context.agent.id, input, signal: context.signal });
        return toolResult(result, texts);
      } catch {
        logDiagnostic("INTERNAL", { operation: "f7.tool" });
        return toolResult({ ok: false, code: "INTERNAL", retryAfterMs: null }, texts);
      }
    },
  });

  void loadRegistry(root, unload.signal).then(snapshot => {
    if (!unload.signal.aborted) registry = snapshot;
  }).catch(() => {
    if (!unload.signal.aborted) logDiagnostic("F7_CONFIG_INVALID", { operation: "loadRegistry" });
  });

  return {
    tool,
    approved: (agentId: string, session?: F7SessionSnapshot) => registry.cards.some(card =>
      card.binding.agentId === agentId && (session === undefined || (session.kind === "ready" &&
        card.appId === session.appId && session.bindings.some(binding =>
          binding.agentId === agentId && binding.chatId === card.binding.chatId && binding.boundAt === card.binding.boundAt)))),
    stop() {
      unload.abort();
      controller.stop();
      registry = EMPTY_CARD_REGISTRY;
    },
  };
}
