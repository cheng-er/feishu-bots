import { z } from "zod";
import { errorCodes } from "./errors.ts";
import { AppIdSchema } from "./state.ts";
import { GNotifyInputSchema } from "./g-common.ts";

export const G_NOTICE_EVENT_TYPE = "notice";
export const G_EVENT_INBOX_DIR = "events";
export const G_EVENT_FILE_SUFFIX = ".json";
export const G_EVENT_MAX_FILES = 100;
export const G_NOTICE_MAX_PENDING = 200;
export const G_NOTICE_RETRY_BUDGET = 3;
export const G_NOTICE_REQUEST_LIMIT = 500;
export const G_NOTICE_EVENT_LIMIT = 2000;
export const G_NOTICE_DATA_FILE = "notices.json";

const id = z.string().min(1).max(128);
const isoTime = z.iso.datetime({ offset: true });
const alias = z.string().regex(/^[a-z][a-z0-9-]{0,23}$/);
const uuidV4 = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);

function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (const character of text) {
    const codePoint = character.codePointAt(0)!;
    if (codePoint < 0x80) bytes += 1;
    else if (codePoint < 0x800) bytes += 2;
    else if (codePoint < 0x10000) bytes += 3;
    else bytes += 4;
  }
  return bytes;
}

// One event kind is owned by one consumer: the built-in notice queue or a
// G4/G5 port registered through the runtime dependency.
export const GNoticePayloadSchema = z.object({ text: GNotifyInputSchema.shape.text }).strict();

export type GEventBindingTarget = {
  bindingId: string | null;
  agentId: string;
  chatId: string;
  boundAt: string;
};

export type GEventTarget =
  | { kind: "binding"; bindingId: string }
  | { kind: "slot"; slotId: string };

export type GEventDelivery<P = unknown> = {
  appId: string;
  producerId: string;
  eventId: string;
  type: string;
  version: number;
  expiresAt: string;
  receivedAt: string;
  destinationAlias: string;
  target: GEventTarget;
  // Resolved binding for the destination. Slot targets are null when G5 has
  // not supplied an incumbent; notice events require a resolved binding.
  binding: GEventBindingTarget | null;
  payload: P;
};

export interface GEventConsumer<P extends z.ZodRawShape = z.ZodRawShape> {
  readonly type: string;
  readonly payload: z.ZodObject<P>;
  consume(event: GEventDelivery<z.output<z.ZodObject<P>>>): void | Promise<void>;
}

// G5 supplies the effective slot incumbent. Returning null rejects the event
// without an external effect.
export type GSlotBindingResolver = (slotId: string) => GEventBindingTarget | null;

export const GNoticeQueueItemSchema = z
  .object({
    id: z.string().regex(/^[0-9a-f]{32}$/),
    appId: AppIdSchema,
    agentId: id,
    chatId: id,
    boundAt: z.string().min(1).max(40),
    origin: z.enum(["tool", "event"]),
    // requestId for tools, "producerId:eventId" for local events.
    originId: z.string().min(1).max(300),
    text: z.string().min(1).refine(text => utf8ByteLength(text) <= 8192),
    status: z.enum(["pending", "sending"]),
    attempts: z.number().int().min(0).max(10),
    nextAt: isoTime,
    createdAt: isoTime,
    seq: z.number().int().positive(),
  })
  .strict();

export const GNoticeRequestSchema = z
  .object({
    appId: AppIdSchema,
    agentId: id,
    chatId: id,
    boundAt: z.string().min(1).max(40),
    requestId: uuidV4,
    fingerprint: sha256Hex,
    result: z.enum(["queued", "confirmed", "rejected", "uncertain"]),
    code: z.enum(errorCodes).nullable(),
    retryAfterMs: z.number().int().nonnegative().nullable(),
  })
  .strict();

function unique<T>(items: readonly T[], key: (value: T) => string): boolean {
  return new Set(items.map(key)).size === items.length;
}

export const GNoticeDataSchema = z
  .object({
    version: z.literal(1),
    seq: z.number().int().nonnegative().default(0),
    items: z.array(GNoticeQueueItemSchema).max(100_000).default([]),
    requests: z.array(GNoticeRequestSchema).max(G_NOTICE_REQUEST_LIMIT).default([]),
    events: z.array(z.string().min(1).max(320)).max(G_NOTICE_EVENT_LIMIT).default([]),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (!unique(data.items, item => item.id)) {
      ctx.addIssue({ code: "custom", message: "Duplicate notice ID", path: ["items"] });
    }
    if (!unique(data.requests, request =>
      JSON.stringify([request.appId, request.agentId, request.chatId, request.boundAt, request.requestId]))) {
      ctx.addIssue({ code: "custom", message: "Duplicate notice request", path: ["requests"] });
    }
    if (!unique(data.events, key => key)) {
      ctx.addIssue({ code: "custom", message: "Duplicate event key", path: ["events"] });
    }
  });

export type GNoticeQueueItem = z.infer<typeof GNoticeQueueItemSchema>;
export type GNoticeRequest = z.infer<typeof GNoticeRequestSchema>;
export type GNoticeData = z.infer<typeof GNoticeDataSchema>;

export function emptyNoticeData(): GNoticeData {
  return { version: 1, seq: 0, items: [], requests: [], events: [] };
}

// The event envelope may only name a producer and destination declared for
// this event type. gEventSchema performs that check; this probe only selects
// the payload schema and rejects files that cannot be an event at all.
export const GEventProbeSchema = z
  .object({
    producerId: alias,
    eventId: z.string().min(1).max(128),
    type: alias,
    version: z.number().int().positive(),
    expiresAt: isoTime,
    destinationAlias: alias,
  })
  .passthrough();
