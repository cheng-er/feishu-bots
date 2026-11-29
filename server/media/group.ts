import { note } from "../../shared/card-kit.ts";
import type { Binding, UploadedFileRef } from "../../shared/state.ts";
import type { MediaAttachment } from "../core/types.ts";
import type { TimerClock } from "../paseo/deadline.ts";
import type { MediaCapabilitySource } from "./capabilities.ts";

type Resource = { messageId: string; media: MediaAttachment };
type Pending = { scope: string; expiresAt: number; resources: Resource[]; timer: unknown };
export type GroupMediaBatch = {
  scope: string;
  pendingCount: number;
  resources: Resource[];
  uploads: UploadedFileRef[];
};

const PENDING_TTL_MS = 10 * 60_000;

export function canReceiveGroupMedia(capabilities: MediaCapabilitySource, binding: Binding, appId: string): boolean {
  if (capabilities.approve(binding, appId, "receive_media")) return true;
  const config = capabilities.snapshot();
  // A role group needs no declaration. An explicit entry for this group still controls its receive permission.
  return config.status === "disabled" || (config.status === "loaded" && config.declaration.appId === appId &&
    !config.declaration.bindings.some(entry => entry.chatId === binding.chatId));
}

export function createPendingGroupMedia(clock: TimerClock & { now(): string }, signal: AbortSignal) {
  const entries = new Map<string, Pending>();
  signal.addEventListener("abort", () => {
    for (const entry of entries.values()) clock.clearTimeout(entry.timer);
    entries.clear();
  }, { once: true });
  return {
    remember(messageId: string, createdAt: string, scope: string, media: readonly MediaAttachment[]) {
      if (signal.aborted || entries.has(messageId)) return;
      const now = Date.parse(clock.now());
      const timestamp = Number(createdAt);
      const expiresAt = (timestamp > 0 ? Math.min(timestamp, now) : now) + PENDING_TTL_MS;
      if (expiresAt <= now) return;
      const timer = clock.setTimeout(() => entries.delete(messageId), expiresAt - now);
      entries.set(messageId, { scope, expiresAt, timer, resources: media.map(item => ({ messageId, media: item })) });
    },
    matching(scope: string): Pending[] {
      const now = Date.parse(clock.now());
      return [...entries.values()].filter(entry => entry.scope === scope && entry.expiresAt > now && entry.resources.length > 0);
    },
    consume(matches: Pending[]) {
      // Keep only the event identity until expiry so a Feishu replay can't requeue it.
      for (const entry of matches) entry.resources = [];
    },
  };
}

export function withGroupMediaNote(card: object, text: string): object {
  const { body } = card as { body?: { elements?: object[] } };
  if (!body?.elements) return card;
  return { ...card, body: { ...body, elements: [...body.elements, note(text)] } };
}
