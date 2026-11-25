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

export const GTransferRecordSchema = z.object({
  scope: GTransferScopeSchema,
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  state: z.union([z.object({ status: z.literal("started") }).strict(), GTransferResultSchema]),
}).strict();

export type GTransferResult = z.infer<typeof GTransferResultSchema>;
export type GTransferScope = z.infer<typeof GTransferScopeSchema>;
export type GTransferRecord = z.infer<typeof GTransferRecordSchema>;
export type GTransferState = GTransferRecord["state"];

// Compile-time checks that persisted transfer records stay usable with the Gs helpers.
type AssertAssignable<T extends U, U> = T;
export type TransferScopeAgrees = AssertAssignable<GTransferScope, GRequestScope>;
export type TransferResultAgrees = AssertAssignable<GTransferResult, GOperationResult>;
export type TransferRecordAgrees = AssertAssignable<GTransferRecord, GRequestRecord>;

// Feishu rejects message UUIDs longer than 50 characters; a canonical UUID v4 plus
// the prefix stays at 39. The stable request ID therefore also dedupes the source card.
export function transferCardUuid(requestId: string): string {
  return G_TRANSFER_CARD_UUID_PREFIX + requestId;
}

// The Paseo request key for the target turn. Stable across retries of the same request.
export function transferMessageId(requestId: string): string {
  return G_TRANSFER_MESSAGE_PREFIX + requestId;
}

export function formatTemplate(template: string, values: Readonly<Record<string, string>>): string {
  return template.replace(/\{\{(\w+)\}\}/g,
    (match, key: string) => Object.hasOwn(values, key) ? values[key] : match);
}

// A compact status-shaped card; the caller supplies the already localized sentence.
export function renderTransferCard(text: string): object {
  return {
    schema: "2.0",
    config: { update_multi: true, width_mode: "compact" },
    body: { elements: [{ tag: "markdown", text_size: "normal", content: text }] },
  };
}
