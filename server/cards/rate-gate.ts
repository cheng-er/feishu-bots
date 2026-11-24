import { wait, type TimerClock } from "../paseo/deadline.ts";

export interface RateGate { wait(signal: AbortSignal): Promise<void>; }

export interface RateLimiter {
  waitForSlot(signal: AbortSignal, isActive?: () => boolean): Promise<void>;
  record(): void;
  gate(): RateGate;
}

export const RATE_WINDOW_MS = 1000;
export const RATE_MAX_CALLS = 5;

export function createRateLimiter(clock: TimerClock & { now(): string }): RateLimiter {
  const callTimes: number[] = [];

  function nowMs(): number {
    return Date.parse(clock.now());
  }

  async function waitForSlot(signal: AbortSignal, isActive?: () => boolean): Promise<void> {
    for (;;) {
      if (isActive && !isActive()) return;
      const time = nowMs();
      while (callTimes.length > 0 && time - callTimes[0] >= RATE_WINDOW_MS) {
        callTimes.shift();
      }
      if (callTimes.length < RATE_MAX_CALLS) return;
      const delay = Math.max(1, callTimes[0] + RATE_WINDOW_MS - time);
      await wait(delay, signal, clock);
    }
  }

  function record(): void {
    callTimes.push(nowMs());
  }

  function gate(): RateGate {
    return {
      wait: async signal => {
        await waitForSlot(signal);
        record();
      },
    };
  }

  return { waitForSlot, record, gate };
}
