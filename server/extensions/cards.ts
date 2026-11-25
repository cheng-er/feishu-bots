import { createHash } from "node:crypto";
import {
  G_CARD_ACTION_LIMIT,
  G_CARD_ACTION_REPLAY_MS,
  G_CARD_ACTION_RETENTION_MS,
  G_CARD_DATA_LIMIT,
  G_CARD_INSTANCE_LIMIT,
  G_CARD_PIN_LIMIT,
  G_CARD_SEND_LIMIT,
  G_CARD_VERSION_LIMIT,
  G_CARD_VERSION_RETENTION_MS,
  GCardActionValueSchema,
  GCardDataEventSchema,
  findGCardView,
  validateViewData,
  type GCardDataEvent,
  type GCardEventOutcome,
  type GCardTemplateV1,
  type GCardViewData,
} from "../../shared/g-cards.ts";
import type {
  Binding, GCardActionRecord, GCardData, GCardInstance, GCardPin, GCardSend, GCardVersion, PluginState,
} from "../../shared/state.ts";
import type { ErrorCode } from "../../shared/errors.ts";
import type { GEventConsumption, GEventDelivery } from "../../shared/g-events.ts";
import type { CardAction, CardActionResponse, CardkitResult } from "../core/types.ts";
import { cardDeliveryId } from "../channel/feishu/card-action.ts";
import { renderGCard, type GCardRenderTarget, type RenderGCard } from "../core/extension-view.ts";
import type { F7SessionSnapshot } from "../f7/send.ts";
import { WriteChain } from "../store/chain.ts";
import type { GCardRegistrySnapshot } from "./registry.ts";
import type { GCardPinList, GCardPinItem } from "./port.ts";
import type { GCardSendOutcome, GCardSender, GCardSessionOps } from "./send.ts";

export type GCardsTexts = {
  cardOpening: string;
  cardOutdated: string;
  cardRateLimited: string;
  pinUncertain: string;
  approvalForbidden: string;
};

export type GCardsStore = {
  get(): PluginState;
  update(mutator: (draft: PluginState) => void): Promise<PluginState>;
};

export interface GCardsDeps {
  store: () => GCardsStore;
  registry: () => GCardRegistrySnapshot;
  sender: GCardSender;
  readSession: () => F7SessionSnapshot;
  texts: () => GCardsTexts;
  clock: { now(): string };
  nowMs(): number;
  random(): string;
  render?: RenderGCard;
  log: (code: ErrorCode, detail?: Record<string, string | number | boolean>) => void;
}

export type GCardCommandMatch = {
  template: GCardTemplateV1;
  view: string;
  instanceKey: string;
  binding: Binding;
  appId: string;
};

export interface GCardsController {
  matchCommand(input: { text: string; appId: string; binding: Binding }): GCardCommandMatch | null;
  openCommand(match: GCardCommandMatch, signal: AbortSignal): Promise<void>;
  deliver(event: GCardDataEvent, signal: AbortSignal): Promise<GCardEventOutcome>;
  consume(delivery: GEventDelivery, signal: AbortSignal): Promise<GEventConsumption>;
  action(action: CardAction, appId: string | null): Promise<CardActionResponse | null>;
  stop(): Promise<void>;
  counts(): { instances: number; data: number; pins: number; sends: number };
}

type Effect = "settled" | "retry" | "uncertain";
type SendOutcome = "sent" | "rejected" | "rate_limited" | "unknown" | "blocked";
type EventResult = { outcome: GCardEventOutcome; effect: Effect };
type Guard = () => ErrorCode | null;

function sameBinding(a: Binding, b: Binding): boolean {
  return a.agentId === b.agentId && a.chatId === b.chatId && a.boundAt === b.boundAt && a.ownerOpenId === b.ownerOpenId;
}

function sameTriple(a: Pick<Binding, "agentId" | "chatId" | "boundAt">,
  b: Pick<Binding, "agentId" | "chatId" | "boundAt">): boolean {
  return a.agentId === b.agentId && a.chatId === b.chatId && a.boundAt === b.boundAt;
}

function findBinding(bindings: readonly Binding[], expected: Binding): Binding | undefined {
  return bindings.find(binding => sameBinding(binding, expected));
}

function bindingOf(row: Pick<GCardInstance, "agentId" | "chatId" | "boundAt" | "ownerOpenId">): Binding {
  return { agentId: row.agentId, chatId: row.chatId, boundAt: row.boundAt, ownerOpenId: row.ownerOpenId };
}

function tripleOf(row: Pick<Binding, "agentId" | "chatId" | "boundAt">): Pick<Binding, "agentId" | "chatId" | "boundAt"> {
  return { agentId: row.agentId, chatId: row.chatId, boundAt: row.boundAt };
}

function identityKey(
  appId: string,
  binding: Pick<Binding, "agentId" | "chatId" | "boundAt">,
  templateId: string,
  instanceKey: string,
): string {
  return JSON.stringify([appId, binding.agentId, binding.chatId, binding.boundAt, templateId, instanceKey]);
}

