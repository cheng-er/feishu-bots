import { createHash } from "node:crypto";
import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { G_TOOL_NAMES, gTransferInputSchema, type GCapabilitiesV1, type GTransferInput } from "../../shared/g-common.ts";
import type { Locale } from "../../shared/settings.ts";
import { logDiagnostic } from "../diag/log.ts";
import { messages } from "../i18n.ts";
import { createTransferController } from "./controller.ts";
import { approvedTransferAgent, loadTransferDeclaration, transferRouteIds } from "./declaration.ts";
import type { TransferCardSender, TransferPort, TransferSession, TransferStore } from "./types.ts";

export interface TransferToolDeps {
  root: string;
  readSession(): TransferSession;
  sendCard: TransferCardSender;
  store: TransferStore;
  agent: TransferPort;
  locale(): Locale;
}

// Mirrors the F7 tool: one declaration snapshot per contribution, and the host reopens
// the interactive session after installing or replacing the file.
export function createTransferTool(deps: TransferToolDeps) {
  const unload = new AbortController();
  let declaration: GCapabilitiesV1 | undefined;
  let definition: AgentToolDefinition | undefined;

  const controller = createTransferController({
    store: deps.store,
    readSession: deps.readSession,
    getDeclaration: () => declaration,
    agent: deps.agent,
    sendCard: deps.sendCard,
    texts: () => messages(deps.locale()),
    sha256: text => createHash("sha256").update(text, "utf8").digest("hex"),
  });

  void loadTransferDeclaration(deps.root, unload.signal).then(result => {
    if (unload.signal.aborted) return;
    if (result.status === "loaded") {
      declaration = result.declaration;
      const routes = transferRouteIds(declaration);
      if (routes.length === 0) return;
      definition = defineAgentTool({
        name: G_TOOL_NAMES.transfer,
        description: "Transfer a passage to the Paseo agent currently assigned to a declared role slot. " +
          "Reuse the request ID for the same transfer; a changed passage needs a new ID.",
        input: gTransferInputSchema(routes),
        async execute(input: GTransferInput, context) {
          const texts = messages(deps.locale());
          try {
            const signal = AbortSignal.any([context.signal, unload.signal]);
            const outcome = await controller.execute({ agentId: context.agent.id, input, signal });
            const failed = outcome.result.status === "rejected" || outcome.result.status === "uncertain";
            return {
              structuredContent: outcome.result,
              text: outcome.text,
              ...(failed ? { isError: true } : {}),
            };
          } catch {
            logDiagnostic("INTERNAL", { operation: "g3.transfer" });
            return {
              structuredContent: { status: "rejected", code: "INTERNAL", retryAfterMs: null },
              text: texts.errINTERNAL,
              isError: true,
            };
          }
        },
      });
    } else if (result.status === "invalid") {
      logDiagnostic("G_CONFIG_INVALID", { operation: "load-capabilities" });
    }
  }).catch(() => {
    if (!unload.signal.aborted) logDiagnostic("G_CONFIG_INVALID", { operation: "load-capabilities" });
  });

  return {
    approved(agentId: string): boolean {
      return declaration !== undefined && definition !== undefined && approvedTransferAgent(declaration, agentId);
    },
    current(): AgentToolDefinition | undefined {
      return definition;
    },
    stop() {
      unload.abort();
      declaration = undefined;
      definition = undefined;
    },
  };
}
