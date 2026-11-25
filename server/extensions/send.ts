import type { CardkitResult, SendResult } from "../core/types.ts";
import type { Binding } from "../../shared/state.ts";
import { logDiagnostic } from "../diag/log.ts";
import { F7_CHAT_INTERVAL_MS, F7_GLOBAL_INTERVAL_MS, type F7SessionSnapshot } from "../f7/send.ts";
import {
  isGCardChannelPort,
  isGuardedGCardChannel,
  type GCardPinList,
} from "./port.ts";

export type GCardSendBlocked =
  | "STOPPED"
  | "NOT_CONFIGURED"
  | "FEISHU_UNAVAILABLE"
  | "F7_CARD_UNAVAILABLE"
  | "F7_GROUP_UNVERIFIED"
  | "G_NOT_AUTHORIZED";

export type GCardSendOutcome =
  | { kind: "sent"; messageId: string }
  | { kind: "rate_limited"; retryAfterMs: number | null }
  | { kind: "rejected"; code: string }
  | { kind: "unknown" }
  | { kind: "blocked"; code: GCardSendBlocked };

export type GCardPatchOutcome = SendResult | { kind: "blocked"; code: GCardSendBlocked };

export type GCardNewSend = {
  appId: string;
  binding: Binding;
  card: object;
  uuid: string;
};

export type GCardPatch = {
  appId: string;
  binding: Binding;
  messageId: string;
  card: object;
};

export interface GCardSenderDeps {
  nowMs(): number;
  readSession(): F7SessionSnapshot;
}

export interface GCardSender {
  send(input: GCardNewSend): Promise<GCardSendOutcome>;
  patch(input: GCardPatch): Promise<GCardPatchOutcome>;
  listPins(chatId: string): Promise<GCardPinList>;
  pin(messageId: string): Promise<CardkitResult>;
  unpin(messageId: string): Promise<CardkitResult>;
  stop(): void;
  counts(): { chatLimits: number; inFlight: boolean };
}

function blockedFromSession(session: Exclude<F7SessionSnapshot, { kind: "ready" }>): GCardSendBlocked {
  switch (session.kind) {
    case "stopped": return "STOPPED";
    case "not_configured": return "NOT_CONFIGURED";
    case "unavailable": return "FEISHU_UNAVAILABLE";
  }
}

function sameBinding(a: Binding, b: Binding): boolean {
  return a.agentId === b.agentId && a.chatId === b.chatId && a.boundAt === b.boundAt && a.ownerOpenId === b.ownerOpenId;
}

function findExactBinding(bindings: readonly Binding[], expected: Binding): Binding | null {
  let match: Binding | null = null;
  for (const binding of bindings) {
    if (binding.agentId === expected.agentId && binding.chatId === expected.chatId &&
        binding.boundAt === expected.boundAt && binding.ownerOpenId === expected.ownerOpenId) {
      if (match !== null) return null;
      match = binding;
    }
  }
  return match;
}

function sanitizeInterval(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error("Invalid G4 interval");
  }
  return value;
}

function sanitizeRetryMs(value: number | null): number | null {
  if (value !== null && Number.isFinite(value)) return Math.max(0, Math.ceil(value));
  return null;
}

