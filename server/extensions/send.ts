import type { CardkitResult, SendResult } from "../core/types.ts";
import type { Binding } from "../../shared/state.ts";
import { logDiagnostic } from "../diag/log.ts";
import { F7_CHAT_INTERVAL_MS, F7_GLOBAL_INTERVAL_MS, type F7SessionSnapshot } from "../f7/send.ts";
import type { SharedCardBudget } from "./budget.ts";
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
  reserved?: boolean;
};

export type GCardReservation =
  | { kind: "ok"; release(): void }
  | { kind: "rate_limited"; retryAfterMs: number | null }
  | { kind: "blocked"; code: GCardSendBlocked };

export type GCardPatch = {
  appId: string;
  binding: Binding;
  messageId: string;
  card: object;
};

export type GCardSessionOps = {
  listPins(chatId: string): Promise<GCardPinList>;
  pin(messageId: string): Promise<CardkitResult>;
  unpin(messageId: string): Promise<CardkitResult>;
};

export type GCardSessionHandle =
  | { kind: "ok"; ops: GCardSessionOps }
  | { kind: "blocked"; code: GCardSendBlocked };

export interface GCardSenderDeps {
  nowMs(): number;
  readSession(): F7SessionSnapshot;
  budget?: SharedCardBudget;
}