function hashJson(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

// Callback versions and tokens are deliberately excluded; declaration labels and data decide content.
function hashViews(template: GCardTemplateV1, viewKey: string, views: readonly GCardViewData[]): string {
  return hashJson([
    template.id,
    template.title,
    template.views,
    template.actions,
    viewKey,
    views.find(view => view.key === viewKey)?.sections ?? [],
  ]);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cloneViews(views: readonly GCardViewData[]): GCardViewData[] {
  return views.map(view => ({
    key: view.key,
    sections: view.sections.map(section => ({ key: section.key, items: [...section.items] })),
  }));
}

function findViewData(views: readonly GCardViewData[], key: string): GCardViewData | undefined {
  return views.find(view => view.key === key);
}

function deliveryIdOf(action: CardAction): string | null {
  // Production supplies the WeakMap value from the wire header; unit callers may set it directly.
  const value = cardDeliveryId(action) ?? (action as CardAction & { deliveryId?: unknown }).deliveryId;
  return typeof value === "string" && value.length > 0 && value.length <= 128 ? value : null;
}

function actionFingerprint(templateId: string, instanceKey: string, view: string, version: number,
  actionId: string, messageId: string): string {
  return hashJson(["action", templateId, instanceKey, view, version, actionId, messageId]);
}

export function createGCardsController(deps: GCardsDeps): GCardsController {
  const chain = new WriteChain();
  const recentActions = new Map<string, number>();
  const pendingDeliveries = new Set<string>();
  let stopped = false;

  function render(): RenderGCard {
    return deps.render ?? renderGCard;
  }

  function nowIso(): string {
    return deps.clock.now();
  }

  function newToken(): string {
    const raw = deps.random();
    return /^[0-9a-f]{32}/.test(raw)
      ? raw.slice(0, 32)
      : createHash("sha256").update(raw, "utf8").digest("hex").slice(0, 32);
  }

  function newUuid(parts: readonly unknown[]): string {
    return "g4:" + createHash("sha256")
      .update(JSON.stringify([...parts, deps.random()]), "utf8")
      .digest("hex").slice(0, 40);
  }

  function stableUuid(parts: readonly unknown[]): string {
    return "g4:" + createHash("sha256").update(JSON.stringify(parts), "utf8").digest("hex").slice(0, 40);
  }

  function log(code: ErrorCode, detail?: Record<string, string | number | boolean>) {
    try {
      deps.log(code, detail);
    } catch {
      // Diagnostics never change card behavior.
    }
  }

  // A misbehaving port (including a non-Error throw) must never escape the controller.
  async function callSend(input: Parameters<GCardSender["send"]>[0]): Promise<GCardSendOutcome> {
    try {
      return await deps.sender.send(input);
    } catch {
      return { kind: "unknown" };
    }
  }

  async function callListPins(chatId: string): Promise<GCardPinList> {
    try {
      return await deps.sender.listPins(chatId);
    } catch {
      return { kind: "unknown" };
    }
  }

  async function callPin(messageId: string): Promise<CardkitResult> {
    try {
      return await deps.sender.pin(messageId);
    } catch {
      return { kind: "unknown" };
    }
  }

  async function callUnpin(messageId: string): Promise<CardkitResult> {
    try {
      return await deps.sender.unpin(messageId);
    } catch {
      return { kind: "unknown" };
    }
  }

  function state(): PluginState | null {
    try {
      return deps.store().get();
    } catch {
      return null;
    }
  }

  function findInstance(current: PluginState, appId: string, binding: Binding, templateId: string,
    instanceKey: string): GCardInstance | undefined {
    const key = identityKey(appId, binding, templateId, instanceKey);
    return (current.gCardInstances ?? []).find(row =>
      identityKey(row.appId, tripleOf(row), row.templateId, row.instanceKey) === key);
  }

  function findData(current: PluginState, appId: string, binding: Binding, templateId: string,
    instanceKey: string): GCardData | undefined {
    const key = identityKey(appId, binding, templateId, instanceKey);
    return (current.gCardData ?? []).find(row =>
      identityKey(row.appId, tripleOf(row), row.templateId, row.instanceKey) === key);
  }

  function findSend(current: PluginState, appId: string, binding: Binding, templateId: string,
    instanceKey: string): GCardSend | undefined {
    const key = identityKey(appId, binding, templateId, instanceKey);
    return (current.gCardSends ?? []).find(row =>
      identityKey(row.appId, tripleOf(row), row.templateId, row.instanceKey) === key);
  }

  function findVersion(current: PluginState, appId: string, binding: Binding, templateId: string,
    instanceKey: string): GCardVersion | undefined {
    const key = identityKey(appId, binding, templateId, instanceKey);
    return (current.gCardVersions ?? []).find(row =>
      identityKey(row.appId, tripleOf(row), row.templateId, row.instanceKey) === key);
  }

  function findAction(current: PluginState, appId: string, deliveryId: string): GCardActionRecord | undefined {
    return (current.gCardActions ?? []).find(row => row.appId === appId && row.deliveryId === deliveryId);
  }

  function ownPins(current: PluginState, template: GCardTemplateV1, binding: Binding): GCardPin[] {
    return (current.gCardPins ?? []).filter(pin =>
      pin.appId === template.appId && pin.templateId === template.id &&
      pin.agentId === binding.agentId && pin.chatId === binding.chatId && pin.boundAt === binding.boundAt);
  }

  function templateFor(template: GCardTemplateV1): GCardTemplateV1 | undefined {
    return deps.registry().cards.find(card => card.id === template.id);
  }

  function currentBinding(template: GCardTemplateV1, ownerOpenId: string): Binding | undefined {
    const current = state();
    if (!current) return undefined;
    return findBinding(current.bindings, { ...template.binding, ownerOpenId });
  }

  function versionFloor(current: PluginState, template: GCardTemplateV1, binding: Binding, key: string): number {
    const data = findData(current, template.appId, binding, template.id, key);
    const instance = findInstance(current, template.appId, binding, template.id, key);
    const version = findVersion(current, template.appId, binding, template.id, key);
    return Math.max(data?.revision ?? 0, instance?.revision ?? 0, version?.revision ?? 0);
  }

  function operationGuard(signal: AbortSignal, template: GCardTemplateV1, binding: Binding,
    expiresAt?: string, external?: Guard): ErrorCode | null {
    if (stopped) return "STOPPED";
    if (signal.aborted) return "STOPPED";
    if (external) {
      const failure = external();
      if (failure) return failure;
    }
    const current = state();
    if (!current) return "INTERNAL";
    if (!findBinding(current.bindings, binding)) return "F7_CARD_UNAVAILABLE";
    const latest = templateFor(template);
    if (!latest || latest.appId !== template.appId || !sameTriple(latest.binding, template.binding)) {
      return "F7_CARD_UNAVAILABLE";
    }
    if (expiresAt !== undefined && Date.parse(expiresAt) <= Date.parse(nowIso())) return "G_INVALID_DATA";
    return null;
  }

  async function updateVersion(template: GCardTemplateV1, binding: Binding, key: string, revision: number,
    sentRevision?: number): Promise<boolean> {
    let stored = false;
    await deps.store().update(draft => {
      if (!draft.gCardVersions) draft.gCardVersions = [];
      const now = Date.parse(nowIso());
      draft.gCardVersions = draft.gCardVersions.filter(entry => {
        const at = Date.parse(entry.updatedAt);
        return !Number.isFinite(at) || now - at < G_CARD_VERSION_RETENTION_MS;
      });
      const id = identityKey(template.appId, binding, template.id, key);
      const row = draft.gCardVersions.find(entry =>
        identityKey(entry.appId, tripleOf(entry), entry.templateId, entry.instanceKey) === id);
      if (row) {
        row.revision = Math.max(row.revision, revision);
        if (sentRevision !== undefined) row.sentRevision = Math.max(row.sentRevision, sentRevision);
        row.updatedAt = nowIso();
        stored = true;
        return;
      }
      // A full table must refuse new identities rather than dropping protected floors.
      if (draft.gCardVersions.length >= G_CARD_VERSION_LIMIT) return;
      draft.gCardVersions.push({
        appId: template.appId, templateId: template.id, instanceKey: key,
        agentId: binding.agentId, chatId: binding.chatId, boundAt: binding.boundAt,
        revision, sentRevision: sentRevision ?? 0, updatedAt: nowIso(),
      });
      stored = true;
    });
    return stored;
  }

  function hasVersionSlot(template: GCardTemplateV1, binding: Binding, key: string): boolean {
    const current = state();
    if (!current) return false;
    if (findVersion(current, template.appId, binding, template.id, key)) return true;
    const now = Date.parse(nowIso());
    const live = (current.gCardVersions ?? []).filter(entry => {
      const at = Date.parse(entry.updatedAt);
      return !Number.isFinite(at) || now - at < G_CARD_VERSION_RETENTION_MS;
    });
    return live.length < G_CARD_VERSION_LIMIT;
  }

  async function upsertData(
    template: GCardTemplateV1,
    binding: Binding,
    key: string,
    event: { revision: number; terminal: boolean; views: GCardViewData[]; expiresAt: string },
  ): Promise<"accepted" | "ignored" | "invalid" | "busy"> {
    const current = state();
    if (!current) return "invalid";
    const existing = findData(current, template.appId, binding, template.id, key);
    const instance = findInstance(current, template.appId, binding, template.id, key);
    const version = findVersion(current, template.appId, binding, template.id, key);
    const floor = Math.max(existing?.revision ?? 0, instance?.revision ?? 0, version?.revision ?? 0);
    if (event.revision < floor) {
      // Stale data may not lower the retained high-water mark.
      await updateVersion(template, binding, key, floor);
      return "ignored";
    }
    if (!hasVersionSlot(template, binding, key)) return "busy";
    if (existing && event.revision === existing.revision) {
      const same = existing.terminal === event.terminal &&
        JSON.stringify(existing.views) === JSON.stringify(event.views);
      if (!same) return "invalid";
      // Identical replay: allow a known-unsent effect to retry.
      return "accepted";
    }
    let accepted = false;
    await deps.store().update(draft => {
      if (!draft.gCardData) draft.gCardData = [];
      const id = identityKey(template.appId, binding, template.id, key);
      const index = draft.gCardData.findIndex(entry =>
        identityKey(entry.appId, tripleOf(entry), entry.templateId, entry.instanceKey) === id);
      const row: GCardData = {
        appId: template.appId, templateId: template.id, instanceKey: key,
        agentId: binding.agentId, chatId: binding.chatId, boundAt: binding.boundAt,
        revision: event.revision, terminal: event.terminal, views: cloneViews(event.views),
        expiresAt: event.expiresAt, updatedAt: nowIso(),
      };
      if (index >= 0) draft.gCardData[index] = row;
      else {
        if (draft.gCardData.length >= G_CARD_DATA_LIMIT) {
          let oldest = 0;
          for (let i = 1; i < draft.gCardData.length; i++) {
            if (draft.gCardData[i].updatedAt < draft.gCardData[oldest].updatedAt) oldest = i;
          }
          draft.gCardData.splice(oldest, 1);
        }
        draft.gCardData.push(row);
      }
      accepted = true;
    });
    if (accepted) {
      const stored = await updateVersion(template, binding, key, event.revision);
      if (!stored) return "busy";
    }
    return accepted ? "accepted" : "invalid";
  }

  async function recordSendIntent(
    template: GCardTemplateV1, binding: Binding, key: string, revision: number, uuid: string, token: string,
    fingerprint: string, card: object, views: readonly GCardViewData[], terminal: boolean,
  ): Promise<void> {
    await deps.store().update(draft => {
      if (!draft.gCardSends) draft.gCardSends = [];
      const id = identityKey(template.appId, binding, template.id, key);
      draft.gCardSends = draft.gCardSends.filter(entry =>
        identityKey(entry.appId, tripleOf(entry), entry.templateId, entry.instanceKey) !== id);
      if (draft.gCardSends.length >= G_CARD_SEND_LIMIT) {
        let oldest = 0;
        for (let i = 1; i < draft.gCardSends.length; i++) {
          if (draft.gCardSends[i].at < draft.gCardSends[oldest].at) oldest = i;
        }
        draft.gCardSends.splice(oldest, 1);
      }
      draft.gCardSends.push({
        appId: template.appId, templateId: template.id, instanceKey: key,
        agentId: binding.agentId, chatId: binding.chatId, boundAt: binding.boundAt,
        ownerOpenId: binding.ownerOpenId, revision, uuid, token, fingerprint,
        card: JSON.stringify(card), views: cloneViews(views), terminal, at: nowIso(),
      });
    });
  }

  async function clearSendIntent(template: GCardTemplateV1, binding: Binding, key: string): Promise<void> {
    await deps.store().update(draft => {
      const id = identityKey(template.appId, binding, template.id, key);
      draft.gCardSends = (draft.gCardSends ?? []).filter(entry =>
        identityKey(entry.appId, tripleOf(entry), entry.templateId, entry.instanceKey) !== id);
    });
  }

  function renderView(template: GCardTemplateV1, viewKey: string, views: readonly GCardViewData[],
    target: GCardRenderTarget | null): { ok: true; card: object } | { ok: false; code: "G_INVALID_DATA" } {
    const view = findGCardView(template, viewKey);
    const data = findViewData(views, viewKey);
    if (!view || !data) return { ok: false, code: "G_INVALID_DATA" };
    return render()(template, view, data.sections, target);
  }

  async function notice(template: GCardTemplateV1, binding: Binding,
    reason: "cardOutdated" | "pinUncertain", guard?: Guard): Promise<void> {
    const card = {
      schema: "2.0",
      config: { update_multi: true },
      body: { elements: [{ tag: "div", text: { tag: "plain_text", content: deps.texts()[reason] } }] },
    };
    const outcome = await callSend({
      appId: template.appId, binding, card, uuid: newUuid(["notice", template.id, deps.random()]),
      ...(guard ? { requestGuard: guard } : {}),
    });
    if (outcome.kind !== "sent") log("FEISHU_REJECTED", { operation: "g4.notice" });
  }

  function buildInstance(
    template: GCardTemplateV1, binding: Binding, key: string,
    input: { messageId: string; revision: number; terminal: boolean; views: GCardViewData[]; hash: string; token: string },
  ): GCardInstance {
    return {
      appId: template.appId, templateId: template.id, instanceKey: key,
      agentId: binding.agentId, chatId: binding.chatId, boundAt: binding.boundAt, ownerOpenId: binding.ownerOpenId,
      messageId: input.messageId, revision: input.revision, contentVersion: input.revision,
      view: template.instance.view, views: cloneViews(input.views), hash: input.hash,
      terminal: input.terminal, token: input.token, lastAction: null, pin: "none",
      manualUnpinVersion: null, patch: "ok", notice: null, pending: null, updatedAt: nowIso(),
    };
  }

  // One atomic write: remove the intent and materialise/update the instance.
  async function settleSendSuccess(
    template: GCardTemplateV1, binding: Binding, key: string,
    input: { messageId: string; revision: number; terminal: boolean; views: GCardViewData[]; hash: string; token: string },
  ): Promise<boolean> {
    let settled = false;
    try {
      await deps.store().update(draft => {
        if (!draft.gCardInstances) draft.gCardInstances = [];
        const id = identityKey(template.appId, binding, template.id, key);
        draft.gCardSends = (draft.gCardSends ?? []).filter(entry =>
          identityKey(entry.appId, tripleOf(entry), entry.templateId, entry.instanceKey) !== id);
        const index = draft.gCardInstances.findIndex(entry =>
          identityKey(entry.appId, tripleOf(entry), entry.templateId, entry.instanceKey) === id);
        if (index >= 0) {
          const row = draft.gCardInstances[index];
          row.messageId = input.messageId;
          row.revision = Math.max(row.revision, input.revision);
          row.contentVersion = input.revision;
          row.views = cloneViews(input.views);
          row.hash = input.hash;
          row.terminal = input.terminal;
          row.token = input.token;
          row.patch = "ok";
          row.pending = null;
          row.pin = "none";
          row.updatedAt = nowIso();
        } else {
          if (draft.gCardInstances.length >= G_CARD_INSTANCE_LIMIT) {
            let oldest = draft.gCardInstances.findIndex(entry => entry.terminal);
            if (oldest < 0) oldest = 0;
            for (let i = 1; i < draft.gCardInstances.length; i++) {
              if (draft.gCardInstances[i].updatedAt < draft.gCardInstances[oldest].updatedAt) oldest = i;
            }
            draft.gCardInstances.splice(oldest, 1);
          }
          draft.gCardInstances.push(buildInstance(template, binding, key, input));
        }
        settled = true;
      });
    } catch {
      log("INTERNAL", { operation: "g4.settle" });
      settled = false;
    }
    if (settled) await updateVersion(template, binding, key, input.revision, input.revision);
    return settled;
  }

  async function wireSend(
    template: GCardTemplateV1, binding: Binding, key: string, revision: number, terminal: boolean,
    views: readonly GCardViewData[], card: object, token: string, guard: Guard, reserved = false,
    allowRetry = false,
  ): Promise<{ outcome: SendOutcome; messageId: string | null; revision: number; terminal: boolean;
    views: GCardViewData[]; card: object; token: string }> {
    const current = state();
    const fallback = { outcome: "blocked" as SendOutcome, messageId: null, revision, terminal,
      views: cloneViews(views), card, token };
    if (!current) return fallback;
    const fingerprint = hashJson([revision, card]);
    let pending = findSend(current, template.appId, binding, template.id, key);

    if (pending) {
      // Automatic events only reconcile; an explicit command may replay the same frozen request.
      if (!allowRetry) return { ...fallback, outcome: "unknown" };
      if (pending.fingerprint === undefined) return { ...fallback, outcome: "unknown" };
      // Only the frozen request may be retried. A changed body must wait for reconciliation.
      if (pending.fingerprint !== fingerprint) {
        if (typeof pending.card !== "string" || !pending.views || pending.terminal === undefined) {
          log("G_REQUEST_CONFLICT", { operation: "g4.send" });
          return { ...fallback, outcome: "unknown" };
        }
        let frozen: unknown;
        try {
          frozen = JSON.parse(pending.card);
        } catch {
          return { ...fallback, outcome: "unknown" };
        }
        // Send the frozen request instead of the new one.
        return wireSendFrozen(template, binding, key, pending, frozen as object, guard, reserved,
          views, terminal);
      }
    } else {
      await recordSendIntent(template, binding, key, revision, newUuid(["send", template.id, key, revision]),
        token, fingerprint, card, views, terminal);
      const latest = state();
      pending = latest ? findSend(latest, template.appId, binding, template.id, key) : undefined;
    }
    if (!pending) return { ...fallback, outcome: "unknown" };
    return wireSendFrozen(template, binding, key, pending, card, guard, reserved, views, terminal);
  }

  async function wireSendFrozen(
    template: GCardTemplateV1, binding: Binding, key: string, pending: GCardSend, card: object,
    guard: Guard, reserved: boolean, fallbackViews: readonly GCardViewData[], fallbackTerminal: boolean,
  ): Promise<{ outcome: SendOutcome; messageId: string | null; revision: number; terminal: boolean;
    views: GCardViewData[]; card: object; token: string }> {
    const frozenRevision = pending.revision;
    const frozenViews = (pending.views ?? []).length > 0 ? cloneViews(pending.views!) : cloneViews(fallbackViews);
    const frozenTerminal = pending.terminal ?? fallbackTerminal;
    const failure = guard();
    if (failure) return { outcome: "blocked", messageId: null, revision: frozenRevision,
      terminal: frozenTerminal, views: frozenViews, card, token: pending.token };
    const result = await callSend({
      appId: template.appId, binding, card, uuid: pending.uuid,
      ...(reserved ? { reserved: true } : {}), requestGuard: guard,
    });
    if (result.kind === "sent") {
      const settled = await settleSendSuccess(template, binding, key, {
        messageId: result.messageId, revision: frozenRevision, terminal: frozenTerminal,
        views: frozenViews, hash: hashViews(template, template.instance.view, frozenViews), token: pending.token,
      });
      if (!settled) return { outcome: "unknown", messageId: null, revision: frozenRevision,
        terminal: frozenTerminal, views: frozenViews, card, token: pending.token };
      return { outcome: "sent", messageId: result.messageId, revision: frozenRevision,
        terminal: frozenTerminal, views: frozenViews, card, token: pending.token };
    }
    if (result.kind === "rejected") {
      try {
        await clearSendIntent(template, binding, key);
      } catch {
        log("INTERNAL", { operation: "g4.intent" });
      }
      log("FEISHU_REJECTED", { operation: "g4.send" });
      return { outcome: "rejected", messageId: null, revision: frozenRevision,
        terminal: frozenTerminal, views: frozenViews, card, token: pending.token };
    }
    if (result.kind === "rate_limited") {
      try {
        await clearSendIntent(template, binding, key);
      } catch {
        log("INTERNAL", { operation: "g4.intent" });
      }
      log("FEISHU_RATE_LIMIT", { operation: "g4.send" });
      return { outcome: "rate_limited", messageId: null, revision: frozenRevision,
        terminal: frozenTerminal, views: frozenViews, card, token: pending.token };
    }
    if (result.kind === "blocked") {
      log(result.code, { operation: "g4.send" });
      return { outcome: "blocked", messageId: null, revision: frozenRevision,
        terminal: frozenTerminal, views: frozenViews, card, token: pending.token };
    }
    // Unknown: keep the frozen intent for an explicit retry.
    return { outcome: "unknown", messageId: null, revision: frozenRevision,
      terminal: frozenTerminal, views: frozenViews, card, token: pending.token };
  }

  function effectOf(outcome: SendOutcome): Effect {
    if (outcome === "sent" || outcome === "rejected") return "settled";
    if (outcome === "unknown") return "uncertain";
    return "retry";
  }

  async function patchInstance(
    template: GCardTemplateV1, binding: Binding, instance: GCardInstance, revision: number,
    terminal: boolean, views: GCardViewData[], card: object, guard: Guard,
  ): Promise<Effect> {
    if (instance.messageId === null) return "retry";
    if (revision < instance.contentVersion) return "settled";
    const failure = guard();
    if (failure) return "retry";
    let outcome: Awaited<ReturnType<GCardSender["patch"]>>;
    try {
      outcome = await deps.sender.patch({
        appId: template.appId, binding, messageId: instance.messageId, card, requestGuard: guard,
      });
    } catch {
      outcome = { kind: "unknown" };
    }
    if (outcome.kind === "sent") {
      await deps.store().update(draft => {
        const id = identityKey(template.appId, binding, template.id, instance.instanceKey);
        const row = (draft.gCardInstances ?? []).find(entry =>
          identityKey(entry.appId, tripleOf(entry), entry.templateId, entry.instanceKey) === id);
        if (!row) return;
        row.revision = Math.max(row.revision, revision);
        row.contentVersion = revision;
        row.views = cloneViews(views);
        row.hash = hashViews(template, template.instance.view, views);
        row.terminal = terminal;
        row.patch = "ok";
        row.pending = null;
        row.updatedAt = nowIso();
      });
      await updateVersion(template, binding, instance.instanceKey, revision, revision);
      if (instance.instanceKey === template.instance.key) await ensurePinned(template, binding, guard);
      return "settled";
    }
    if (outcome.kind === "rejected") {
      let notify = false;
      await deps.store().update(draft => {
        const id = identityKey(template.appId, binding, template.id, instance.instanceKey);
        const row = (draft.gCardInstances ?? []).find(entry =>
          identityKey(entry.appId, tripleOf(entry), entry.templateId, entry.instanceKey) === id);
        if (!row) return;
        row.revision = Math.max(row.revision, revision);
        row.terminal = terminal;
        row.patch = "rejected";
        row.pending = { revision, terminal, views: cloneViews(views) };
        row.updatedAt = nowIso();
        if (row.notice?.reason !== "cardOutdated" || row.notice.version !== revision) {
          row.notice = { reason: "cardOutdated", version: revision };
          notify = true;
        }
      });
      log("FEISHU_REJECTED", { operation: "g4.patch" });
      if (notify) await notice(template, binding, "cardOutdated", guard);
      return "settled";
    }
    if (outcome.kind === "unknown") {
      await deps.store().update(draft => {
        const id = identityKey(template.appId, binding, template.id, instance.instanceKey);
        const row = (draft.gCardInstances ?? []).find(entry =>
          identityKey(entry.appId, tripleOf(entry), entry.templateId, entry.instanceKey) === id);
        if (!row) return;
        row.revision = Math.max(row.revision, revision);
        row.terminal = terminal;
        row.patch = "unconfirmed";
        row.pending = { revision, terminal, views: cloneViews(views) };
        row.updatedAt = nowIso();
      });
      return "uncertain";
    }
    log("FEISHU_RATE_LIMIT", { operation: "g4.patch" });
    return "retry";
  }

  function itemFor(list: GCardPinList, messageId: string): GCardPinItem | undefined {
    return list.kind === "ok" ? (list.items ?? []).find(item => item.messageId === messageId) : undefined;
  }

  function sameEvidence(record: GCardPin, item: GCardPinItem): boolean {
    if (!item.own) return false;
    // Legacy records written before provenance existed can only rely on the bot's own marker.
    if (record.operatorId === undefined || record.operatorId === null) return true;
    return record.operatorId === item.operatorId &&
      record.operatorIdType === item.operatorIdType &&
      record.createTime === item.createTime;
  }

  async function confirmPinRecord(template: GCardTemplateV1, binding: Binding, messageId: string,
    item: GCardPinItem): Promise<boolean> {
    let stored = false;
    await deps.store().update(draft => {
      if (!draft.gCardPins) draft.gCardPins = [];
      const index = draft.gCardPins.findIndex(pin => pin.messageId === messageId);
      const row = {
        appId: template.appId, templateId: template.id, agentId: binding.agentId, chatId: binding.chatId,
        boundAt: binding.boundAt, messageId, at: nowIso(),
        operatorId: item.operatorId, operatorIdType: item.operatorIdType, createTime: item.createTime,
        state: "confirmed" as const,
      };
      if (index >= 0) {
        draft.gCardPins[index] = row;
        stored = true;
      } else if (draft.gCardPins.length < G_CARD_PIN_LIMIT) {
        draft.gCardPins.push(row);
        stored = true;
      }
    });
    return stored;
  }

  async function cleanOwnPins(
    template: GCardTemplateV1, binding: Binding, currentMessageId: string,
    records: readonly GCardPin[], pinned: readonly GCardPinItem[], ops: GCardSessionOps, guard: Guard,
  ): Promise<void> {
    for (const record of records) {
      if (record.messageId === currentMessageId) continue;
      const item = pinned.find(entry => entry.messageId === record.messageId);
      // Delete only with unchanged, provable ownership created by this bot.
      if (!item || !sameEvidence(record, item)) continue;
      // The final synchronous guard runs inside the captured session port immediately before DELETE.
      const result = await ops.unpin(record.messageId, guard);
      if (result.kind === "ok") {
        await deps.store().update(draft => {
          draft.gCardPins = (draft.gCardPins ?? []).filter(pin => pin.messageId !== record.messageId);
        });
      } else {
        log("FEISHU_REJECTED", { operation: "g4.unpin" });
        if (guard()) return;
      }
    }
  }

  async function ensurePinned(template: GCardTemplateV1, binding: Binding, guard: Guard): Promise<void> {
    if (!template.pin) return;
    const current = state();
    if (!current) return;
    const instance = findInstance(current, template.appId, binding, template.id, template.instance.key);
    if (!instance || instance.messageId === null || instance.view !== template.instance.view) return;
    if (instance.manualUnpinVersion === instance.contentVersion) return;
    if (guard()) return;

    const handle = deps.sender.session({ appId: template.appId, binding });
    if (handle.kind !== "ok") {
      await markPinUncertain(template, binding, instance, guard);
      return;
    }
    const list = await handle.ops.listPins(binding.chatId, guard);
    if (guard()) return;
    if (list.kind !== "ok") {
      await markPinUncertain(template, binding, instance, guard);
      return;
    }
    const records = ownPins(current, template, binding);
    const currentItem = itemFor(list, instance.messageId);
    const record = records.find(pin => pin.messageId === instance.messageId);

    if (currentItem) {
      if (!currentItem.own) {
        if (record) {
          await deps.store().update(draft => {
            const row = (draft.gCardPins ?? []).find(pin => pin.messageId === record.messageId);
            if (row) row.state = "unknown";
          });
        }
        await updateInstance(template.appId, binding, template.id, instance.instanceKey, row => { row.pin = "unconfirmed"; });
        return;
      }
      const confirmedRecord = await confirmPinRecord(template, binding, instance.messageId, currentItem);
      if (!confirmedRecord || guard()) return;
      await updateInstance(template.appId, binding, template.id, instance.instanceKey, row => { row.pin = "pinned"; row.notice = null; });
      await cleanOwnPins(template, binding, instance.messageId, records, list.items, handle.ops, guard);
      return;
    }
    if (instance.pin === "pinned" || record?.state === "confirmed") {
      // The user removed our confirmed pin manually. Do not re-pin the same content version.
      await updateInstance(template.appId, binding, template.id, instance.instanceKey, row => {
        row.pin = "none";
        row.manualUnpinVersion = row.contentVersion;
      });
      return;
    }
    if (record?.state === "pending" || record?.state === "unknown") {
      await deps.store().update(draft => {
        const row = (draft.gCardPins ?? []).find(pin => pin.messageId === record.messageId);
        if (row) row.state = "unknown";
      });
    }

    // Persist the pin intent before creating it so a later list can recover ownership.
    await deps.store().update(draft => {
      if (!draft.gCardPins) draft.gCardPins = [];
      const index = draft.gCardPins.findIndex(pin => pin.messageId === instance.messageId);
      const row = {
        appId: template.appId, templateId: template.id, agentId: binding.agentId, chatId: binding.chatId,
        boundAt: binding.boundAt, messageId: instance.messageId!, at: nowIso(),
        operatorId: null, operatorIdType: null, createTime: null, state: "pending" as const,
      };
      if (index >= 0) draft.gCardPins[index] = row;
      else {
        if (draft.gCardPins.length >= G_CARD_PIN_LIMIT) draft.gCardPins.shift();
        draft.gCardPins.push(row);
      }
    });
    if (guard()) return;
    const created = await handle.ops.pin(instance.messageId, guard);
    if (created.kind === "unknown") {
      // The platform may have created it; keep the intent for a later list to reconcile.
      await deps.store().update(draft => {
        const row = (draft.gCardPins ?? []).find(pin => pin.messageId === instance.messageId);
        if (row) row.state = "unknown";
      });
      await markPinUncertain(template, binding, instance, guard);
      return;
    }
    if (created.kind !== "ok") {
      await deps.store().update(draft => {
        draft.gCardPins = (draft.gCardPins ?? []).filter(pin => pin.messageId !== instance.messageId);
      });
      await markPinUncertain(template, binding, instance, guard);
      return;
    }
    if (guard()) return;
    const confirmed = await handle.ops.listPins(binding.chatId, guard);
    if (guard()) return;
    const item = confirmed.kind === "ok" ? itemFor(confirmed, instance.messageId) : undefined;
    if (!confirmed || confirmed.kind !== "ok" || !item || !item.own) {
      await deps.store().update(draft => {
        const row = (draft.gCardPins ?? []).find(pin => pin.messageId === instance.messageId);
        if (row) row.state = "unknown";
      });
      await markPinUncertain(template, binding, instance, guard);
      return;
    }
    const confirmedRecord = await confirmPinRecord(template, binding, instance.messageId, item);
    if (!confirmedRecord || guard()) return;
    await updateInstance(template.appId, binding, template.id, instance.instanceKey, row => { row.pin = "pinned"; row.notice = null; });
    await cleanOwnPins(template, binding, instance.messageId, records, confirmed.items, handle.ops, guard);
  }

  async function markPinUncertain(template: GCardTemplateV1, binding: Binding, instance: GCardInstance,
    guard: Guard): Promise<void> {
    if (guard()) return;
    let notify = false;
    await updateInstance(template.appId, binding, template.id, instance.instanceKey, row => {
      row.pin = "unconfirmed";
      if (row.notice?.reason !== "pinUncertain" || row.notice.version !== row.contentVersion) {
        row.notice = { reason: "pinUncertain", version: row.contentVersion };
        notify = true;
      }
    });
    if (notify) await notice(template, binding, "pinUncertain", guard);
  }

  async function updateInstance(appId: string, binding: Binding, templateId: string, key: string,
    mutate: (row: GCardInstance) => void): Promise<void> {
    const id = identityKey(appId, binding, templateId, key);
    await deps.store().update(draft => {
      const row = (draft.gCardInstances ?? []).find(entry =>
        identityKey(entry.appId, tripleOf(entry), entry.templateId, entry.instanceKey) === id);
      if (row) mutate(row);
    });
  }

  function latestData(template: GCardTemplateV1, binding: Binding, key: string,
    instance?: GCardInstance): { revision: number; terminal: boolean; views: GCardViewData[]; expiresAt: string } | null {
    const current = state();
    if (!current) return null;
    const data = findData(current, template.appId, binding, template.id, key);
    if (data && (!instance || data.revision >= instance.revision)) return data;
    if (instance) {
      return {
        revision: instance.revision, terminal: instance.terminal, views: cloneViews(instance.views),
        expiresAt: "9999-12-31T23:59:59.999Z",
      };
    }
    return data ?? null;
  }

  async function openInstance(template: GCardTemplateV1, binding: Binding, key: string,
    signal: AbortSignal, external?: Guard): Promise<void> {
    const current = state();
    if (!current) return;
    let instance = findInstance(current, template.appId, binding, template.id, key);
    const data = findData(current, template.appId, binding, template.id, key);
    if (!data || Date.parse(data.expiresAt) <= Date.parse(nowIso())) {
      if (!instance) {
        await notice(template, binding, "cardOutdated");
        return;
      }
    }
    const effective = latestData(template, binding, key, instance);
    if (!effective) return;
    const guard = (): ErrorCode | null => {
      const failure = operationGuard(signal, template, binding, effective.expiresAt, external);
      return failure;
    };
    const version = Math.max(effective.revision, instance?.revision ?? 0, instance?.contentVersion ?? 0);
    const token = instance?.token ?? newToken();
    const target: GCardRenderTarget = {
      templateId: template.id, instanceKey: key, viewKey: template.instance.view, version, token,
    };
    const rendered = renderView(template, template.instance.view, effective.views, target);
    if (!rendered.ok) {
      log("G_INVALID_DATA", { operation: "g4.render" });
      return;
    }

    if (!instance || instance.messageId === null) {
      const result = await wireSend(template, binding, key, version, effective.terminal, effective.views,
        rendered.card, token, guard, false, true);
      if (result.outcome === "sent") {
        await maybePinAfterCreate(template, binding, guard);
        await catchUp(template, binding, key, result.revision, guard);
      }
      return;
    }

    // A confirmed pin that disappeared without our action is a manual unpin.
    if (template.pin && instance.pin === "pinned") {
      const handle = deps.sender.session({ appId: template.appId, binding });
      const list = handle.kind === "ok" ? await handle.ops.listPins(binding.chatId) : { kind: "unknown" as const };
      if (list.kind === "ok" && !itemFor(list, instance.messageId)) {
        await updateInstance(template.appId, binding, template.id, key, row => {
          row.pin = "none";
          row.manualUnpinVersion = row.contentVersion;
        });
        const refreshed = state();
        instance = refreshed
          ? findInstance(refreshed, template.appId, binding, template.id, key) ?? instance
          : instance;
      }
    }

    if (instance.manualUnpinVersion === instance.contentVersion || instance.patch === "rejected") {
      const freshToken = newToken();
      const fresh = renderView(template, template.instance.view, effective.views, { ...target, token: freshToken });
      if (!fresh.ok) return;
      const result = await wireSend(template, binding, key, version, effective.terminal, effective.views,
        fresh.card, freshToken, guard, false, true);
      if (result.outcome === "sent" && result.messageId !== null) {
        await updateInstance(template.appId, binding, template.id, key, row => {
          row.messageId = result.messageId;
          row.revision = Math.max(row.revision, result.revision);
          row.contentVersion = result.revision;
          row.views = cloneViews(result.views);
          row.hash = hashViews(template, template.instance.view, result.views);
          row.terminal = result.terminal;
          row.token = result.token;
          row.patch = "ok";
          row.pending = null;
          row.pin = "none";
          row.updatedAt = nowIso();
        });
        if (rowManual(instance) !== instance.contentVersion) await ensurePinned(template, binding, guard);
        await catchUp(template, binding, key, result.revision, guard);
      }
      return;
    }

    // An unknown PATCH is reconciled, not blindly repeated for the same accepted revision.
    if (instance.patch === "unconfirmed" && version <= instance.revision) return;
    const hash = hashViews(template, template.instance.view, effective.views);
    if (instance.hash === hash && instance.patch === "ok" && version <= instance.revision) {
      await updateInstance(template.appId, binding, template.id, key, row => {
        row.revision = Math.max(row.revision, version);
        row.views = cloneViews(effective.views);
        row.terminal = effective.terminal;
        row.updatedAt = nowIso();
      });
      return;
    }
    if (guard()) return;
    await patchInstance(template, binding, instance, version, effective.terminal,
      effective.views, rendered.card, guard);
  }

  function rowManual(instance: GCardInstance): number | null {
    return instance.manualUnpinVersion;
  }

  async function maybePinAfterCreate(template: GCardTemplateV1, binding: Binding, guard: Guard): Promise<void> {
    if (template.pin) await ensurePinned(template, binding, guard);
  }

  async function catchUp(template: GCardTemplateV1, binding: Binding, key: string, sentRevision: number,
    guard: Guard): Promise<void> {
    const current = state();
    if (!current) return;
    const data = findData(current, template.appId, binding, template.id, key);
    const instance = findInstance(current, template.appId, binding, template.id, key);
    if (!data || !instance || data.revision <= sentRevision || instance.messageId === null) return;
    if (guard()) return;
    const target: GCardRenderTarget = {
      templateId: template.id, instanceKey: key, viewKey: template.instance.view,
      version: data.revision, token: instance.token,
    };
    const rendered = renderView(template, template.instance.view, data.views, target);
    if (!rendered.ok) return;
    await patchInstance(template, binding, instance, data.revision, data.terminal, data.views,
      rendered.card, guard);
  }

  async function openCommandInternal(match: GCardCommandMatch, signal: AbortSignal): Promise<void> {
    if (stopped || signal.aborted) return;
    const template = deps.registry().cards.find(card => card.id === match.template.id);
    if (!template || template.appId !== match.appId) return;
    const current = state();
    if (!current) return;
    const binding = findBinding(current.bindings, { ...template.binding, ownerOpenId: match.binding.ownerOpenId });
    if (!binding) return;
    const view = findGCardView(template, match.view);
    if (!view) return;
    const data = findData(current, template.appId, binding, template.id, match.instanceKey);
    const instance = findInstance(current, template.appId, binding, template.id, match.instanceKey);
    // Commands and buttons share the same freshness boundary; stale data never drives a card.
    if (!data || Date.parse(data.expiresAt) <= Date.parse(nowIso())) {
      await notice(template, binding, "cardOutdated");
      return;
    }
    if (instance && data.revision < instance.revision) {
      await notice(template, binding, "cardOutdated");
      return;
    }
    const guard: Guard = () => operationGuard(signal, template, binding, data.expiresAt);
    if (view.key !== template.instance.view) {
      const rendered = renderView(template, view.key, data.views, null);
      if (!rendered.ok) {
        await notice(template, binding, "cardOutdated");
        return;
      }
      const outcome = await callSend({
        appId: template.appId, binding, card: rendered.card,
        uuid: newUuid(["detail", template.id, match.instanceKey, data.revision]),
        requestGuard: guard,
      });
      if (outcome.kind !== "sent") log("FEISHU_REJECTED", { operation: "g4.detail" });
      return;
    }
    await openInstance(template, binding, match.instanceKey, signal);
  }

  function serialize<T>(task: () => Promise<T>): Promise<T> {
    return chain.run(task);
  }

  function commandMatch(input: { text: string; appId: string; binding: Binding }): GCardCommandMatch | null {
    const trimmed = input.text.trim();
    if (trimmed.length === 0) return null;
    for (const template of deps.registry().cards) {
      if (template.appId !== input.appId) continue;
      if (!sameTriple(template.binding, input.binding)) continue;
      const command = template.commands.find(entry => entry.alias === trimmed);
      if (!command || !findGCardView(template, command.view)) continue;
      return {
        template, view: command.view, instanceKey: template.instance.key,
        binding: { ...input.binding }, appId: input.appId,
      };
    }
    return null;
  }

  async function handleEvent(event: GCardDataEvent, signal: AbortSignal, expected?: {
    binding: Binding; guard?: Guard;
  }): Promise<EventResult> {
    if (stopped) return { outcome: "unavailable", effect: "retry" };
    const parsed = GCardDataEventSchema.safeParse(event);
    if (!parsed.success) return { outcome: "invalid", effect: "settled" };
    if (Date.parse(parsed.data.expiresAt) <= Date.parse(nowIso())) {
      return { outcome: "expired", effect: "settled" };
    }
    let session: F7SessionSnapshot;
    try {
      session = deps.readSession();
    } catch {
      return { outcome: "unavailable", effect: "retry" };
    }
    if (session.kind !== "ready") return { outcome: "unavailable", effect: "retry" };
    const template = deps.registry().cards.find(card => card.id === parsed.data.payload.templateId);
    if (!template || template.appId !== session.appId) return { outcome: "ignored", effect: "settled" };
    const binding = expected?.binding ?? session.bindings.find(entry =>
      entry.agentId === template.binding.agentId && entry.chatId === template.binding.chatId &&
      entry.boundAt === template.binding.boundAt);
    if (!binding || !sameTriple(binding, template.binding)) return { outcome: "ignored", effect: "settled" };

    const views: GCardViewData[] = [];
    for (const viewData of parsed.data.payload.views) {
      const view = findGCardView(template, viewData.key);
      if (!view || !validateViewData(view, viewData).ok) return { outcome: "invalid", effect: "settled" };
      views.push({
        key: viewData.key,
        sections: viewData.sections.map(entry => ({ key: entry.key, items: [...entry.items] })),
      });
    }
    if (!findViewData(views, template.instance.view)) return { outcome: "invalid", effect: "settled" };

    return serialize(async () => {
      if (stopped || signal.aborted) return { outcome: "unavailable", effect: "retry" };
      const payload = parsed.data.payload;
      const dataStatus = await upsertData(template, binding, payload.instanceKey, {
        revision: payload.revision, terminal: payload.terminal, views, expiresAt: parsed.data.expiresAt,
      });
      if (dataStatus === "invalid") return { outcome: "invalid", effect: "settled" };
      if (dataStatus === "ignored") return { outcome: "ignored", effect: "settled" };
      if (dataStatus === "busy") return { outcome: "accepted", effect: "retry" };
      const current = state();
      if (!current) return { outcome: "unavailable", effect: "retry" };
      const instance = findInstance(current, template.appId, binding, template.id, payload.instanceKey);
      const version = findVersion(current, template.appId, binding, template.id, payload.instanceKey);
      const guard: Guard = () => operationGuard(signal, template, binding, parsed.data.expiresAt, expected?.guard);
      if (guard()) return { outcome: "unavailable", effect: "retry" };

      if (!instance) {
        if (!template.eventCreated) return { outcome: "accepted", effect: "settled" };
        if (payload.terminal) return { outcome: "accepted", effect: "settled" };
        if (version && version.sentRevision >= payload.revision) return { outcome: "ignored", effect: "settled" };
        const token = newToken();
        const rendered = renderView(template, template.instance.view, views, {
          templateId: template.id, instanceKey: payload.instanceKey, viewKey: template.instance.view,
          version: payload.revision, token,
        });
        if (!rendered.ok) return { outcome: "invalid", effect: "settled" };
        const result = await wireSend(template, binding, payload.instanceKey, payload.revision,
          payload.terminal, views, rendered.card, token, guard);
        if (result.outcome === "sent") {
          await maybePinAfterCreate(template, binding, guard);
          await catchUp(template, binding, payload.instanceKey, result.revision, guard);
        }
        return { outcome: "accepted", effect: effectOf(result.outcome) };
      }
      if (payload.revision <= instance.revision) return { outcome: "ignored", effect: "settled" };
      const rendered = renderView(template, template.instance.view, views, {
        templateId: template.id, instanceKey: payload.instanceKey, viewKey: template.instance.view,
        version: payload.revision, token: instance.token,
      });
      if (!rendered.ok) return { outcome: "invalid", effect: "settled" };
      if (instance.patch === "ok" && instance.hash === hashViews(template, template.instance.view, views)) {
        await updateInstance(template.appId, binding, template.id, payload.instanceKey, row => {
          row.revision = Math.max(row.revision, payload.revision);
          row.views = cloneViews(views);
          row.terminal = payload.terminal;
          row.updatedAt = nowIso();
        });
        return { outcome: "accepted", effect: "settled" };
      }
      const effect = await patchInstance(template, binding, instance, payload.revision, payload.terminal,
        views, rendered.card, guard);
      return { outcome: "accepted", effect };
    });
  }

  async function deliver(event: GCardDataEvent, signal: AbortSignal): Promise<GCardEventOutcome> {
    return (await handleEvent(event, signal)).outcome;
  }

  async function consume(delivery: GEventDelivery, signal: AbortSignal): Promise<GEventConsumption> {
    const payload = delivery.payload as { templateId?: unknown; instanceKey?: unknown; revision?: unknown;
      terminal?: unknown; views?: unknown };
    if (typeof payload?.templateId !== "string") return "settled";
    const template = deps.registry().cards.find(card => card.id === payload.templateId);
    if (!template || template.appId !== delivery.appId) return "settled";
    if (!delivery.binding) return "settled";
    if (!sameTriple(delivery.binding, template.binding)) return "settled";
    const current = state();
    const binding = current?.bindings.find(entry =>
      sameTriple(entry, delivery.binding!) && entry.agentId === template.binding.agentId);
    if (!binding) return "settled";
    const event: GCardDataEvent = {
      eventId: delivery.eventId,
      expiresAt: delivery.expiresAt,
      payload: delivery.payload as never,
    };
    const result = await handleEvent(event, signal, {
      binding,
      guard: () => delivery.session.check(),
    });
    if (result.outcome === "unavailable") return "retry";
    return result.effect;
  }

  async function action(actionValue: CardAction, appId: string | null): Promise<CardActionResponse | null> {
    const raw = actionValue.value;
    const parsed = GCardActionValueSchema.safeParse(raw);
    if (!parsed.success) {
      return isObject(raw) && "gc" in raw
        ? { toast: { type: "error", content: deps.texts().cardOutdated } }
        : null;
    }
    if (stopped || appId === null) return { toast: { type: "error", content: deps.texts().cardOutdated } };
    const value = parsed.data;
    const template = deps.registry().cards.find(card => card.id === value.t);
    if (!template || template.appId !== appId) return { toast: { type: "error", content: deps.texts().cardOutdated } };
    const current = state();
    if (!current) return { toast: { type: "error", content: deps.texts().cardOutdated } };
    const instance = (current.gCardInstances ?? []).find(row =>
      row.appId === appId && row.templateId === template.id && row.instanceKey === value.k &&
      row.chatId === actionValue.chatId);
    if (!instance || instance.messageId !== actionValue.messageId) {
      return { toast: { type: "error", content: deps.texts().cardOutdated } };
    }
    // R01: the current declaration's App/binding/generation must still match the instance and state.
    if (!sameTriple(template.binding, instance) || template.appId !== instance.appId) {
      return { toast: { type: "error", content: deps.texts().cardOutdated } };
    }
    const binding = current.bindings.find(entry => sameBinding(entry, bindingOf(instance)));
    if (!binding) return { toast: { type: "error", content: deps.texts().cardOutdated } };
    if (!sameTriple(template.binding, binding)) {
      return { toast: { type: "error", content: deps.texts().cardOutdated } };
    }
    if (binding.ownerOpenId !== actionValue.operatorOpenId) {
      return { toast: { type: "error", content: deps.texts().approvalForbidden } };
    }
    if (value.v !== instance.contentVersion || value.r !== instance.view || value.x !== instance.token) {
      return { toast: { type: "error", content: deps.texts().cardOutdated } };
    }
    const declared = template.actions.find(entry => entry.id === value.a);
    if (!declared) return { toast: { type: "error", content: deps.texts().cardOutdated } };
    if (!findViewData(instance.views, declared.view)) {
      return { toast: { type: "error", content: deps.texts().cardOutdated } };
    }
    // Callback rendering must use data that is still within its freshness window.
    const data = findData(current, appId, binding, template.id, instance.instanceKey);
    if (!data || Date.parse(data.expiresAt) <= Date.parse(nowIso())) {
      return { toast: { type: "error", content: deps.texts().cardOutdated } };
    }
    // V01: the same guard runs again in the final synchronous segment before the detail POST.
    const detailGuard: Guard = () => {
      if (stopped) return "STOPPED";
      const fresh = state();
      if (!fresh) return "INTERNAL";
      if (!findBinding(fresh.bindings, binding)) return "F7_CARD_UNAVAILABLE";
      const latest = templateFor(template);
      if (!latest || latest.appId !== template.appId || !sameTriple(latest.binding, template.binding)) {
        return "F7_CARD_UNAVAILABLE";
      }
      const row = findInstance(fresh, template.appId, binding, template.id, instance.instanceKey);
      if (!row || row.messageId !== actionValue.messageId || row.contentVersion !== value.v ||
          row.token !== value.x || row.view !== value.r) return "F7_CARD_UNAVAILABLE";
      const latestData = findData(fresh, template.appId, binding, template.id, instance.instanceKey);
      if (!latestData || Date.parse(latestData.expiresAt) <= Date.parse(nowIso())) return "G_INVALID_DATA";
      return null;
    };

    const deliveryId = deliveryIdOf(actionValue);
    const fingerprint = actionFingerprint(template.id, instance.instanceKey, instance.view,
      instance.contentVersion, value.a, actionValue.messageId);
    if (deliveryId) {
      const existing = findAction(current, appId, deliveryId);
      if (existing) {
        if (existing.fingerprint !== fingerprint) {
          return { toast: { type: "error", content: deps.texts().cardOutdated } };
        }
        if (existing.state === "sent" || existing.state === "started") {
          return { toast: { type: "error", content: deps.texts().cardOutdated } };
        }
        return { toast: { type: "error", content: deps.texts().cardOutdated } };
      }
      if (pendingDeliveries.has(deliveryId)) {
        return { toast: { type: "error", content: deps.texts().cardOutdated } };
      }
      pendingDeliveries.add(deliveryId);
    } else {
      const replayKey = JSON.stringify([actionValue.messageId, value.a, value.v]);
      const now = deps.nowMs();
      const seenAt = recentActions.get(replayKey);
      if (seenAt !== undefined && now - seenAt < G_CARD_ACTION_REPLAY_MS) {
        return { toast: { type: "error", content: deps.texts().cardOutdated } };
      }
      if (instance.lastAction?.id === value.a &&
          Date.parse(nowIso()) - Date.parse(instance.lastAction.at) < G_CARD_ACTION_REPLAY_MS) {
        return { toast: { type: "error", content: deps.texts().cardOutdated } };
      }
      recentActions.set(replayKey, now);
      if (recentActions.size > 64) {
        const oldest = recentActions.keys().next().value;
        if (oldest !== undefined) recentActions.delete(oldest);
      }
    }

    // Reserve the shared send budget before ACK so a rate-limited click never claims success.
    const reservation = deps.sender.reserve({ appId: template.appId, binding });
    if (reservation.kind !== "ok") {
      if (deliveryId) pendingDeliveries.delete(deliveryId);
      if (reservation.kind === "blocked") {
        return { toast: { type: "error", content: deps.texts().cardOutdated } };
      }
      return { toast: { type: "error", content: deps.texts().cardRateLimited } };
    }

    let capacityFull = false;
    try {
      await deps.store().update(draft => {
        const row = (draft.gCardInstances ?? []).find(entry =>
          entry.appId === appId && entry.templateId === template.id &&
          entry.instanceKey === instance.instanceKey && entry.chatId === instance.chatId);
        if (row) row.lastAction = { id: value.a, at: nowIso() };
        if (!deliveryId) return;
        if (!draft.gCardActions) draft.gCardActions = [];
        if (draft.gCardActions.some(entry => entry.appId === appId && entry.deliveryId === deliveryId)) return;
        const now = Date.parse(nowIso());
        draft.gCardActions = draft.gCardActions.filter(entry => {
          const at = Date.parse(entry.at);
          return !Number.isFinite(at) || now - at < G_CARD_ACTION_RETENTION_MS;
        });
        // Protected identities are never evicted; a full table refuses the new delivery.
        if (draft.gCardActions.length >= G_CARD_ACTION_LIMIT) {
          capacityFull = true;
          return;
        }
        draft.gCardActions.push({
          appId, deliveryId, fingerprint, messageId: actionValue.messageId, actionId: value.a,
          version: instance.contentVersion, state: "started", outMessageId: null,
          ownerOpenId: actionValue.operatorOpenId, token: value.x, at: nowIso(),
        });
      });
    } catch {
      reservation.release();
      if (deliveryId) pendingDeliveries.delete(deliveryId);
      return { toast: { type: "error", content: deps.texts().cardOutdated } };
    }
    if (capacityFull) {
      reservation.release();
      if (deliveryId) pendingDeliveries.delete(deliveryId);
      return { toast: { type: "error", content: deps.texts().cardRateLimited } };
    }

    void serialize(async () => {
      let attempted = false;
      try {
        const fresh = state();
        const row = fresh && findInstance(fresh, template.appId, binding, template.id, instance.instanceKey);
        if (!row || row.messageId !== actionValue.messageId || row.contentVersion !== instance.contentVersion ||
            row.token !== value.x || row.view !== value.r) {
          await settleActionRecord(appId, deliveryId, "rejected", null);
          reservation.release();
          return;
        }
        const currentData = findData(fresh!, template.appId, binding, template.id, instance.instanceKey);
        if (!currentData || Date.parse(currentData.expiresAt) <= Date.parse(nowIso())) {
          await settleActionRecord(appId, deliveryId, "rejected", null);
          reservation.release();
          return;
        }
        const currentTemplate = templateFor(template);
        if (!currentTemplate || currentTemplate.appId !== template.appId ||
            !sameTriple(currentTemplate.binding, row)) {
          await settleActionRecord(appId, deliveryId, "rejected", null);
          reservation.release();
          return;
        }
        const rendered = renderView(template, declared.view, row.views, null);
        if (!rendered.ok) {
          await settleActionRecord(appId, deliveryId, "rejected", null);
          reservation.release();
          return;
        }
        const uuid = deliveryId
          ? stableUuid(["detail", template.id, instance.instanceKey, actionValue.messageId, value.a,
            instance.contentVersion, deliveryId])
          : newUuid(["detail", template.id, instance.instanceKey, actionValue.messageId, value.a]);
        attempted = true;
        const outcome = await callSend({
          appId: template.appId, binding, card: rendered.card, uuid, reserved: true,
          requestGuard: detailGuard,
        });
        const stateName = outcome.kind === "sent" ? "sent" : outcome.kind === "unknown" ? "unknown" : "rejected";
        await settleActionRecord(appId, deliveryId, stateName,
          outcome.kind === "sent" ? outcome.messageId : null);
        if (outcome.kind !== "sent") log("FEISHU_REJECTED", { operation: "g4.detail" });
      } catch {
        if (!attempted) reservation.release();
        log("INTERNAL", { operation: "g4.action" });
      } finally {
        if (deliveryId) pendingDeliveries.delete(deliveryId);
      }
    });
    return { toast: { type: "info", content: deps.texts().cardOpening } };
  }

  async function settleActionRecord(appId: string, deliveryId: string | null,
    stateName: "sent" | "rejected" | "unknown", outMessageId: string | null): Promise<void> {
    if (!deliveryId) return;
    try {
      await deps.store().update(draft => {
        const row = (draft.gCardActions ?? []).find(entry => entry.appId === appId && entry.deliveryId === deliveryId);
        if (!row) return;
        row.state = stateName;
        row.outMessageId = outMessageId;
        row.at = nowIso();
      });
    } catch {
      log("INTERNAL", { operation: "g4.actionRecord" });
    }
  }

  function effectForOutcome(outcome: GCardEventOutcome): Effect {
    if (outcome === "accepted" || outcome === "ignored") return "settled";
    if (outcome === "unavailable") return "retry";
    return "settled";
  }

  return {
    matchCommand: commandMatch,
    openCommand: (match, signal) => serialize(() => openCommandInternal(match, signal)),
    deliver,
    consume,
    action,
    async stop() {
      stopped = true;
      await chain.drain();
    },
    counts() {
      const current = state();
      return {
        instances: current?.gCardInstances?.length ?? 0,
        data: current?.gCardData?.length ?? 0,
        pins: current?.gCardPins?.length ?? 0,
        sends: current?.gCardSends?.length ?? 0,
      };
    },
  };
}
