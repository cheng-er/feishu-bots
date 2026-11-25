import { createHash } from "node:crypto";
import {
  G_CARD_ACTION_REPLAY_MS,
  G_CARD_DATA_LIMIT,
  G_CARD_INSTANCE_LIMIT,
  G_CARD_PIN_LIMIT,
  G_CARD_SEND_LIMIT,
  GCardActionValueSchema,
  GCardDataEventSchema,
  findGCardView,
  validateViewData,
  type GCardDataEvent,
  type GCardEventOutcome,
  type GCardTemplateV1,
  type GCardViewData,
} from "../../shared/g-cards.ts";
import type { Binding, GCardData, GCardInstance, GCardPin, GCardSend, PluginState } from "../../shared/state.ts";
import type { ErrorCode } from "../../shared/errors.ts";
import type { CardAction, CardActionResponse, CardkitResult } from "../core/types.ts";
import { renderGCard, type GCardRenderTarget, type RenderGCard } from "../core/extension-view.ts";
import type { F7SessionSnapshot } from "../f7/send.ts";
import { WriteChain } from "../store/chain.ts";
import type { GCardRegistrySnapshot } from "./registry.ts";
import type { GCardSender } from "./send.ts";
import type { GCardPinList } from "./port.ts";
import type { GCardSendOutcome } from "./send.ts";

export type GCardsTexts = {
  cardOpening: string;
  cardOutdated: string;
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
  action(action: CardAction, appId: string | null): Promise<CardActionResponse | null>;
  stop(): Promise<void>;
  counts(): { instances: number; data: number; pins: number; sends: number };
}

type SendOutcome = "sent" | "rejected" | "rate_limited" | "unknown" | "blocked";

