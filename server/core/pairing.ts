import { UserFacingError } from "./errors.ts";
import { BINDING_LIMIT, bindingSlotsUsed, hasGroupCreationReservation, inFlightGroupCreationForApp } from "./group-create.ts";
import type { Binding, Pairing, PairLock, PluginState } from "../../shared/state.ts";
import type { Mention, NormalizedMessage } from "./types.ts";

export const PAIR_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
export const PAIR_TTL_MS = 600_000;
export const PAIR_WINDOW_MS = 600_000;
export const PAIR_LOCK_MS = 600_000;
export const PAIR_MAX_FAILURES = 5;
export const HINT_INTERVAL_MS = 600_000;

function timestamp(value: string): number {
  const time = Date.parse(value);
  if (!Number.isFinite(time)) throw new Error("INVALID_TIME");
  return time;
}

export function isPairCode(raw: string): boolean {
  return raw.length === 8 && [...raw].every(char => PAIR_CODE_ALPHABET.includes(char))
    && /[2-9]/.test(raw) && /[A-Z]/.test(raw);
}

export function formatPairCode(raw: string): string {
  if (!isPairCode(raw)) throw new Error("INVALID_PAIR_CODE");
  return raw.slice(0, 4) + "-" + raw.slice(4);
}

export function pairCandidate(text: string): string | null {
  let raw = text.normalize("NFKC").replace(/[\u200B-\u200D\u2060\uFEFF]/g, "")
    .replace(/[\u2010-\u2015\u2212\u30FC\uFE58\uFE63]/g, "-").replace(/\s/g, "").toUpperCase();
  if (raw.length === 9 && raw[4] === "-") raw = raw.slice(0, 4) + raw.slice(5);
  return isPairCode(raw) ? raw : null;
}

export function prunePairing(state: PluginState, now: string): PluginState {
  const time = timestamp(now);
  const pairings = state.pairings.filter(p => timestamp(p.expiresAt) > time);
  const pairLocks = state.pairLocks.map(lock => ({
    chatId: lock.chatId,
    failures: lock.failures.filter(at => timestamp(at) > time - PAIR_WINDOW_MS),
    lockedUntil: lock.lockedUntil !== null && timestamp(lock.lockedUntil) > time ? lock.lockedUntil : null,
  })).filter(lock => lock.failures.length > 0 || lock.lockedUntil !== null);
  return { ...state, pairings, pairLocks };
}

export function addPairing(state: PluginState, input: Pick<Pairing, "agentId" | "codeHash">, now: string): PluginState {
  if (hasGroupCreationReservation(state, input.agentId)) throw new UserFacingError("F6_ACTIVE");
  const next = prunePairing(state, now);
  const pairings = next.pairings.filter(p => p.agentId !== input.agentId);
  if (pairings.some(p => p.codeHash === input.codeHash)) throw new Error("DUPLICATE_CODE");
  if (pairings.length >= 50) throw new UserFacingError("PAIRING_LIMIT");
  const expiresAt = new Date(timestamp(now) + PAIR_TTL_MS).toISOString();
  return { ...next, pairings: [...pairings, { agentId: input.agentId, codeHash: input.codeHash, createdAt: now, expiresAt }] };
}

export function cancelPairing(state: PluginState, agentId: string, now: string): { state: PluginState; removed: boolean } {
  const next = prunePairing(state, now);
  const pairings = next.pairings.filter(p => p.agentId !== agentId);
  return { state: { ...next, pairings }, removed: pairings.length !== next.pairings.length };
}

export function removeBinding(state: PluginState, chatId: string): { state: PluginState; removed: Binding | null } {
  const removed = state.bindings.find(b => b.chatId === chatId) ?? null;
  return { state: { ...state, bindings: state.bindings.filter(b => b.chatId !== chatId) }, removed };
}

export type PairInput = Pick<NormalizedMessage, "chatId" | "senderOpenId" | "senderType"> & { candidateHash: string | null };
export type Outcome = { kind: "pass" }
  | { kind: "rejected"; reason: "LOCKED" | "CHAT_TAKEN" | "BINDING_LIMIT" | "LOCKED_NOW" | "INVALID" | "F6_ACTIVE" }
  | { kind: "paired"; agentId: string; chatId: string; previous: Binding | null };