export interface GCardSender {
  send(input: GCardNewSend): Promise<GCardSendOutcome>;
  patch(input: GCardPatch): Promise<GCardPatchOutcome>;
  reserve(input: { appId: string; binding: Binding }): GCardReservation;
  session(input: { appId: string; binding: Binding }): GCardSessionHandle;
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
    if (sameBinding(binding, expected)) {
      if (match !== null) return null;
      match = binding;
    }
  }
  return match;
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

  function internalAdmission(appId: string, chatId: string, now: number):
    { kind: "ok" } | { kind: "rate_limited"; retryAfterMs: number } | { kind: "busy" } {
    if (inFlight) return { kind: "busy" };
    prune(now);
    const globalWait = globalNextAt > now ? globalNextAt - now : 0;
    const chatNextAt = chatLimits.get(JSON.stringify([appId, chatId])) ?? -Infinity;
    const chatWait = chatNextAt > now ? chatNextAt - now : 0;
    const wait = Math.max(globalWait, chatWait);
    if (wait > 0) return { kind: "rate_limited", retryAfterMs: Math.ceil(wait) };
    globalNextAt = now + globalIntervalMs;
    chatLimits.set(JSON.stringify([appId, chatId]), now + chatIntervalMs);
    inFlight = true;
    return { kind: "ok" };
  }

  function reserve(input: { appId: string; binding: Binding }): GCardReservation {
    if (stopped) return { kind: "blocked", code: "STOPPED" };
    const checked = readySession(input);
    if (!checked.ok) return { kind: "blocked", code: checked.code };
    let now: number;
    try {
      now = readMonotonicMs();
    } catch {
      return { kind: "blocked", code: "STOPPED" };
    }
    if (deps.budget) {
      const admitted = deps.budget.admit(input.appId, checked.binding.chatId, now,
        { globalMs: globalIntervalMs, chatMs: chatIntervalMs });
      if (admitted.kind === "busy") return { kind: "rate_limited", retryAfterMs: null };
      if (admitted.kind === "rate_limited") {
        return { kind: "rate_limited", retryAfterMs: admitted.retryAfterMs };
      }
      let released = false;
      return {
        kind: "ok",
        release() {
          if (released) return;
          released = true;
          deps.budget!.release(input.appId);
        },
      };
    }
    const admitted = internalAdmission(input.appId, checked.binding.chatId, now);
    if (admitted.kind === "busy") return { kind: "rate_limited", retryAfterMs: null };
    if (admitted.kind === "rate_limited") return admitted;
    let released = false;
    return {
      kind: "ok",
      release() {
        if (released) return;
        released = true;
        inFlight = false;
      },
    };
  }

  async function send(input: GCardNewSend): Promise<GCardSendOutcome> {
    if (stopped) return { kind: "blocked", code: "STOPPED" };
    const checked = readySession(input);
    if (!checked.ok) return { kind: "blocked", code: checked.code };
    const session = checked.session;
    const binding = checked.binding;
    const reserved = input.reserved === true;

    let now: number;
    try {
      now = readMonotonicMs();
    } catch {
      return { kind: "unknown" };
    }
    if (!reserved) {
      if (deps.budget) {
        const admitted = deps.budget.admit(input.appId, binding.chatId, now,
          { globalMs: globalIntervalMs, chatMs: chatIntervalMs });
        if (admitted.kind === "busy") return { kind: "rate_limited", retryAfterMs: null };
        if (admitted.kind === "rate_limited") {
          return { kind: "rate_limited", retryAfterMs: admitted.retryAfterMs };
        }
      } else {
        const admitted = internalAdmission(input.appId, binding.chatId, now);
        if (admitted.kind === "busy") return { kind: "rate_limited", retryAfterMs: null };
        if (admitted.kind === "rate_limited") {
          return { kind: "rate_limited", retryAfterMs: admitted.retryAfterMs };
        }
      }
    }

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
      if (deps.budget) deps.budget.release(input.appId);
      else inFlight = false;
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

  function session(input: { appId: string; binding: Binding }): GCardSessionHandle {
    if (stopped) return { kind: "blocked", code: "STOPPED" };
    const checked = readySession(input);
    if (!checked.ok) return { kind: "blocked", code: checked.code };
    const pinned = checked.session;
    const binding = checked.binding;
    if (!isGCardChannelPort(pinned.source)) return { kind: "blocked", code: "F7_CARD_UNAVAILABLE" };
    const source = pinned.source;
    const check = (): GCardSendBlocked | null => {
      if (stopped) return "STOPPED";
      let current: F7SessionSnapshot;
      try {
        current = deps.readSession();
      } catch {
        return "STOPPED";
      }
      if (current.kind !== "ready") return blockedFromSession(current);
      if (current.appId !== input.appId || current.generation !== pinned.generation ||
          current.source !== pinned.source) return "STOPPED";
      const currentBinding = findExactBinding(current.bindings, input.binding);
      return currentBinding && sameBinding(currentBinding, binding) ? null : "F7_CARD_UNAVAILABLE";
    };
    return {
      kind: "ok",
      ops: {
        async listPins(chatId) {
          if (check()) return { kind: "unknown" };
          const result = await source.listPins(chatId);
          return check() ? { kind: "unknown" } : result;
        },
        async pin(messageId) {
          if (check()) return { kind: "unknown" };
          const result = await source.pinMessage(messageId);
          return check() ? { kind: "unknown" } : result;
        },
        async unpin(messageId) {
          if (check()) return { kind: "unknown" };
          const result = await source.unpinMessage(messageId);
          return check() ? { kind: "unknown" } : result;
        },
      },
    };
  }

  async function listPins(chatId: string): Promise<GCardPinList> {
    if (stopped) return { kind: "unknown" };
    let current: F7SessionSnapshot;
    try {
      current = deps.readSession();
    } catch {
      return { kind: "unknown" };
    }
    if (current.kind !== "ready" || !isGCardChannelPort(current.source)) return { kind: "unknown" };
    try {
      return await current.source.listPins(chatId);
    } catch {
      return { kind: "unknown" };
    }
  }

  async function pin(messageId: string): Promise<CardkitResult> {
    if (stopped) return { kind: "unknown" };
    let current: F7SessionSnapshot;
    try {
      current = deps.readSession();
    } catch {
      return { kind: "unknown" };
    }
    if (current.kind !== "ready" || !isGCardChannelPort(current.source)) return { kind: "unknown" };
    try {
      return await current.source.pinMessage(messageId);
    } catch {
      return { kind: "unknown" };
    }
  }

  async function unpin(messageId: string): Promise<CardkitResult> {
    if (stopped) return { kind: "unknown" };
    let current: F7SessionSnapshot;
    try {
      current = deps.readSession();
    } catch {
      return { kind: "unknown" };
    }
    if (current.kind !== "ready" || !isGCardChannelPort(current.source)) return { kind: "unknown" };
    try {
      return await current.source.unpinMessage(messageId);
    } catch {
      return { kind: "unknown" };
    }
  }

  function stop() {
    stopped = true;
  }

  return {
    send, patch, reserve, session, listPins, pin, unpin, stop,
    counts: () => ({ chatLimits: chatLimits.size, inFlight }),
  };
}

/** Sends and updates G4 cards with the same fixed admission, group check and session guards as F7. */
export function createGCardSender(deps: GCardSenderDeps): GCardSender {
  return createSenderInternal(deps, F7_GLOBAL_INTERVAL_MS, F7_CHAT_INTERVAL_MS);
}
