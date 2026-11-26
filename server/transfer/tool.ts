import { createHash } from "node:crypto";
import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import {
  G_TOOL_NAMES, gTransferInputSchema,
  type GCapabilitiesV1, type GBindingDeclaration, type GTransferInput,
} from "../../shared/g-common.ts";
import type { Locale } from "../../shared/settings.ts";
import { logDiagnostic } from "../diag/log.ts";
import { messages } from "../i18n.ts";
import { createTransferController } from "./controller.ts";
import { hasTransferGrant, loadTransferDeclaration } from "./declaration.ts";
import { checkSession, currentBinding, type ReadySession } from "./plan.ts";
import type { RoleSlotSource } from "./slots.ts";
import type { TransferCardSender, TransferPort, TransferSession, TransferStore } from "./types.ts";

export interface TransferToolDeps {
  root: string;
  readSession(): TransferSession;
  sendCard: TransferCardSender;
  store: TransferStore;
  agent: TransferPort;
  slots?: RoleSlotSource;
  roleOwned?: (agentId: string) => boolean;
  locale(): Locale;
}

type SourceTool = {
  binding: GBindingDeclaration;
  definition: AgentToolDefinition;
};

// Mirrors the F7 tool: one declaration snapshot per contribution. Eligibility still
// follows the live app and binding, and each source only exposes its own route IDs.
export function createTransferTool(deps: TransferToolDeps) {
  const unload = new AbortController();
  let declaration: GCapabilitiesV1 | undefined;
  let tools = new Map<string, SourceTool>();

  const controller = createTransferController({
    store: deps.store,
    roleOwned: deps.roleOwned,
    readSession: deps.readSession,
    getDeclaration: () => declaration,
    agent: deps.agent,
    slots: deps.slots,
    sendCard: deps.sendCard,
    texts: () => messages(deps.locale()),
    sha256: text => createHash("sha256").update(text, "utf8").digest("hex"),
  });

  function liveSession(): ReadySession | null {
    try {
      const checked = checkSession(deps.readSession());
      return checked.ok ? checked.session : null;
    } catch {
      return null;
    }
  }

  function sourceFor(agentId: string): SourceTool | undefined {
    const current = declaration;
    const source = tools.get(agentId);
    if (!current || !source) return undefined;
    const session = liveSession();
    if (!session || session.appId !== current.appId) return undefined;
    return currentBinding(session, source.binding) === null ? undefined : source;
  }

  function build(loaded: GCapabilitiesV1): Map<string, SourceTool> {
    const built = new Map<string, SourceTool>();
    for (const binding of loaded.bindings) {
      if (!hasTransferGrant(loaded, binding.bindingId)) continue;
      const routes = loaded.routes
        .filter(route => route.sourceBindingId === binding.bindingId)
        .map(route => route.routeId);
      if (routes.length === 0) continue;
      const input = gTransferInputSchema(routes);
      const definition = defineAgentTool({
        name: G_TOOL_NAMES.transfer,
        description: "Transfer a passage to the Paseo agent currently assigned to a declared role slot. " +
          "Reuse the request ID for the same transfer; a changed passage needs a new ID.",
        input,
        async execute(raw: GTransferInput, context) {
          const texts = messages(deps.locale());
          const parsed = input.safeParse(raw);
          if (!parsed.success) {
            return {
              structuredContent: { status: "rejected", code: "G_NOT_AUTHORIZED", retryAfterMs: null },
              text: texts.errG_NOT_AUTHORIZED,
              isError: true,
            };
          }
          try {
            const signal = AbortSignal.any([context.signal, unload.signal]);
            const outcome = await controller.execute({ agentId: context.agent.id, input: parsed.data, signal });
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
      built.set(binding.agentId, { binding, definition });
    }
    return built;
  }

  void loadTransferDeclaration(deps.root, unload.signal).then(result => {
    if (unload.signal.aborted) return;
    if (result.status === "loaded") {
      declaration = result.declaration;
      tools = build(declaration);
    } else if (result.status === "invalid") {
      logDiagnostic("G_CONFIG_INVALID", { operation: "load-capabilities" });
    }
  }).catch(() => {
    if (!unload.signal.aborted) logDiagnostic("G_CONFIG_INVALID", { operation: "load-capabilities" });
  });

  return {
    approved(agentId: string): boolean {
      return sourceFor(agentId) !== undefined;
    },
    current(agentId?: string): AgentToolDefinition | undefined {
      if (agentId !== undefined) return sourceFor(agentId)?.definition;
      // Introspection without a caller: report the first source that is eligible now.
      for (const candidate of tools.keys()) {
        const source = sourceFor(candidate);
        if (source) return source.definition;
      }
      return undefined;
    },
    stop() {
      unload.abort();
      declaration = undefined;
      tools = new Map();
    },
  };
}