// Select among the existing entries so the newly attempted chat retains its first failure.
function evictionChat(locks: PairLock[]): string {
  const unlocked = locks.filter(lock => lock.lockedUntil === null);
  const candidates = unlocked.length ? unlocked : locks;
  const activity = (lock: PairLock) => lock.lockedUntil === null
    ? Math.max(...lock.failures.map(timestamp)) : timestamp(lock.lockedUntil);
  return candidates.reduce((oldest, lock) => activity(lock) < activity(oldest) ? lock : oldest).chatId;
}

export function attemptPairing(state: PluginState, input: PairInput, now: string): { state: PluginState; outcome: Outcome } {
  const { chatId, senderOpenId, senderType, candidateHash } = input;
  if (senderType !== "user" || candidateHash === null) return { state, outcome: { kind: "pass" } };
  if (state.f6AppId !== null && inFlightGroupCreationForApp(state, state.f6AppId)?.chatId === chatId) {
    return { state, outcome: { kind: "rejected", reason: "F6_ACTIVE" } };
  }

  const next = prunePairing(state, now);
  const match = next.pairings.find(p => p.codeHash === candidateHash);
  if (match && hasGroupCreationReservation(state, match.agentId)) {
    return { state, outcome: { kind: "rejected", reason: "F6_ACTIVE" } };
  }
  const binding = next.bindings.find(b => b.chatId === chatId);
  const isOwner = binding?.ownerOpenId === senderOpenId;
  const lock = next.pairLocks.find(entry => entry.chatId === chatId);
  if (lock && lock.lockedUntil !== null) {
    return { state: next, outcome: isOwner ? { kind: "pass" } : { kind: "rejected", reason: "LOCKED" } };
  }

  if (match) {
    const { agentId } = match;
    if (binding && binding.agentId !== agentId) return { state: next, outcome: { kind: "rejected", reason: "CHAT_TAKEN" } };
    const previous = next.bindings.find(b => b.agentId === agentId) ?? null;
    if (!previous && !binding && bindingSlotsUsed(next) >= BINDING_LIMIT) {
      return { state: next, outcome: { kind: "rejected", reason: "BINDING_LIMIT" } };
    }
    const bindings = next.bindings.filter(b => b.agentId !== agentId && b.chatId !== chatId);
    bindings.push({ agentId, chatId, ownerOpenId: senderOpenId, boundAt: now });
    return {
      state: { ...next, bindings, pairings: next.pairings.filter(p => p !== match),
        pairLocks: next.pairLocks.filter(entry => entry.chatId !== chatId) },
      outcome: { kind: "paired", agentId, chatId, previous },
    };
  }
  if (isOwner) return { state: next, outcome: { kind: "pass" } };

  const failures = [...(lock?.failures ?? []), now];
  const locked = failures.length >= PAIR_MAX_FAILURES;
  const replaced = !lock && next.pairLocks.length === 500 ? evictionChat(next.pairLocks) : chatId;
  const pairLocks = next.pairLocks.filter(entry => entry.chatId !== replaced);
  pairLocks.push({ chatId, failures: locked ? [] : failures,
    lockedUntil: locked ? new Date(timestamp(now) + PAIR_LOCK_MS).toISOString() : null });
  return { state: { ...next, pairLocks }, outcome: { kind: "rejected", reason: locked ? "LOCKED_NOW" : "INVALID" } };
}

export function mentionsBot(mentions: Mention[], botOpenId: string | null): boolean {
  return mentions.some(m => botOpenId === null ? m.mentionedType === "bot" : m.openId === botOpenId);
}

export function wantsUnboundHint(message: NormalizedMessage, botOpenId: string | null): boolean {
  return message.senderType === "user" && (message.chatType === "p2p" || mentionsBot(message.mentions, botOpenId));
}

export function pairingsView(state: PluginState, now: string): Pick<Pairing, "agentId" | "expiresAt">[] {
  const time = timestamp(now);
  return state.pairings.filter(p => timestamp(p.expiresAt) > time)
    .map(({ agentId, expiresAt }) => ({ agentId, expiresAt }))
    .sort((a, b) => timestamp(a.expiresAt) - timestamp(b.expiresAt));
}
