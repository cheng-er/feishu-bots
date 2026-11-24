import { addTurnItems, newPreview, previewBody, type PreviewAcc } from "../core/preview.ts";
import { stripLeadingDivider } from "../core/text.ts";
import type { TurnCursor, TurnItem, TurnRead } from "../core/types.ts";
import type { TimerClock } from "../paseo/deadline.ts";

export const PREVIEW_INTERVAL_MS = 1000;
export const PREVIEW_ERROR_DELAY_MS = 5000;

export interface TurnReaderPort {
  readTurn(agentId: string, cursor: TurnCursor, requestKey: string, signal?: AbortSignal): Promise<TurnRead>;
}

export interface PreviewReaderDeps {
  port: TurnReaderPort;
  clock: TimerClock;
  isActive(): boolean;
  onChange(jobId: string): void;
}

interface WatchState {
  id: string;
  agentId: string;
  initialCursor: TurnCursor;
  cursor: TurnCursor;
  acc: PreviewAcc;
  body: string | null;
  cancelTimer?: () => void;
}

function isTurnItem(item: TurnItem): boolean {
  return item?.kind === "break" || (
    item?.kind === "assistant" &&
    typeof item.text === "string" &&
    (item.messageId === null || typeof item.messageId === "string")
  );
}

export function createPreviewReader(deps: PreviewReaderDeps): {
  watch(job: { id: string; agentId: string; after: { epoch: string; seq: number } }): void;
  unwatch(jobId: string): void;
  previewOf(jobId: string): string | null;
  stop(): Promise<void>;
} {
  const { port, clock, isActive, onChange } = deps;
  const controller = new AbortController();
  const watches = new Map<string, WatchState>();
  const inFlight = new Map<string, Promise<void>>();
  let stopped = false;

  function isCurrent(state: WatchState): boolean {
    return !stopped && watches.get(state.id) === state && isActive();
  }

  function schedule(state: WatchState, delay: number): void {
    if (!isCurrent(state)) return;
    const handle = clock.setTimeout(() => {
      state.cancelTimer = undefined;
      startRead(state);
    }, delay);
    state.cancelTimer = () => clock.clearTimeout(handle);
  }

  function startRead(state: WatchState): void {
    if (!isCurrent(state)) return;
    const pending = inFlight.get(state.id);
    if (pending !== undefined) {
      // A previous watch may still have a read in flight for this job.
      void pending.then(() => startRead(state));
      return;
    }

    const { promise, resolve } = Promise.withResolvers<void>();
    inFlight.set(state.id, promise);
    const finish = () => {
      inFlight.delete(state.id);
      resolve();
    };
    void read(state).then(finish, finish);
  }

  async function read(state: WatchState): Promise<void> {
    try {
      const result = await port.readTurn(state.agentId, state.cursor, state.id, controller.signal);
      if (!isCurrent(state)) return;

      if (result.kind === "reset") {
        const acc = newPreview();
        schedule(state, PREVIEW_INTERVAL_MS);
        state.cursor = state.initialCursor;
        state.acc = acc;
        return;
      }

      if (result.kind !== "items") throw new TypeError("Invalid turn read kind");
      const { cursor, items, more } = result;
      if (
        typeof cursor?.epoch !== "string" ||
        !Number.isFinite(cursor.seq) ||
        (cursor.turnId !== null && typeof cursor.turnId !== "string") ||
        !Array.isArray(items) ||
        !items.every(isTurnItem) ||
        typeof more !== "boolean"
      ) {
        throw new TypeError("Invalid turn read items result");
      }

      const acc = addTurnItems(state.acc, items);
      const next = previewBody(stripLeadingDivider(acc.text));
      schedule(state, more ? 0 : PREVIEW_INTERVAL_MS);
      state.acc = acc;
      state.cursor = cursor;
      if (next !== state.body) {
        state.body = next;
        try {
          onChange(state.id);
        } catch {
          // Notifications must not interrupt polling.
        }
      }
    } catch {
      schedule(state, PREVIEW_ERROR_DELAY_MS);
    }
  }

  function unwatch(jobId: string): void {
    watches.get(jobId)?.cancelTimer?.();
    watches.delete(jobId);
  }

  return {
    watch(job) {
      if (stopped || !isActive() || watches.has(job.id)) return;
      const initialCursor = { epoch: job.after.epoch, seq: job.after.seq, turnId: null };
      const state: WatchState = {
        id: job.id,
        agentId: job.agentId,
        initialCursor,
        cursor: initialCursor,
        acc: newPreview(),
        body: null,
      };
      watches.set(job.id, state);
      schedule(state, 0);
    },
    unwatch,
    previewOf(jobId) {
      return watches.get(jobId)?.body ?? null;
    },
    async stop() {
      stopped = true;
      for (const jobId of watches.keys()) unwatch(jobId);
      controller.abort();
      await Promise.allSettled(inFlight.values());
    },
  };
}
