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

/** Loads the independently versioned G4 card declaration; absent or invalid input disables the capability. */
export async function loadGCardRegistry(
  root: string,
  signal?: AbortSignal,
): Promise<GCardRegistrySnapshot> {
  if (signal?.aborted) return EMPTY_G_CARD_REGISTRY;
  try {
    const bytes = await readRegistryFile(root, G_CARD_REGISTRY_FILE, G_CARD_REGISTRY_MAX_BYTES, signal);
    if (signal?.aborted || !bytes) return EMPTY_G_CARD_REGISTRY;
    const json = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return freezeRegistry(GCardRegistryV1Schema.parse(parseRegistryJson(json)));
  } catch {
    if (!signal?.aborted) logDiagnostic("G_CONFIG_INVALID", { operation: "loadGCardRegistry" });
    return EMPTY_G_CARD_REGISTRY;
  }
}
