import assert from "node:assert/strict";
import type { GCardDataEvent, GCardRegistryV1, GCardViewData } from "../../../shared/g-cards.ts";
import { emptyState, PluginStateSchema, type Binding, type PluginState } from "../../../shared/state.ts";
import type { F7SessionSnapshot } from "../../../server/f7/send.ts";
import { createGCardsController, type GCardsController, type GCardsStore, type GCardsTexts } from "../../../server/extensions/cards.ts";
import type { GCardPatch, GCardPatchOutcome, GCardNewSend, GCardSendOutcome, GCardSender } from "../../../server/extensions/send.ts";
import type { GCardRegistrySnapshot } from "../../../server/extensions/registry.ts";
import type { GCardPinList } from "../../../server/extensions/port.ts";
import type { CardkitResult } from "../../../server/core/types.ts";

export const appId = "cli_00000000000000a1";
export const otherAppId = "cli_00000000000000b2";
export const ownerOpenId = "ou_example_owner";
export const binding: Binding = {
  agentId: "example-coding",
  chatId: "oc_example_coding",
  boundAt: "2026-01-01T00:00:00.000Z",
  ownerOpenId,
};

const roadmap = {
  id: "coding.roadmap",
  appId,
  binding: { agentId: binding.agentId, chatId: binding.chatId, boundAt: binding.boundAt },
  title: "Synthetic roadmap",
  instance: { key: "roadmap", view: "overview" },
  eventCreated: false,
  pin: true,
  views: [
    {
      key: "overview", title: "Synthetic roadmap overview", buttons: true,
      sections: [
        { key: "goal", label: "Goal", maxItems: 1 },
        { key: "progress", label: "Progress", maxItems: 3 },
      ],
    },
    {
      key: "detail", title: "Synthetic roadmap detail", buttons: false,
      sections: [
        { key: "goal", label: "Goal", maxItems: 1 },
        { key: "steps", label: "Steps", maxItems: 5 },
      ],
    },
  ],
  commands: [
    { alias: "roadmap", view: "overview" },
    { alias: "roadmap-detail", view: "detail" },
  ],
  actions: [{ id: "detail", kind: "detail" as const, label: "Details", view: "detail" }],
};

const plan = {
  id: "coding.plan",
  appId,
  binding: { agentId: binding.agentId, chatId: binding.chatId, boundAt: binding.boundAt },
  title: "Synthetic plan",
  instance: { key: "plan", view: "detail" },
  eventCreated: false,
  pin: false,
  views: [{
    key: "detail", title: "Synthetic plan detail", buttons: false,
    sections: [
      { key: "goal", label: "Goal", maxItems: 1 },
      { key: "steps", label: "Steps", maxItems: 5 },
    ],
  }],
  commands: [{ alias: "plan", view: "detail" }],
  actions: [],
};

const task = {
  id: "coding.task",
  appId,
  binding: { agentId: binding.agentId, chatId: binding.chatId, boundAt: binding.boundAt },
  title: "Synthetic task",
  instance: { key: "task-default", view: "task" },
  eventCreated: true,
  pin: false,
  views: [{
    key: "task", title: "Synthetic task card", buttons: false,
    sections: [
      { key: "state", label: "State", maxItems: 1 },
      { key: "steps", label: "Steps", maxItems: 3 },
    ],
  }],
  commands: [],
  actions: [],
};

export const declaration: GCardRegistryV1 = { version: 1, cards: [roadmap, plan, task] };
export const roadmapTemplate = declaration.cards[0];
export const registrySnapshot = { version: 1 as const, cards: declaration.cards };

export function overviewView(): GCardViewData {
  return {
    key: "overview",
    sections: [
      { key: "goal", items: ["Deliver synthetic overview"] },
      { key: "progress", items: ["Declaration parsed", "Renderer wired"] },
    ],
  };
}

export function detailView(): GCardViewData {
  return {
    key: "detail",
    sections: [
      { key: "goal", items: ["Deliver synthetic overview"] },
      { key: "steps", items: ["Parse declaration", "Render card", "Deliver detail"] },
    ],
  };
}

