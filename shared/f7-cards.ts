import { z } from "zod";
import type { ErrorCode } from "./errors.ts";
import { AppIdSchema, BindingSchema } from "./state.ts";

export const F7_REGISTRY_MAX_BYTES = 65536;
export const F7_CARD_MAX_BYTES = 12288;
const F7_SEND_INPUT_MAX_BYTES = 16384;

const cardId = z.string().regex(/^[a-z][a-z0-9-]{0,23}[.][a-z][a-z0-9-]{0,23}$/);
const sectionKey = z.string().regex(/^[a-z][a-z0-9-]{0,23}$/);
const requestId = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const controlOrLineBreak = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

function cardText(maxCodePoints: number) {
  return z.string().refine(
    text => text.trim().length > 0 && !controlOrLineBreak.test(text) && [...text].length <= maxCodePoints,
    "Expected non-blank text within the character limit, without control characters or line breaks",
  );
}

const templateSection = z.object({
  key: sectionKey,
  label: cardText(40),
  maxItems: z.number().int().min(1).max(5),
}).strict();

export const CardTemplateV1Schema = z.object({
  id: cardId,
  appId: AppIdSchema,
  binding: BindingSchema.pick({ agentId: true, chatId: true, boundAt: true }),
  title: cardText(60),
  sections: z.array(templateSection).min(1).max(5).refine(
    sections => new Set(sections.map(section => section.key)).size === sections.length,
    "Duplicate section key",
  ),
}).strict();

export const CardTemplateRegistryV1Schema = z.object({
  version: z.literal(1),
  cards: z.array(CardTemplateV1Schema).max(32).refine(
    cards => new Set(cards.map(card => card.id)).size === cards.length,
    "Duplicate card ID",
  ),
}).strict();

const sendSection = z.object({
  key: sectionKey,
  items: z.array(cardText(500)).min(1).max(5),
}).strict();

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

export const F7SendInputSchema = z.object({
  cardId,
  requestId,
  sections: z.array(sendSection).min(1).max(5),
}).strict().refine(
  input => new Set(input.sections.map(section => section.key)).size === input.sections.length,
  "Section keys must be unique",
).refine(
  input => utf8ByteLength(JSON.stringify(input)) <= F7_SEND_INPUT_MAX_BYTES,
  "Serialized card input exceeds the UTF-8 size limit",
);

const f7FailureCodes = [
  "F7_INVALID_DATA", "F7_CARD_UNAVAILABLE", "F7_GROUP_UNVERIFIED", "F7_REQUEST_CONFLICT", "F7_BUSY",
  "FEISHU_RATE_LIMIT", "FEISHU_REJECTED", "FEISHU_UNAVAILABLE", "NOT_CONFIGURED", "SEND_UNCERTAIN",
  "STOPPED", "INTERNAL",
] as const satisfies readonly ErrorCode[];

export const F7SendOutputSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true) }).strict(),
  z.object({
    ok: z.literal(false),
    code: z.enum(f7FailureCodes),
    retryAfterMs: z.number().int().nonnegative().nullable(),
  }).strict().refine(
    output => output.code === "FEISHU_RATE_LIMIT" || output.retryAfterMs === null,
    "A retry time is only allowed for rate limits",
  ),
]);

export type CardTemplateV1 = z.infer<typeof CardTemplateV1Schema>;
export type CardTemplateRegistryV1 = z.infer<typeof CardTemplateRegistryV1Schema>;
export type F7SendInput = z.infer<typeof F7SendInputSchema>;
export type F7FailureCode = (typeof f7FailureCodes)[number];
export type F7SendOutput = z.infer<typeof F7SendOutputSchema>;

// A parsed template has unique keys, so matching every key and the count also excludes duplicates.
export function validateSendAgainstTemplate(
  template: CardTemplateV1,
  input: F7SendInput,
): { ok: true } | { ok: false; code: "F7_INVALID_DATA" } {
  const matches = input.cardId === template.id &&
    input.sections.length === template.sections.length &&
    template.sections.every(({ key, maxItems }) => {
      const section = input.sections.find(section => section.key === key);
      return section !== undefined && section.items.length >= 1 && section.items.length <= maxItems;
    });
  return matches ? { ok: true } : { ok: false, code: "F7_INVALID_DATA" };
}
