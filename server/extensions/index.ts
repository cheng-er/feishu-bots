import {
  G_CARD_EVENT_TYPE,
  GCardEventPayloadSchema,
  type GCardDataEvent,
  type GCardEventOutcome,
} from "../../shared/g-cards.ts";
import type { ErrorCode } from "../../shared/errors.ts";
import type { GEventConsumer, GEventConsumption, GEventDelivery } from "../../shared/g-events.ts";
import type { Binding } from "../../shared/state.ts";
import type { CardAction, CardActionResponse } from "../core/types.ts";
import type { F7SessionSnapshot } from "../f7/send.ts";
import type { SharedCardBudget } from "./budget.ts";
import {
  createGCardsController,
  type GCardCommandMatch,
  type GCardsStore,
  type GCardsTexts,
} from "./cards.ts";
import { EMPTY_G_CARD_REGISTRY, loadGCardRegistry, type GCardRegistrySnapshot } from "./registry.ts";
import { createGCardSender } from "./send.ts";
import { PinConfigStore } from "../store/pin-config.ts";

export type ExtensionsDeps = {
  root: string;
  pinPermissionNotice?: boolean;
  store: () => GCardsStore;
  readSession: () => F7SessionSnapshot;
  texts: () => GCardsTexts;
  clock: { now(): string };
  nowMs(): number;
  random(): string;
  budget?: SharedCardBudget;
  log: (code: ErrorCode, detail?: Record<string, string | number | boolean>) => void;
};

export interface GCardG6Port {
  consume(delivery: GEventDelivery, signal: AbortSignal): Promise<GEventConsumption>;
}

export interface Extensions {
  start(signal: AbortSignal): Promise<void>;
  registry(): GCardRegistrySnapshot;
  matchCommand(input: { text: string; appId: string; binding: Binding }): GCardCommandMatch | null;
  openCommand(match: GCardCommandMatch, signal: AbortSignal): Promise<void>;
  deliver(event: GCardDataEvent, signal: AbortSignal): Promise<GCardEventOutcome>;
  consume(delivery: GEventDelivery, signal: AbortSignal): Promise<GEventConsumption>;
  action(action: CardAction, appId: string | null): Promise<CardActionResponse | null>;
  stop(): Promise<void>;
}

/** G6 registers this consumer; the manager enforces producer/destination/expiry and dedupe. */
export function createGCardsEventConsumer(get: () => GCardG6Port): GEventConsumer {
  const signal = new AbortController().signal;
  return {
    type: G_CARD_EVENT_TYPE,
    payload: GCardEventPayloadSchema,
    consume: delivery => get().consume(delivery, signal),
  };
}

/** Wires the G4 declaration, controller and F7-style send guards without importing any other G unit. */
export function createExtensions(deps: ExtensionsDeps): Extensions {
  let registry: GCardRegistrySnapshot = EMPTY_G_CARD_REGISTRY;
  const pinConfig = deps.pinPermissionNotice ? new PinConfigStore({ root: deps.root }) : undefined;
  const sender = createGCardSender({
    nowMs: deps.nowMs,
    readSession: deps.readSession,
    ...(deps.budget ? { budget: deps.budget } : {}),
  });
  const controller = createGCardsController({
    store: deps.store,
    pinPermissionNotice: deps.pinPermissionNotice,
    ...(pinConfig ? { onPinConfigState: (key, needed) => pinConfig.set(key, needed) } : {}),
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
      if (pinConfig) await pinConfig.load();
      registry = await loadGCardRegistry(deps.root, signal, { capabilities: true });
    },
    registry: () => registry,
    matchCommand: input => controller.matchCommand(input),
    openCommand: (match, signal) => controller.openCommand(match, signal),
    deliver: (event, signal) => controller.deliver(event, signal),
    consume: (delivery, signal) => controller.consume(delivery, signal),
    action: (action, appId) => controller.action(action, appId),
    async stop() {
      sender.stop();
      await controller.stop();
      if (pinConfig) { await pinConfig.drain(); await pinConfig.close(); }
    },
  };
}
