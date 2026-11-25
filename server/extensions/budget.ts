export type CardBudgetIntervals = { globalMs: number; chatMs: number };

export type CardBudgetAdmission =
  | { kind: "ok" }
  | { kind: "busy" }
  | { kind: "rate_limited"; retryAfterMs: number };

export interface SharedCardBudget {
  /** Takes the per-App in-flight slot and the App/chat windows, or reports why not. */
  admit(appId: string, chatId: string, now: number, intervals: CardBudgetIntervals): CardBudgetAdmission;
  /** Releases the per-App in-flight slot. Windows stay consumed. */
  release(appId: string): void;
}

/** One admission state shared by F7 and G4 sends in this plugin contribution. */
export function createSharedCardBudget(): SharedCardBudget {
  const globalNext = new Map<string, number>();
  const chatNext = new Map<string, number>();
  const inFlight = new Set<string>();
  return {
    admit(appId, chatId, now, intervals) {
      if (inFlight.has(appId)) return { kind: "busy" };
      const globalWait = (globalNext.get(appId) ?? -Infinity) - now;
      const chatWait = (chatNext.get(`${appId}\u0000${chatId}`) ?? -Infinity) - now;
      const wait = Math.max(globalWait, chatWait, 0);
      if (wait > 0) return { kind: "rate_limited", retryAfterMs: Math.ceil(wait) };
      inFlight.add(appId);
      globalNext.set(appId, now + intervals.globalMs);
      chatNext.set(`${appId}\u0000${chatId}`, now + intervals.chatMs);
      return { kind: "ok" };
    },
    release(appId) {
      inFlight.delete(appId);
    },
  };
}