export function roadmapEvent(revision = 1, overrides: Partial<GCardDataEvent["payload"]> = {}): GCardDataEvent {
  return {
    eventId: `evt-roadmap-${revision}`,
    expiresAt: "2026-01-02T00:00:00.000Z",
    payload: {
      templateId: "coding.roadmap",
      instanceKey: "roadmap",
      revision,
      terminal: false,
      views: [overviewView(), detailView()],
      ...overrides,
    },
  };
}

export function planEvent(revision = 1): GCardDataEvent {
  return {
    eventId: `evt-plan-${revision}`,
    expiresAt: "2026-01-02T00:00:00.000Z",
    payload: {
      templateId: "coding.plan",
      instanceKey: "plan",
      revision,
      terminal: false,
      views: [{
        key: "detail",
        sections: [
          { key: "goal", items: ["Deliver the synthetic plan"] },
          { key: "steps", items: ["Read declaration", "Send detail card"] },
        ],
      }],
    },
  };
}

export function taskEvent(key: string, revision: number, terminal = false): GCardDataEvent {
  return {
    eventId: `evt-${key}-${revision}`,
    expiresAt: "2026-01-02T00:00:00.000Z",
    payload: {
      templateId: "coding.task",
      instanceKey: key,
      revision,
      terminal,
      views: [{
        key: "task",
        sections: [
          { key: "state", items: [terminal ? `done-${revision}` : `running-${revision}`] },
          { key: "steps", items: [`step-${revision}`] },
        ],
      }],
    },
  };
}

export class MemoryStore implements GCardsStore {
  state: PluginState;
  constructor(seed?: Partial<PluginState>) {
    this.state = PluginStateSchema.parse({ ...emptyState(), bindings: [{ ...binding }], ...seed });
  }
  get(): PluginState {
    return structuredClone(this.state);
  }
  async update(mutator: (draft: PluginState) => void): Promise<PluginState> {
    const draft = structuredClone(this.state);
    mutator(draft);
    this.state = PluginStateSchema.parse(draft);
    return this.get();
  }
}

export class FakeSender implements GCardSender {
  sends: GCardNewSend[] = [];
  patches: GCardPatch[] = [];
  completedSends = 0;
  sendGate?: Promise<void>;
  sendOutcomes: GCardSendOutcome[] = [];
  patchOutcomes: GCardPatchOutcome[] = [];
  calls: string[] = [];
  pinned = new Set<string>();
  pinListOverride?: GCardPinList;
  pinItems?: readonly { messageId: string; operatorId: string | null; operatorIdType: string | null; createTime: string | null; own: boolean }[];
  pinResult?: CardkitResult;
  unpinResult?: CardkitResult;
  unpinCalls: string[] = [];
  reserveOutcome?: { kind: "rate_limited"; retryAfterMs: number | null } | { kind: "blocked"; code: string };
  private chatId = binding.chatId;

  resetCalls() {
    this.calls = [];
  }

  async send(input: GCardNewSend): Promise<GCardSendOutcome> {
    this.chatId = input.binding.chatId;
    this.sends.push(input);
    this.calls.push("send");
    if (this.sendGate) await this.sendGate;
    this.completedSends++;
    return this.sendOutcomes.shift() ?? { kind: "sent", messageId: `om_sent_${this.sends.length}` };
  }

  async patch(input: GCardPatch) {
    this.patches.push(input);
    this.calls.push("patch");
    return this.patchOutcomes.shift() ?? { kind: "sent" as const, messageId: input.messageId };
  }

  async listPins(): Promise<GCardPinList> {
    this.calls.push("list");
    if (this.pinListOverride) return this.pinListOverride;
    const messageIds = [...this.pinned];
    return {
      kind: "ok",
      messageIds,
      items: messageIds.map(messageId => this.pinItems?.find(item => item.messageId === messageId) ?? {
        messageId, operatorId: "bot", operatorIdType: "open_id",
        createTime: "2026-01-01T00:00:00.000Z", own: true,
      }),
    };
  }

  reserve(): { kind: "ok"; release(): void } | { kind: "rate_limited"; retryAfterMs: number | null } | { kind: "blocked"; code: string } {
    if (this.reserveOutcome) return this.reserveOutcome;
    return { kind: "ok", release: () => {} };
  }

