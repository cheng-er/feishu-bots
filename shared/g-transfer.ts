import { z } from "zod";
import type { GOperationResult, GRequestRecord, GRequestScope } from "./g-common.ts";

// G3: transfer requests reuse the Gs request record contract. The record schema is
// declared here so shared/state.ts can persist it without importing g-common.ts
// (g-common.ts reads AppIdSchema from state.ts, so the reverse import would cycle).
export const G_TRANSFER_OPERATION = "transfer" as const;
export const G_TRANSFER_RECORD_LIMIT = 200;
export const G_TRANSFER_CARD_UUID_PREFIX = "g3c:";

const controlOrLineBreak = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const loneSurrogate = /[\ud800-\udfff]/u;
const appIdPattern = /^cli_[A-Za-z0-9]{1,60}$/;
export const G_TRANSFER_MESSAGE_PREFIX = "g3:";

function boundedText(maxCodePoints: number) {
  return z.string().refine(
    text => text.trim().length > 0 && !loneSurrogate.test(text) && !controlOrLineBreak.test(text) &&
      [...text].length <= maxCodePoints,
    "Expected non-blank single-line text within the character limit",
  );
}

const rejectionCodes = [
  "G_INVALID_DATA", "G_NOT_AUTHORIZED", "G_REQUEST_CONFLICT", "G_BUSY", "NOT_CONFIGURED", "STOPPED", "INTERNAL",
  "AGENT_GONE", "PASEO_UNAVAILABLE", "FEISHU_AUTH", "FEISHU_RATE_LIMIT", "FEISHU_REJECTED", "FEISHU_UNAVAILABLE",
] as const;

// Mirrors Gs GOperationResultSchema for transfer persistence. A mismatch is caught by
// tests/g/transfer/state.test.ts, which parses the same records through g-common.ts.
export const GTransferResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("queued") }).strict(),
  z.object({ status: z.literal("confirmed") }).strict(),
  z.object({
    status: z.literal("rejected"),
    code: z.enum(rejectionCodes),
    retryAfterMs: z.number().int().nonnegative().nullable(),
  }).strict().refine(result => result.code === "FEISHU_RATE_LIMIT" || result.retryAfterMs === null,
    "A retry time is only allowed for rate limits"),
  z.object({ status: z.literal("uncertain"), code: z.literal("SEND_UNCERTAIN"), retryAfterMs: z.null() }).strict(),
]);

export const GTransferScopeSchema = z.object({
  agentId: boundedText(128),
  chatId: boundedText(128),
  boundAt: boundedText(40),
  appId: z.string().regex(appIdPattern),
  operation: z.literal(G_TRANSFER_OPERATION),
  requestId: boundedText(128),
}).strict();

export const GTransferTargetSchema = z.object({
  agentId: boundedText(128),
  label: boundedText(60),
}).strict();

export const GTransferRecordSchema = z.object({
  scope: GTransferScopeSchema,
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  state: z.union([z.object({ status: z.literal("started") }).strict(), GTransferResultSchema]),
  // Frozen at the first write so a replay keeps its original target and display label.
  target: GTransferTargetSchema.optional(),
  // Present only for a definite host refusal; preserves the daemon reason across replays.
  refusal: boundedText(128).optional(),
}).strict();

export type GTransferResult = z.infer<typeof GTransferResultSchema>;
export type GTransferScope = z.infer<typeof GTransferScopeSchema>;
export type GTransferRecord = z.infer<typeof GTransferRecordSchema>;
export type GTransferState = GTransferRecord["state"];
export type GTransferTarget = z.infer<typeof GTransferTargetSchema>;

// Compile-time checks that persisted transfer records stay usable with the Gs helpers.
type AssertAssignable<T extends U, U> = T;
export type TransferScopeAgrees = AssertAssignable<GTransferScope, GRequestScope>;
export type TransferResultAgrees = AssertAssignable<GTransferResult, GOperationResult>;
export type TransferRecordAgrees = AssertAssignable<GTransferRecord, GRequestRecord>;

// Feishu rejects message UUIDs longer than 50 characters. The card UUID is the scope
// digest, so two sources that reuse a request ID never collide.
export function transferCardUuid(scopeDigest: string): string {
  return G_TRANSFER_CARD_UUID_PREFIX + scopeDigest.slice(0, 32);
}

// The Paseo request key binds the full request scope (a 128-bit digest prefix) and still
// ends with the stable request ID: 3 + 32 + 1 + 36 = 72 characters.
export function transferMessageId(scopeDigest: string, requestId: string): string {
  return G_TRANSFER_MESSAGE_PREFIX + scopeDigest.slice(0, 32) + ":" + requestId;
}

export function formatTemplate(template: string, values: Readonly<Record<string, string>>): string {
  return template.replace(/\{\{(\w+)\}\}/g,
    (match, key: string) => Object.hasOwn(values, key) ? values[key] : match);
}

// A compact status-shaped card; the caller supplies the already localized "sent" sentence (green done icon).
export function renderTransferCard(text: string): object {
  return {
    schema: "2.0",
    config: { update_multi: true, width_mode: "compact" },
    body: { elements: [{ tag: "markdown", text_size: "normal", icon: { tag: "standard_icon", token: "succeed_filled", color: "green" }, content: text }] },
  };
}
