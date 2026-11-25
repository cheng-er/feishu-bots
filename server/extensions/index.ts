import type { GCardDataEvent, GCardEventOutcome } from "../../shared/g-cards.ts";
import type { ErrorCode } from "../../shared/errors.ts";
import type { Binding } from "../../shared/state.ts";
import type { CardAction, CardActionResponse } from "../core/types.ts";
import type { F7SessionSnapshot } from "../f7/send.ts";
import {
  createGCardsController,
  type GCardCommandMatch,
  type GCardsStore,
  type GCardsTexts,
} from "./cards.ts";
import { EMPTY_G_CARD_REGISTRY, loadGCardRegistry, type GCardRegistrySnapshot } from "./registry.ts";
import { createGCardSender } from "./send.ts";

export type ExtensionsDeps = {
  root: string;
  store: () => GCardsStore;
  readSession: () => F7SessionSnapshot;
  texts: () => GCardsTexts;
  clock: { now(): string };
  nowMs(): number;
  random(): string;
  log: (code: ErrorCode, detail?: Record<string, string | number | boolean>) => void;
};

export interface Extensions {
  start(signal: AbortSignal): Promise<void>;
  registry(): GCardRegistrySnapshot;
  matchCommand(input: { text: string; appId: string; binding: Binding }): GCardCommandMatch | null;
  openCommand(match: GCardCommandMatch, signal: AbortSignal): Promise<void>;
  deliver(event: GCardDataEvent, signal: AbortSignal): Promise<GCardEventOutcome>;
  action(action: CardAction, appId: string | null): Promise<CardActionResponse | null>;
  stop(): Promise<void>;
}

/** Wires the G4 declaration, controller and F7-style send guards without importing any other G unit. */
export function createExtensions(deps: ExtensionsDeps): Extensions {
  let registry: GCardRegistrySnapshot = EMPTY_G_CARD_REGISTRY;
  const sender = createGCardSender({ nowMs: deps.nowMs, readSession: deps.readSession });
  const controller = createGCardsController({
    store: deps.store,
    registry: () => registry,
    sender,
    readSession: deps.readSession,
    texts: deps.texts,
    clock: deps.clock,
    nowMs: deps.nowMs,
    random: deps.random,
    log: deps.log,
  });
  return {
    async start(signal) {
      registry = await loadGCardRegistry(deps.root, signal);
    },
    registry: () => registry,
    matchCommand: input => controller.matchCommand(input),
    openCommand: (match, signal) => controller.openCommand(match, signal),
    deliver: (event, signal) => controller.deliver(event, signal),
    action: (action, appId) => controller.action(action, appId),
    async stop() {
      sender.stop();
      await controller.stop();
    },
  };
}
