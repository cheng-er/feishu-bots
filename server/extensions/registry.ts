import {
  G_CAPABILITIES_MAX_BYTES,
  parseGCapabilities,
  type GCapabilitiesV1,
} from "../../shared/g-common.ts";
import {
  G_CARD_REGISTRY_FILE,
  G_CARD_REGISTRY_MAX_BYTES,
  GCardRegistryV1Schema,
  type GCardRegistryV1,
  type GCardTemplateV1,
} from "../../shared/g-cards.ts";
import { logDiagnostic } from "../diag/log.ts";
import { parseRegistryJson, readRegistryFile } from "../f7/registry.ts";

export type GCardRegistrySnapshot = Readonly<{
  version: 1;
  cards: readonly Readonly<GCardTemplateV1>[];
}>;

export const EMPTY_G_CARD_REGISTRY: GCardRegistrySnapshot = Object.freeze({
  version: 1,
  cards: Object.freeze([]) as readonly Readonly<GCardTemplateV1>[],
});

export type GCardRegistryOptions = {
  // Runtime wiring enables this: templates also need an interactive_cards grant.
  capabilities?: boolean;
};

function freezeRegistry(registry: GCardRegistryV1): GCardRegistrySnapshot {
  for (const template of registry.cards) {
    Object.freeze(template.binding);
    Object.freeze(template.instance);
    for (const view of template.views) {
      for (const section of view.sections) Object.freeze(section);
      Object.freeze(view.sections);
      Object.freeze(view);
    }
    for (const command of template.commands) Object.freeze(command);
    for (const action of template.actions) Object.freeze(action);
    Object.freeze(template.views);
    Object.freeze(template.commands);
    Object.freeze(template.actions);
    Object.freeze(template);
  }
  Object.freeze(registry.cards);
  return Object.freeze(registry);
}

async function loadCapabilitiesOptional(root: string, signal?: AbortSignal): Promise<GCapabilitiesV1 | null> {
  try {
    const bytes = await readRegistryFile(root, "capabilities.v1.json", G_CAPABILITIES_MAX_BYTES, signal);
    if (signal?.aborted) return null;
    const raw = bytes === undefined
      ? undefined
      : new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const parsed = parseGCapabilities(raw);
    return parsed.status === "loaded" ? parsed.declaration : null;
  } catch {
    return null;
  }
}

function authorizedTemplates(
  registry: GCardRegistryV1,
  capabilities: GCapabilitiesV1,
): GCardTemplateV1[] {
  return registry.cards.filter(template => {
    if (capabilities.appId !== template.appId) return false;
    const declared = capabilities.bindings.find(binding =>
      binding.agentId === template.binding.agentId &&
      binding.chatId === template.binding.chatId &&
      binding.boundAt === template.binding.boundAt);
    if (!declared) return false;
    return capabilities.capabilities.some(grant =>
      grant.bindingId === declared.bindingId && grant.capability === "interactive_cards");
  });
}

/** Loads the independently versioned G4 declaration; absent or invalid input disables the capability. */
export async function loadGCardRegistry(
  root: string,
  signal?: AbortSignal,
  options?: GCardRegistryOptions,
): Promise<GCardRegistrySnapshot> {
  if (signal?.aborted) return EMPTY_G_CARD_REGISTRY;
  try {
    const bytes = await readRegistryFile(root, G_CARD_REGISTRY_FILE, G_CARD_REGISTRY_MAX_BYTES, signal);
    if (signal?.aborted || !bytes) return EMPTY_G_CARD_REGISTRY;
    // Strict JSON declarations do not carry a UTF-8 BOM.
    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
      throw new Error("Unexpected BOM");
    }
    const json = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const registry = GCardRegistryV1Schema.parse(parseRegistryJson(json));
    if (!options?.capabilities) return freezeRegistry(registry);

    const capabilities = await loadCapabilitiesOptional(root, signal);
    if (signal?.aborted) return EMPTY_G_CARD_REGISTRY;
    if (!capabilities) {
      logDiagnostic("G_NOT_AUTHORIZED", { operation: "loadGCardRegistry" });
      return EMPTY_G_CARD_REGISTRY;
    }
    const allowed = authorizedTemplates(registry, capabilities);
    for (const template of registry.cards) {
      if (!allowed.includes(template)) {
        logDiagnostic("G_NOT_AUTHORIZED", { operation: "loadGCardRegistry", template: template.id });
      }
    }
    return freezeRegistry({ version: 1, cards: allowed });
  } catch {
    if (!signal?.aborted) logDiagnostic("G_CONFIG_INVALID", { operation: "loadGCardRegistry" });
    return EMPTY_G_CARD_REGISTRY;
  }
}
