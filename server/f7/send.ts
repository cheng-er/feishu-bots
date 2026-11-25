import { createHash } from "node:crypto";
import {
  F7_CARD_MAX_BYTES,
  F7SendInputSchema,
  validateSendAgainstTemplate,
  type CardTemplateRegistryV1,
  type CardTemplateV1,
  type F7FailureCode,
  type F7SendInput,
  type F7SendOutput,
} from "../../shared/f7-cards.ts";
import type { Binding } from "../../shared/state.ts";
import type { F7ChannelPort, RenderExtensionCard, SendResult } from "../core/types.ts";
import { logDiagnostic } from "../diag/log.ts";

export const F7_GLOBAL_INTERVAL_MS = 10_000;
export const F7_CHAT_INTERVAL_MS = 60_000;
export const F7_RESULT_TTL_MS = 600_000;
export const F7_MAX_RESULTS = 64;

export type F7Clock = { now(): number | string };

export type F7SessionReady = {
  kind: "ready";
  appId: string;
  generation: number;
  source: F7ChannelPort;
  bindings: readonly Binding[];
};

export type F7SessionSnapshot =
  | { kind: "stopped" }
  | { kind: "not_configured" }
  | { kind: "unavailable" }
  | F7SessionReady;

export type F7SendCall = {
  agentId: string;
  input: F7SendInput;
  signal?: AbortSignal;
};

export type F7SendLimits = {
  globalIntervalMs?: number;
  chatIntervalMs?: number;
  resultTtlMs?: number;
  maxResults?: number;
};

export interface F7SendControllerDeps {
  clock: F7Clock;
  getRegistry(): CardTemplateRegistryV1;
  readSession(): F7SessionSnapshot;
  renderCard: RenderExtensionCard;
  limits?: F7SendLimits;
}

export interface F7SendController {
  send(call: F7SendCall): Promise<F7SendOutput>;
  stop(): void;
  counts(): { settled: number; chatLimits: number; inFlight: boolean };
}

type SettledOutcome =
  | { kind: "sent" }
  | { kind: "rejected" }
  | { kind: "rate_limited"; retryAtMs: number | null }
  | { kind: "uncertain" };

type SettledEntry = {
  fingerprint: string;
  expiresAt: number;
  outcome: SettledOutcome;
};

type InFlightEntry = {
  keyHash: string;
  fingerprint: string;
};

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function nowMs(clock: F7Clock): number {
  const raw = clock.now();
  const ms = typeof raw === "number" ? raw : Date.parse(raw);
  if (!Number.isFinite(ms)) throw new Error("Invalid clock time");
  return ms;
}

function safeNowMs(clock: F7Clock, fallback: number): number {
  try {
    return nowMs(clock);
  } catch {
    return fallback;
  }
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      sorted[key] = canonicalize(record[key]);
    }
    return sorted;
  }
  return value;
}

function findExactBinding(bindings: readonly Binding[], expected: CardTemplateV1["binding"]): Binding | null {
  let match: Binding | null = null;
  for (const binding of bindings) {
    if (
      binding.agentId === expected.agentId &&
      binding.chatId === expected.chatId &&
      binding.boundAt === expected.boundAt
    ) {
      if (match !== null) return null;
      match = binding;
    }
  }
  return match;
}

function sameFullBinding(a: Binding, b: Binding): boolean {
  return (
    a.agentId === b.agentId &&
    a.chatId === b.chatId &&
    a.boundAt === b.boundAt &&
    a.ownerOpenId === b.ownerOpenId
  );
}

/** Computes the scoped Feishu idempotency UUID for an F7 extension card send. */
export function f7MessageUuid(appId: string, agentId: string, cardId: string, requestId: string): string {
  return "f7:" + sha256(JSON.stringify([appId, agentId, cardId, requestId])).slice(0, 40);
}