  session(): { kind: "ok"; ops: { listPins(chatId?: string, guard?: () => string | null): Promise<GCardPinList>; pin(messageId: string, guard?: () => string | null): Promise<CardkitResult>; unpin(messageId: string, guard?: () => string | null): Promise<CardkitResult> } } {
    return {
      kind: "ok",
      ops: {
        listPins: (_chatId?: string, guard?: () => string | null) =>
          guard?.() ? Promise.resolve({ kind: "unknown" as const }) : this.listPins(),
        pin: (messageId: string, guard?: () => string | null) =>
          guard?.() ? Promise.resolve({ kind: "unknown" as const }) : this.pin(messageId),
        unpin: (messageId: string, guard?: () => string | null) =>
          guard?.() ? Promise.resolve({ kind: "unknown" as const }) : this.unpin(messageId),
      },
    };
  }

  async pin(messageId: string): Promise<CardkitResult> {
    this.calls.push("pin");
    const result = this.pinResult ?? { kind: "ok" as const };
    if (result.kind === "ok") this.pinned.add(messageId);
    return result;
  }

  async unpin(messageId: string): Promise<CardkitResult> {
    this.calls.push("unpin");
    this.unpinCalls.push(messageId);
    const result = this.unpinResult ?? { kind: "ok" as const };
    if (result.kind === "ok") this.pinned.delete(messageId);
    return result;
  }

  stop() {}

  counts() {
    return { chatLimits: 0, inFlight: false };
  }
}

export function readySession(bindings: Binding[] = [{ ...binding }], appIdValue = appId): F7SessionSnapshot {
  return {
    kind: "ready",
    appId: appIdValue,
    generation: 1,
    source: { isCardGroup: async () => true, sendCard: async () => ({ kind: "sent", messageId: "x" }) },
    bindings,
  };
}

export type Harness = {
  controller: GCardsController;
  store: MemoryStore;
  sender: FakeSender;
  logs: string[];
  advance(ms: number): void;
  setSession(session: F7SessionSnapshot): void;
  session(): F7SessionSnapshot;
  restart(): GCardsController;
};

export function harness(options?: {
  seed?: Partial<PluginState>;
  registry?: GCardRegistrySnapshot;
  session?: F7SessionSnapshot;
}): Harness {
  const store = new MemoryStore(options?.seed);
  const sender = new FakeSender();
  const logs: string[] = [];
  let now = 0;
  let iso = Date.parse("2026-01-01T00:00:00.000Z");
  let counter = 0;
  let session = options?.session ?? readySession();
  const texts: GCardsTexts = {
    cardOpening: "Opening card…",
    cardOutdated: "This card is out of date.",
    cardRateLimited: "Sending too often. Try again shortly.",
    pinUncertain: "Could not confirm the pin.",
    approvalForbidden: "Only the connected person can use this card.",
  };
  function make() {
    return createGCardsController({
      store: () => store,
      registry: () => options?.registry ?? registrySnapshot,
      sender,
      readSession: () => session,
      texts: () => texts,
      clock: { now: () => new Date(iso).toISOString() },
      nowMs: () => now,
      random: () => (++counter).toString(16).padStart(32, "0"),
      log: code => { logs.push(code); },
    });
  }
  const controller = make();
  return {
    controller, store, sender, logs,
    advance(ms) {
      now += ms;
      iso += ms;
    },
    setSession(next) { session = next; },
    session: () => session,
    restart: make,
  };
}

export function buttonValue(card: object): Record<string, unknown> {
  const body = (card as { body?: { elements?: { columns?: { elements?: { behaviors?: { value?: unknown }[] }[] }[] }[] } }).body;
  for (const element of body?.elements ?? []) {
    for (const column of element.columns ?? []) {
      for (const button of column.elements ?? []) {
        const value = button.behaviors?.[0]?.value;
        if (value !== undefined) return value as Record<string, unknown>;
      }
    }
  }
  assert.fail("card has no callback button");
}

export function cardText(card: object): string {
  return JSON.stringify(card);
}