function sameBinding(a: Binding, b: Binding): boolean {
  return a.agentId === b.agentId && a.chatId === b.chatId && a.boundAt === b.boundAt && a.ownerOpenId === b.ownerOpenId;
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

// Callback versions and tokens are deliberately excluded; declaration labels and data decide content.
function hashViews(template: GCardTemplateV1, viewKey: string, views: readonly GCardViewData[]): string {
  return createHash("sha256")
    .update(JSON.stringify([
      template.id,
      template.title,
      template.views,
      template.actions,
      viewKey,
      views.find(view => view.key === viewKey)?.sections ?? [],
    ]), "utf8")
    .digest("hex");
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

export function createGCardsController(deps: GCardsDeps): GCardsController {
  const chain = new WriteChain();
  const recentActions = new Map<string, number>();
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

  function newUuid(template: GCardTemplateV1, binding: Binding, instanceKey: string, revision: number): string {
    return "g4:" + createHash("sha256")
      .update(JSON.stringify([template.appId, binding.agentId, template.id, instanceKey, revision, deps.random()]), "utf8")
      .digest("hex").slice(0, 40);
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

  function findInstance(
    current: PluginState,
    appId: string,
    binding: Binding,
    templateId: string,
    instanceKey: string,
  ): GCardInstance | undefined {
    const key = identityKey(appId, binding, templateId, instanceKey);
    return (current.gCardInstances ?? []).find(row =>
      identityKey(row.appId, tripleOf(row), row.templateId, row.instanceKey) === key);
  }

  function findData(
    current: PluginState,
    appId: string,
    binding: Binding,
    templateId: string,
    instanceKey: string,
  ): GCardData | undefined {
    const key = identityKey(appId, binding, templateId, instanceKey);
    return (current.gCardData ?? []).find(row =>
      identityKey(row.appId, tripleOf(row), row.templateId, row.instanceKey) === key);
  }

  function findSend(
    current: PluginState,
    appId: string,
    binding: Binding,
    templateId: string,
    instanceKey: string,
  ): GCardSend | undefined {
    const key = identityKey(appId, binding, templateId, instanceKey);
    return (current.gCardSends ?? []).find(row =>
      identityKey(row.appId, tripleOf(row), row.templateId, row.instanceKey) === key);
  }

  function ownPins(current: PluginState, template: GCardTemplateV1, binding: Binding): GCardPin[] {
    return (current.gCardPins ?? []).filter(pin =>
      pin.appId === template.appId && pin.templateId === template.id &&
      pin.agentId === binding.agentId && pin.chatId === binding.chatId && pin.boundAt === binding.boundAt);
  }

  async function updateInstance(
    appId: string,
    binding: Binding,
    templateId: string,
    instanceKey: string,
    mutate: (row: GCardInstance) => void,
  ): Promise<void> {
    const key = identityKey(appId, binding, templateId, instanceKey);
    await deps.store().update(draft => {
      const row = (draft.gCardInstances ?? []).find(entry =>
        identityKey(entry.appId, tripleOf(entry), entry.templateId, entry.instanceKey) === key);
      if (row) mutate(row);
    });
  }

  async function upsertData(
    template: GCardTemplateV1,
    binding: Binding,
    instanceKey: string,
    event: { revision: number; terminal: boolean; views: GCardViewData[]; expiresAt: string },
  ): Promise<boolean> {
    const key = identityKey(template.appId, binding, template.id, instanceKey);
    let accepted = false;
    await deps.store().update(draft => {
      if (!draft.gCardData) draft.gCardData = [];
      const index = draft.gCardData.findIndex(entry =>
        identityKey(entry.appId, tripleOf(entry), entry.templateId, entry.instanceKey) === key);
      if (index >= 0 && event.revision <= draft.gCardData[index].revision) return;
      const row: GCardData = {
        appId: template.appId,
        templateId: template.id,
        instanceKey,
        agentId: binding.agentId,
        chatId: binding.chatId,
        boundAt: binding.boundAt,
        revision: event.revision,
        terminal: event.terminal,
        views: cloneViews(event.views),
        expiresAt: event.expiresAt,
        updatedAt: nowIso(),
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
    return accepted;
  }

  async function recordSendIntent(
    template: GCardTemplateV1,
    binding: Binding,
    instanceKey: string,
    revision: number,
    uuid: string,
    token: string,
  ): Promise<void> {
    await deps.store().update(draft => {
      if (!draft.gCardSends) draft.gCardSends = [];
      const key = identityKey(template.appId, binding, template.id, instanceKey);
      draft.gCardSends = draft.gCardSends.filter(entry =>
        identityKey(entry.appId, tripleOf(entry), entry.templateId, entry.instanceKey) !== key);
      if (draft.gCardSends.length >= G_CARD_SEND_LIMIT) {
        let oldest = 0;
        for (let i = 1; i < draft.gCardSends.length; i++) {
          if (draft.gCardSends[i].at < draft.gCardSends[oldest].at) oldest = i;
        }
        draft.gCardSends.splice(oldest, 1);
      }
      draft.gCardSends.push({
        appId: template.appId,
        templateId: template.id,
        instanceKey,
        agentId: binding.agentId,
        chatId: binding.chatId,
        boundAt: binding.boundAt,
        ownerOpenId: binding.ownerOpenId,
        revision,
        uuid,
        token,
        at: nowIso(),
      });
    });
  }

  async function clearSendIntent(template: GCardTemplateV1, binding: Binding, instanceKey: string): Promise<void> {
    await deps.store().update(draft => {
      const key = identityKey(template.appId, binding, template.id, instanceKey);
      draft.gCardSends = (draft.gCardSends ?? []).filter(entry =>
        identityKey(entry.appId, tripleOf(entry), entry.templateId, entry.instanceKey) !== key);
    });
  }

  function renderView(
    template: GCardTemplateV1,
    viewKey: string,
    views: readonly GCardViewData[],
    target: GCardRenderTarget | null,
  ): { ok: true; card: object } | { ok: false; code: "G_INVALID_DATA" } {
    const view = findGCardView(template, viewKey);
    const data = findViewData(views, viewKey);
    if (!view || !data) return { ok: false, code: "G_INVALID_DATA" };
    return render()(template, view, data.sections, target);
  }

  async function notice(
    template: GCardTemplateV1,
    binding: Binding,
    reason: "cardOutdated" | "pinUncertain",
  ): Promise<void> {
    const card = {
      schema: "2.0",
      config: { update_multi: true },
      body: { elements: [{ tag: "div", text: { tag: "plain_text", content: deps.texts()[reason] } }] },
    };
    const outcome = await callSend({
      appId: template.appId, binding, card, uuid: newUuid(template, binding, "notice", 0),
    });
    if (outcome.kind !== "sent") log("FEISHU_REJECTED", { operation: "g4.notice" });
  }

  function buildInstance(
    template: GCardTemplateV1,
    binding: Binding,
    instanceKey: string,
    input: { messageId: string; revision: number; terminal: boolean; views: GCardViewData[]; hash: string; token: string },
  ): GCardInstance {
    return {
      appId: template.appId,
      templateId: template.id,
      instanceKey,
      agentId: binding.agentId,
      chatId: binding.chatId,
      boundAt: binding.boundAt,
      ownerOpenId: binding.ownerOpenId,
      messageId: input.messageId,
      revision: input.revision,
      contentVersion: input.revision,
      view: template.instance.view,
      views: cloneViews(input.views),
      hash: input.hash,
      terminal: input.terminal,
      token: input.token,
      lastAction: null,
      pin: "none",
      manualUnpinVersion: null,
      patch: "ok",
      notice: null,
      updatedAt: nowIso(),
    };
  }

  async function pushInstance(row: GCardInstance): Promise<boolean> {
    let inserted = false;
    await deps.store().update(draft => {
      if (!draft.gCardInstances) draft.gCardInstances = [];
      const key = identityKey(row.appId, tripleOf(row), row.templateId, row.instanceKey);
      if (draft.gCardInstances.some(entry =>
        identityKey(entry.appId, tripleOf(entry), entry.templateId, entry.instanceKey) === key)) return;
      if (draft.gCardInstances.length >= G_CARD_INSTANCE_LIMIT) {
        let oldest = draft.gCardInstances.findIndex(entry => entry.terminal);
        if (oldest < 0) oldest = 0;
        for (let i = 1; i < draft.gCardInstances.length; i++) {
          if (draft.gCardInstances[i].updatedAt < draft.gCardInstances[oldest].updatedAt) oldest = i;
        }
        draft.gCardInstances.splice(oldest, 1);
      }
      draft.gCardInstances.push(row);
      inserted = true;
    });
    return inserted;
  }

  async function markPinUncertain(
    template: GCardTemplateV1,
    binding: Binding,
    instance: GCardInstance,
  ): Promise<void> {
    let notify = false;
    await updateInstance(template.appId, binding, template.id, instance.instanceKey, row => {
      row.pin = "unconfirmed";
      if (row.notice?.reason !== "pinUncertain" || row.notice.version !== row.contentVersion) {
        row.notice = { reason: "pinUncertain", version: row.contentVersion };
        notify = true;
      }
    });
    if (notify) await notice(template, binding, "pinUncertain");
  }

  async function cleanOwnPins(
    template: GCardTemplateV1,
    binding: Binding,
    currentMessageId: string,
    pinned: Set<string>,
    records: readonly GCardPin[],
  ): Promise<void> {
    for (const record of records) {
      if (record.messageId === currentMessageId || !pinned.has(record.messageId)) continue;
      const result = await callUnpin(record.messageId);
      if (result.kind === "ok") {
        await deps.store().update(draft => {
          draft.gCardPins = (draft.gCardPins ?? []).filter(pin => pin.messageId !== record.messageId);
        });
      } else {
        log("FEISHU_REJECTED", { operation: "g4.unpin" });
      }
    }
  }

  async function ensurePinned(template: GCardTemplateV1, binding: Binding): Promise<void> {
    if (!template.pin) return;
    const current = state();
    if (!current) return;
    const instance = findInstance(current, template.appId, binding, template.id, template.instance.key);
    if (!instance || instance.messageId === null || instance.view !== template.instance.view) return;
    if (instance.manualUnpinVersion === instance.contentVersion) return;

    const list = await callListPins(binding.chatId);
    if (list.kind !== "ok") {
      await markPinUncertain(template, binding, instance);
      return;
    }
    const records = ownPins(current, template, binding);
    if (list.messageIds.includes(instance.messageId)) {
      if (instance.pin !== "pinned") {
        await updateInstance(template.appId, binding, template.id, instance.instanceKey, row => {
          row.pin = "pinned";
        });
      }
      await cleanOwnPins(template, binding, instance.messageId, new Set(list.messageIds), records);
      return;
    }
    if (instance.pin === "pinned") {
      // The user removed our confirmed pin manually. Do not re-pin the same content version.
      await updateInstance(template.appId, binding, template.id, instance.instanceKey, row => {
        row.pin = "none";
        row.manualUnpinVersion = row.contentVersion;
      });
      return;
    }

    const created = await callPin(instance.messageId);
    if (created.kind !== "ok") {
      await markPinUncertain(template, binding, instance);
      return;
    }
    const confirmed = await callListPins(binding.chatId);
    if (confirmed.kind !== "ok" || !confirmed.messageIds.includes(instance.messageId)) {
      // Keep every old pin record: cleanup only follows a confirmed new pin.
      await markPinUncertain(template, binding, instance);
      return;
    }
    const messageId = instance.messageId;
    await deps.store().update(draft => {
      const key = identityKey(template.appId, binding, template.id, instance.instanceKey);
      const row = (draft.gCardInstances ?? []).find(entry =>
        identityKey(entry.appId, tripleOf(entry), entry.templateId, entry.instanceKey) === key);
      if (row) {
        row.pin = "pinned";
        row.notice = null;
      }
      if (!draft.gCardPins) draft.gCardPins = [];
      if (!draft.gCardPins.some(pin => pin.messageId === messageId)) {
        if (draft.gCardPins.length >= G_CARD_PIN_LIMIT) draft.gCardPins.shift();
        draft.gCardPins.push({
          appId: template.appId, templateId: template.id, agentId: binding.agentId, chatId: binding.chatId,
          boundAt: binding.boundAt, messageId, at: nowIso(),
        });
      }
    });
    await cleanOwnPins(template, binding, messageId, new Set(confirmed.messageIds), records);
  }

  async function wireSend(
    template: GCardTemplateV1,
    binding: Binding,
    instanceKey: string,
    revision: number,
    card: object,
    proposedToken: string,
  ): Promise<{ outcome: SendOutcome; messageId: string | null; token: string }> {
    const current = state();
    if (!current) return { outcome: "blocked", messageId: null, token: proposedToken };
    const pending = findSend(current, template.appId, binding, template.id, instanceKey);
    const uuid = pending?.uuid ?? newUuid(template, binding, instanceKey, revision);
    const token = pending?.token ?? proposedToken;
    if (!pending) await recordSendIntent(template, binding, instanceKey, revision, uuid, token);
    const result = await callSend({ appId: template.appId, binding, card, uuid });
    if (result.kind === "sent") {
      await clearSendIntent(template, binding, instanceKey);
      return { outcome: "sent", messageId: result.messageId, token };
    }
    if (result.kind === "rate_limited") {
      await clearSendIntent(template, binding, instanceKey);
      log("FEISHU_RATE_LIMIT", { operation: "g4.send" });
      return { outcome: "rate_limited", messageId: null, token };
    }
    if (result.kind === "rejected") {
      await clearSendIntent(template, binding, instanceKey);
      log("FEISHU_REJECTED", { operation: "g4.send" });
      return { outcome: "rejected", messageId: null, token };
    }
    if (result.kind === "blocked") {
      log(result.code, { operation: "g4.send" });
      return { outcome: "blocked", messageId: null, token };
    }
    // Unknown: keep the send intent so an explicit retry reuses the same UUID and token.
    return { outcome: "unknown", messageId: null, token };
  }

  async function createInstance(
    template: GCardTemplateV1,
    binding: Binding,
    instanceKey: string,
    revision: number,
    terminal: boolean,
    views: GCardViewData[],
    card: object,
    token: string,
  ): Promise<SendOutcome> {
    const { outcome, messageId, token: effectiveToken } =
      await wireSend(template, binding, instanceKey, revision, card, token);
    if (outcome === "sent" && messageId !== null) {
      const inserted = await pushInstance(buildInstance(template, binding, instanceKey, {
        messageId, revision, terminal, views, hash: hashViews(template, template.instance.view, views), token: effectiveToken,
      }));
      if (!inserted) return "blocked";
      if (template.pin && instanceKey === template.instance.key) await ensurePinned(template, binding);
    }
    return outcome;
  }

  async function patchInstance(
    template: GCardTemplateV1,
    binding: Binding,
    instance: GCardInstance,
    revision: number,
    terminal: boolean,
    views: GCardViewData[],
    card: object,
  ): Promise<void> {
    if (instance.messageId === null) return;
    let outcome: Awaited<ReturnType<GCardSender["patch"]>>;
    try {
      outcome = await deps.sender.patch({
        appId: template.appId, binding, messageId: instance.messageId, card,
      });
    } catch {
      outcome = { kind: "unknown" };
    }
    if (outcome.kind === "sent") {
      await updateInstance(template.appId, binding, template.id, instance.instanceKey, row => {
        row.revision = revision;
        row.contentVersion = revision;
        row.views = cloneViews(views);
        row.terminal = terminal;
        row.hash = hashViews(template, template.instance.view, views);
        row.patch = "ok";
        row.updatedAt = nowIso();
      });
      if (instance.instanceKey === template.instance.key) await ensurePinned(template, binding);
      return;
    }
    if (outcome.kind === "rejected") {
      let notify = false;
      await updateInstance(template.appId, binding, template.id, instance.instanceKey, row => {
        row.revision = revision;
        row.views = cloneViews(views);
        row.terminal = terminal;
        row.patch = "rejected";
        row.updatedAt = nowIso();
        if (row.notice?.reason !== "cardOutdated" || row.notice.version !== revision) {
          row.notice = { reason: "cardOutdated", version: revision };
          notify = true;
        }
      });
      log("FEISHU_REJECTED", { operation: "g4.patch" });
      if (notify) await notice(template, binding, "cardOutdated");
      return;
    }
    if (outcome.kind === "unknown") {
      await updateInstance(template.appId, binding, template.id, instance.instanceKey, row => {
        row.revision = revision;
        row.views = cloneViews(views);
        row.terminal = terminal;
        row.patch = "unconfirmed";
        row.updatedAt = nowIso();
      });
      return;
    }
    log("FEISHU_RATE_LIMIT", { operation: "g4.patch" });
  }

  async function openInstance(
    template: GCardTemplateV1,
    binding: Binding,
    data: GCardData,
    signal: AbortSignal,
  ): Promise<void> {
    const current = state();
    if (!current) return;
    let instance = findInstance(current, template.appId, binding, template.id, data.instanceKey);
    const version = data.revision;
    const token = instance?.token ?? newToken();
    const target: GCardRenderTarget = {
      templateId: template.id, instanceKey: data.instanceKey, viewKey: template.instance.view, version, token,
    };
    const rendered = renderView(template, template.instance.view, data.views, target);
    if (!rendered.ok) {
      log("G_INVALID_DATA", { operation: "g4.render" });
      return;
    }

    if (!instance || instance.messageId === null) {
      await createInstance(template, binding, data.instanceKey, version, data.terminal, data.views, rendered.card, token);
      return;
    }

    // A confirmed pin that disappeared without our action is a manual unpin.
    if (template.pin && instance.pin === "pinned") {
      const list = await callListPins(binding.chatId);
      if (list.kind === "ok" && !list.messageIds.includes(instance.messageId)) {
        await updateInstance(template.appId, binding, template.id, instance.instanceKey, row => {
          row.pin = "none";
          row.manualUnpinVersion = row.contentVersion;
        });
        const refreshed = state();
        instance = refreshed
          ? findInstance(refreshed, template.appId, binding, template.id, data.instanceKey) ?? instance
          : instance;
      }
    }

    if (instance.manualUnpinVersion === instance.contentVersion || instance.patch === "rejected") {
      const freshToken = newToken();
      const fresh = renderView(template, template.instance.view, data.views, { ...target, token: freshToken });
      if (!fresh.ok) return;
      const { outcome, messageId, token: effectiveToken } =
        await wireSend(template, binding, data.instanceKey, version, fresh.card, freshToken);
      if (outcome === "sent" && messageId !== null) {
        await updateInstance(template.appId, binding, template.id, data.instanceKey, row => {
          row.messageId = messageId;
          row.revision = version;
          row.contentVersion = version;
          row.views = cloneViews(data.views);
          row.hash = hashViews(template, template.instance.view, data.views);
          row.terminal = data.terminal;
          row.token = effectiveToken;
          row.patch = "ok";
          row.pin = "none";
          row.updatedAt = nowIso();
        });
        if (template.pin && data.instanceKey === template.instance.key) {
          const refreshed = state();
          const row = refreshed && findInstance(refreshed, template.appId, binding, template.id, data.instanceKey);
          if (row && row.manualUnpinVersion !== row.contentVersion) await ensurePinned(template, binding);
        }
      }
      return;
    }

    const hash = hashViews(template, template.instance.view, data.views);
    if (instance.hash === hash && instance.patch === "ok") {
      // Identical rendered content: advance the revision but skip the PATCH.
      await updateInstance(template.appId, binding, template.id, data.instanceKey, row => {
        row.revision = version;
        row.views = cloneViews(data.views);
        row.terminal = data.terminal;
        row.updatedAt = nowIso();
      });
      return;
    }
    if (signal.aborted) return;
    await patchInstance(template, binding, instance, version, data.terminal, data.views, rendered.card);
  }

  async function openCommandInternal(match: GCardCommandMatch, signal: AbortSignal): Promise<void> {
    if (stopped || signal.aborted) return;
    const template = deps.registry().cards.find(card => card.id === match.template.id);
    if (!template || template.appId !== match.appId) return;
    const current = state();
    if (!current) return;
    const binding = findBinding(current.bindings, match.binding);
    if (!binding) return;
    const view = findGCardView(template, match.view);
    if (!view) return;
    const data = findData(current, template.appId, binding, template.id, match.instanceKey);
    if (!data || Date.parse(data.expiresAt) <= Date.parse(nowIso())) {
      await notice(template, binding, "cardOutdated");
      return;
    }
    if (view.key !== template.instance.view) {
      const rendered = renderView(template, view.key, data.views, null);
      if (!rendered.ok) {
        await notice(template, binding, "cardOutdated");
        return;
      }
      const outcome = await callSend({
        appId: template.appId, binding, card: rendered.card,
        uuid: newUuid(template, binding, match.instanceKey, data.revision),
      });
      if (outcome.kind !== "sent") log("FEISHU_REJECTED", { operation: "g4.detail" });
      return;
    }
    await openInstance(template, binding, data, signal);
  }

  function serialize<T>(task: () => Promise<T>): Promise<T> {
    return chain.run(task);
  }

  function commandMatch(input: { text: string; appId: string; binding: Binding }): GCardCommandMatch | null {
    const trimmed = input.text.trim();
    if (trimmed.length === 0) return null;
    for (const template of deps.registry().cards) {
      if (template.appId !== input.appId) continue;
      if (template.binding.agentId !== input.binding.agentId ||
          template.binding.chatId !== input.binding.chatId ||
          template.binding.boundAt !== input.binding.boundAt) continue;
      const command = template.commands.find(entry => entry.alias === trimmed);
      if (!command || !findGCardView(template, command.view)) continue;
      return {
        template, view: command.view, instanceKey: template.instance.key,
        binding: { ...input.binding }, appId: input.appId,
      };
    }
    return null;
  }

  async function deliver(event: GCardDataEvent, signal: AbortSignal): Promise<GCardEventOutcome> {
    if (stopped) return "unavailable";
    const parsed = GCardDataEventSchema.safeParse(event);
    if (!parsed.success) return "invalid";
    if (Date.parse(parsed.data.expiresAt) <= Date.parse(nowIso())) return "expired";
    let session: F7SessionSnapshot;
    try {
      session = deps.readSession();
    } catch {
      return "unavailable";
    }
    if (session.kind !== "ready") return "unavailable";
    const template = deps.registry().cards.find(card => card.id === parsed.data.payload.templateId);
    if (!template || template.appId !== session.appId) return "ignored";
    const binding = session.bindings.find(entry =>
      entry.agentId === template.binding.agentId && entry.chatId === template.binding.chatId &&
      entry.boundAt === template.binding.boundAt);
    if (!binding) return "ignored";

    const views: GCardViewData[] = [];
    for (const viewData of parsed.data.payload.views) {
      const view = findGCardView(template, viewData.key);
      if (!view || !validateViewData(view, viewData).ok) return "invalid";
      views.push({
        key: viewData.key,
        sections: viewData.sections.map(entry => ({ key: entry.key, items: [...entry.items] })),
      });
    }
    if (!findViewData(views, template.instance.view)) return "invalid";

    return serialize(async () => {
      if (stopped || signal.aborted) return "unavailable";
      const payload = parsed.data.payload;
      const accepted = await upsertData(template, binding, payload.instanceKey, {
        revision: payload.revision, terminal: payload.terminal, views, expiresAt: parsed.data.expiresAt,
      });
      if (!accepted) return "ignored";
      const current = state();
      if (!current) return "unavailable";
      const instance = findInstance(current, template.appId, binding, template.id, payload.instanceKey);
      if (!instance) {
        if (!template.eventCreated) return "accepted";
        if (payload.terminal && payload.revision > 1) return "accepted";
        const token = newToken();
        const rendered = renderView(template, template.instance.view, views, {
          templateId: template.id, instanceKey: payload.instanceKey, viewKey: template.instance.view,
          version: payload.revision, token,
        });
        if (!rendered.ok) return "invalid";
        await createInstance(template, binding, payload.instanceKey, payload.revision, payload.terminal,
          views, rendered.card, token);
        return "accepted";
      }
      if (payload.revision <= instance.revision) return "accepted";
      const rendered = renderView(template, template.instance.view, views, {
        templateId: template.id, instanceKey: payload.instanceKey, viewKey: template.instance.view,
        version: payload.revision, token: instance.token,
      });
      if (!rendered.ok) return "invalid";
      if (instance.hash === hashViews(template, template.instance.view, views) && instance.patch === "ok") {
        await updateInstance(template.appId, binding, template.id, payload.instanceKey, row => {
          row.revision = payload.revision;
          row.views = cloneViews(views);
          row.terminal = payload.terminal;
          row.updatedAt = nowIso();
        });
        return "accepted";
      }
      await patchInstance(template, binding, instance, payload.revision, payload.terminal, views, rendered.card);
      return "accepted";
    });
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
    const binding = current.bindings.find(entry => sameBinding(entry, bindingOf(instance)));
    if (!binding) return { toast: { type: "error", content: deps.texts().cardOutdated } };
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

    void serialize(async () => {
      try {
        await updateInstance(template.appId, binding, template.id, instance.instanceKey, row => {
          row.lastAction = { id: value.a, at: nowIso() };
        });
        const fresh = state();
        const row = fresh && findInstance(fresh, template.appId, binding, template.id, instance.instanceKey);
        if (!row || row.messageId === null) return;
        const rendered = renderView(template, declared.view, row.views, null);
        if (!rendered.ok) return;
        const outcome = await callSend({
          appId: template.appId, binding, card: rendered.card,
          uuid: newUuid(template, binding, instance.instanceKey, row.contentVersion),
        });
        if (outcome.kind !== "sent") log("FEISHU_REJECTED", { operation: "g4.detail" });
      } catch {
        log("INTERNAL", { operation: "g4.action" });
      }
    });
    return { toast: { type: "info", content: deps.texts().cardOpening } };
  }

  return {
    matchCommand: commandMatch,
    openCommand: (match, signal) => serialize(() => openCommandInternal(match, signal)),
    deliver,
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