/** Creates the isolated in-memory send controller enforcing F7 admission, group checks, dedupe, and rate limits. */
export function createF7SendController(deps: F7SendControllerDeps): F7SendController {
  const globalIntervalMs = deps.limits?.globalIntervalMs ?? F7_GLOBAL_INTERVAL_MS;
  const chatIntervalMs = deps.limits?.chatIntervalMs ?? F7_CHAT_INTERVAL_MS;
  const resultTtlMs = deps.limits?.resultTtlMs ?? F7_RESULT_TTL_MS;
  const maxResults = deps.limits?.maxResults ?? F7_MAX_RESULTS;

  let stopped = false;
  let globalNextAt = -Infinity;
  let inFlight: InFlightEntry | null = null;
  const chatLimits = new Map<string, number>();
  const settled = new Map<string, SettledEntry>();

  function fail(code: F7FailureCode, retryAfterMs: number | null = null): F7SendOutput {
    logDiagnostic(code, { op: "f7.send" });
    return { ok: false, code, retryAfterMs };
  }

  function prune(now: number) {
    for (const [key, entry] of settled) {
      if (entry.expiresAt <= now) settled.delete(key);
    }
    for (const [key, expiresAt] of chatLimits) {
      if (expiresAt <= now) chatLimits.delete(key);
    }
  }

  function replayCached(entry: SettledEntry, now: number): F7SendOutput {
    switch (entry.outcome.kind) {
      case "sent":
        return { ok: true };
      case "rejected":
        return fail("FEISHU_REJECTED");
      case "rate_limited": {
        const retryAfterMs =
          entry.outcome.retryAtMs === null
            ? null
            : Math.max(0, Math.ceil(entry.outcome.retryAtMs - now));
        return fail("FEISHU_RATE_LIMIT", retryAfterMs);
      }
      case "uncertain":
        return fail("SEND_UNCERTAIN");
    }
  }

  async function send(call: F7SendCall): Promise<F7SendOutput> {
    if (stopped || call.signal?.aborted) return fail("STOPPED");

    const parsed = F7SendInputSchema.safeParse(call.input);
    if (!parsed.success) return fail("F7_INVALID_DATA");
    const validInput = parsed.data;

    try {
      const session = deps.readSession();
      if (session.kind === "stopped") return fail("STOPPED");

      const template = deps.getRegistry().cards.find(card => card.id === validInput.cardId);
      if (!template || template.binding.agentId !== call.agentId) return fail("F7_CARD_UNAVAILABLE");

      if (session.kind === "not_configured") return fail("NOT_CONFIGURED");
      if (session.kind === "unavailable") return fail("FEISHU_UNAVAILABLE");
      if (template.appId !== session.appId) return fail("F7_CARD_UNAVAILABLE");

      const matchedBinding = findExactBinding(session.bindings, template.binding);
      if (!matchedBinding) return fail("F7_CARD_UNAVAILABLE");

      // Snapshot all 4 binding fields so in-place mutation during async lookup is detected.
      const bindingSnapshot: Binding = {
        agentId: matchedBinding.agentId,
        chatId: matchedBinding.chatId,
        boundAt: matchedBinding.boundAt,
        ownerOpenId: matchedBinding.ownerOpenId,
      };

      const matchedTemplate = validateSendAgainstTemplate(template, validInput);
      if (!matchedTemplate.ok) return fail("F7_INVALID_DATA");

      const canonicalSections = template.sections.map(section => {
        const supplied = validInput.sections.find(entry => entry.key === section.key)!;
        return { key: section.key, items: [...supplied.items] };
      });
      const canonicalInput: F7SendInput = {
        cardId: validInput.cardId,
        requestId: validInput.requestId,
        sections: canonicalSections,
      };

      const rendered = deps.renderCard(template, canonicalInput);
      if (!rendered.ok) return fail("F7_INVALID_DATA");

      const serializedCard = JSON.stringify(rendered.card);
      if (typeof serializedCard !== "string" || Buffer.byteLength(serializedCard, "utf8") > F7_CARD_MAX_BYTES) {
        return fail("F7_INVALID_DATA");
      }

      const keyHash = sha256(JSON.stringify([session.appId, call.agentId, template.id, validInput.requestId]));
      const messageUuid = "f7:" + keyHash.slice(0, 40);
      const canonicalCardJson = JSON.stringify(canonicalize(JSON.parse(serializedCard)));
      const fingerprint = sha256(JSON.stringify([
        bindingSnapshot.agentId,
        bindingSnapshot.chatId,
        bindingSnapshot.boundAt,
        bindingSnapshot.ownerOpenId,
        canonicalSections,
        canonicalCardJson,
      ]));

      const now = nowMs(deps.clock);
      prune(now);

      const cached = settled.get(keyHash);
      if (cached) {
        if (cached.fingerprint !== fingerprint) return fail("F7_REQUEST_CONFLICT");
        return replayCached(cached, now);
      }

      if (inFlight !== null) {
        if (inFlight.keyHash === keyHash && inFlight.fingerprint !== fingerprint) return fail("F7_REQUEST_CONFLICT");
        return fail("F7_BUSY");
      }

      if (settled.size >= maxResults) return fail("F7_BUSY");

      const chatLimitKey = JSON.stringify([session.appId, bindingSnapshot.chatId]);
      const globalWait = globalNextAt > now ? globalNextAt - now : 0;
      const chatNextAt = chatLimits.get(chatLimitKey) ?? -Infinity;
      const chatWait = chatNextAt > now ? chatNextAt - now : 0;
      const waitMs = Math.max(globalWait, chatWait);
      if (waitMs > 0) return fail("FEISHU_RATE_LIMIT", Math.ceil(waitMs));

      inFlight = { keyHash, fingerprint };
      globalNextAt = now + globalIntervalMs;
      chatLimits.set(chatLimitKey, now + chatIntervalMs);

      try {
        let isGroup = false;
        try {
          isGroup = await session.source.isCardGroup(bindingSnapshot.chatId);
        } catch {
          isGroup = false;
        }

        // Synchronous guard through POST invocation: zero awaits permitted below before sendCard.
        if (stopped || call.signal?.aborted) return fail("STOPPED");
        const current = deps.readSession();
        if (current.kind === "stopped") return fail("STOPPED");
        if (current.kind === "not_configured") return fail("NOT_CONFIGURED");
        if (current.kind === "unavailable") return fail("FEISHU_UNAVAILABLE");
        if (current.appId !== session.appId) return fail("F7_CARD_UNAVAILABLE");
        if (current.generation !== session.generation || current.source !== session.source) return fail("STOPPED");

        const currentCard = deps.getRegistry().cards.find(card => card.id === template.id);
        if (
          !currentCard ||
          currentCard.appId !== session.appId ||
          currentCard.binding.agentId !== call.agentId ||
          currentCard.binding.chatId !== bindingSnapshot.chatId ||
          currentCard.binding.boundAt !== bindingSnapshot.boundAt
        ) {
          return fail("F7_CARD_UNAVAILABLE");
        }
        const currentBinding = findExactBinding(current.bindings, currentCard.binding);
        if (!currentBinding || !sameFullBinding(currentBinding, bindingSnapshot)) {
          return fail("F7_CARD_UNAVAILABLE");
        }
        if (!isGroup) return fail("F7_GROUP_UNVERIFIED");

        let sendResult: SendResult;
        try {
          sendResult = await current.source.sendCard(bindingSnapshot.chatId, rendered.card, messageUuid);
        } catch {
          sendResult = { kind: "unknown" };
        }

        const settledAt = safeNowMs(deps.clock, now);
        prune(settledAt);

        let afterPost: F7SessionSnapshot | null = null;
        try {
          afterPost = deps.readSession();
        } catch {
          afterPost = null;
        }
        const invalidated =
          stopped ||
          Boolean(call.signal?.aborted) ||
          afterPost === null ||
          afterPost.kind !== "ready" ||
          afterPost.appId !== session.appId ||
          afterPost.generation !== session.generation ||
          afterPost.source !== session.source;

        if (invalidated) {
          settled.set(keyHash, {
            fingerprint,
            expiresAt: settledAt + resultTtlMs,
            outcome: { kind: "uncertain" },
          });
          return fail("SEND_UNCERTAIN");
        }

        if (sendResult.kind === "sent" && typeof sendResult.messageId === "string" && sendResult.messageId.length > 0) {
          settled.set(keyHash, {
            fingerprint,
            expiresAt: settledAt + resultTtlMs,
            outcome: { kind: "sent" },
          });
          return { ok: true };
        }

        if (sendResult.kind === "rejected") {
          settled.set(keyHash, {
            fingerprint,
            expiresAt: settledAt + resultTtlMs,
            outcome: { kind: "rejected" },
          });
          return fail("FEISHU_REJECTED");
        }

        if (sendResult.kind === "rate_limited") {
          const retryAfterMs =
            sendResult.retryAfterMs !== null && Number.isFinite(sendResult.retryAfterMs)
              ? Math.max(0, Math.ceil(sendResult.retryAfterMs))
              : null;
          settled.set(keyHash, {
            fingerprint,
            expiresAt: settledAt + resultTtlMs,
            outcome: {
              kind: "rate_limited",
              retryAtMs: retryAfterMs === null ? null : settledAt + retryAfterMs,
            },
          });
          return fail("FEISHU_RATE_LIMIT", retryAfterMs);
        }

        settled.set(keyHash, {
          fingerprint,
          expiresAt: settledAt + resultTtlMs,
          outcome: { kind: "uncertain" },
        });
        return fail("SEND_UNCERTAIN");
      } finally {
        inFlight = null;
      }
    } catch {
      return fail("INTERNAL");
    }
  }

  function stop() {
    stopped = true;
  }

  function counts() {
    return {
      settled: settled.size,
      chatLimits: chatLimits.size,
      inFlight: inFlight !== null,
    };
  }

  return { send, stop, counts };
}