function createSenderInternal(
  deps: GCardSenderDeps,
  globalIntervalMs: number,
  chatIntervalMs: number,
): GCardSender {
  let stopped = false;
  let lastNowMs = -Infinity;
  let globalNextAt = -Infinity;
  let inFlight = false;
  const chatLimits = new Map<string, number>();

  function readMonotonicMs(): number {
    const raw = deps.nowMs();
    if (typeof raw !== "number" || !Number.isFinite(raw)) throw new Error("Invalid monotonic clock time");
    const effective = raw < lastNowMs ? lastNowMs : raw;
    lastNowMs = effective;
    return effective;
  }

  function prune(now: number) {
    for (const [key, expiresAt] of chatLimits) {
      if (expiresAt <= now) chatLimits.delete(key);
    }
  }

  function readySession(input: { appId: string; binding: Binding }):
    { ok: true; session: Extract<F7SessionSnapshot, { kind: "ready" }>; binding: Binding } |
    { ok: false; code: GCardSendBlocked } {
    let session: F7SessionSnapshot;
    try {
      session = deps.readSession();
    } catch {
      return { ok: false, code: "STOPPED" };
    }
    if (session.kind !== "ready") return { ok: false, code: blockedFromSession(session) };
    if (session.appId !== input.appId) return { ok: false, code: "F7_CARD_UNAVAILABLE" };
    const binding = findExactBinding(session.bindings, input.binding);
    if (!binding || !sameBinding(binding, input.binding)) return { ok: false, code: "F7_CARD_UNAVAILABLE" };
    return { ok: true, session, binding };
  }

  async function send(input: GCardNewSend): Promise<GCardSendOutcome> {
    if (stopped) return { kind: "blocked", code: "STOPPED" };
    const checked = readySession(input);
    if (!checked.ok) return { kind: "blocked", code: checked.code };
    if (inFlight) return { kind: "rate_limited", retryAfterMs: null };
    const session = checked.session;
    const binding = checked.binding;

    let now: number;
    try {
      now = readMonotonicMs();
    } catch {
      return { kind: "unknown" };
    }
    prune(now);
    const chatKey = JSON.stringify([input.appId, binding.chatId]);
    const globalWait = globalNextAt > now ? globalNextAt - now : 0;
    const chatNextAt = chatLimits.get(chatKey) ?? -Infinity;
    const chatWait = chatNextAt > now ? chatNextAt - now : 0;
    const waitMs = Math.max(globalWait, chatWait);
    if (waitMs > 0) return { kind: "rate_limited", retryAfterMs: Math.ceil(waitMs) };

    globalNextAt = now + globalIntervalMs;
    chatLimits.set(chatKey, now + chatIntervalMs);
    inFlight = true;

    const validates = (): GCardSendBlocked | null => {
      if (stopped) return "STOPPED";
      let current: F7SessionSnapshot;
      try {
        current = deps.readSession();
      } catch {
        return "STOPPED";
      }
      if (current.kind !== "ready") return blockedFromSession(current);
      if (current.appId !== input.appId) return "F7_CARD_UNAVAILABLE";
      if (current.generation !== session.generation || current.source !== session.source) return "STOPPED";
      const currentBinding = findExactBinding(current.bindings, input.binding);
      return currentBinding && sameBinding(currentBinding, binding) ? null : "F7_CARD_UNAVAILABLE";
    };
    try {
      let isGroup = false;
      try {
        isGroup = await session.source.isCardGroup(binding.chatId);
      } catch {
        isGroup = false;
      }
      const preFailure = validates();
      if (preFailure !== null) return { kind: "blocked", code: preFailure };
      if (!isGroup) return { kind: "blocked", code: "F7_GROUP_UNVERIFIED" };

      let result: SendResult;
      if (isGuardedGCardChannel(session.source)) {
        let guardFailure: GCardSendBlocked | null = null;
        const wire = await session.source.sendF7Card(binding.chatId, input.card, input.uuid, () => {
          guardFailure = validates();
          return guardFailure === null;
        });
        if (wire.kind === "cancelled_before_post") {
          return { kind: "blocked", code: guardFailure ?? "STOPPED" };
        }
        if (wire.kind === "not_dispatched") {
          if (wire.result.kind === "rate_limited") {
            return { kind: "rate_limited", retryAfterMs: sanitizeRetryMs(wire.result.retryAfterMs) };
          }
          if (wire.result.kind === "rejected") return { kind: "rejected", code: wire.result.code };
          return { kind: "unknown" };
        }
        result = wire.result;
      } else {
        try {
          result = await session.source.sendCard(binding.chatId, input.card, input.uuid);
        } catch {
          result = { kind: "unknown" };
        }
      }

      let after: F7SessionSnapshot | null = null;
      try {
        after = deps.readSession();
      } catch {
        after = null;
      }
      const invalidated = stopped || after === null || after.kind !== "ready" ||
        after.appId !== input.appId || after.generation !== session.generation || after.source !== session.source;
      if (invalidated) return { kind: "unknown" };

      if (result.kind === "sent" && typeof result.messageId === "string" && result.messageId.length > 0) {
        return { kind: "sent", messageId: result.messageId };
      }
      if (result.kind === "rejected") return { kind: "rejected", code: result.code };
      if (result.kind === "rate_limited") {
        return { kind: "rate_limited", retryAfterMs: sanitizeRetryMs(result.retryAfterMs) };
      }
      return { kind: "unknown" };
    } catch {
      return { kind: "unknown" };
    } finally {
      inFlight = false;
    }
  }

  async function patch(input: GCardPatch): Promise<GCardPatchOutcome> {
    if (stopped) return { kind: "blocked", code: "STOPPED" };
    const checked = readySession(input);
    if (!checked.ok) return { kind: "blocked", code: checked.code };
    const source = checked.session.source;
    if (!isGCardChannelPort(source)) return { kind: "blocked", code: "F7_CARD_UNAVAILABLE" };
    try {
      return await source.patchCard(input.messageId, input.card);
    } catch {
      return { kind: "unknown" };
    }
  }

  async function listPins(chatId: string): Promise<GCardPinList> {
    if (stopped) return { kind: "unknown" };
    let session: F7SessionSnapshot;
    try {
      session = deps.readSession();
    } catch {
      return { kind: "unknown" };
    }
    if (session.kind !== "ready" || !isGCardChannelPort(session.source)) return { kind: "unknown" };
    try {
      return await session.source.listPins(chatId);
    } catch {
      return { kind: "unknown" };
    }
  }

  async function pin(messageId: string): Promise<CardkitResult> {
    if (stopped) return { kind: "unknown" };
    let session: F7SessionSnapshot;
    try {
      session = deps.readSession();
    } catch {
      return { kind: "unknown" };
    }
    if (session.kind !== "ready" || !isGCardChannelPort(session.source)) return { kind: "unknown" };
    try {
      return await session.source.pinMessage(messageId);
    } catch {
      return { kind: "unknown" };
    }
  }

  async function unpin(messageId: string): Promise<CardkitResult> {
    if (stopped) return { kind: "unknown" };
    let session: F7SessionSnapshot;
    try {
      session = deps.readSession();
    } catch {
      return { kind: "unknown" };
    }
    if (session.kind !== "ready" || !isGCardChannelPort(session.source)) return { kind: "unknown" };
    try {
      return await session.source.unpinMessage(messageId);
    } catch {
      return { kind: "unknown" };
    }
  }

  function stop() {
    stopped = true;
  }

  return {
    send, patch, listPins, pin, unpin, stop,
    counts: () => ({ chatLimits: chatLimits.size, inFlight }),
  };
}

/** Sends and updates G4 cards with the same fixed admission, group check and session guards as F7. */
export function createGCardSender(deps: GCardSenderDeps): GCardSender {
  return createSenderInternal(deps, F7_GLOBAL_INTERVAL_MS, F7_CHAT_INTERVAL_MS);
}

/** Test-only constructor allowing shorter intervals while keeping the production guards. */
export function createGCardSenderForTest(
  deps: GCardSenderDeps,
  intervals?: { globalIntervalMs?: number; chatIntervalMs?: number },
): GCardSender {
  return createSenderInternal(
    deps,
    sanitizeInterval(intervals?.globalIntervalMs, F7_GLOBAL_INTERVAL_MS),
    sanitizeInterval(intervals?.chatIntervalMs, F7_CHAT_INTERVAL_MS),
  );
}

export function logGCardSend(code: "F7_CARD_UNAVAILABLE" | "F7_GROUP_UNVERIFIED" | "FEISHU_RATE_LIMIT") {
  logDiagnostic(code, { operation: "g4.send" });
}
