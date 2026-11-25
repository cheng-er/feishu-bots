import { z } from "zod";
import { AppIdSchema, BindingSchema } from "./state.ts";

// G4 declarations live beside the F7 registry and load independently from it.
export const G_CARD_REGISTRY_FILE = "interactive-cards.v1.json";
export const G_CARD_REGISTRY_MAX_BYTES = 65536;
export const G_CARD_CONTENT_MAX_BYTES = 12288;
export const G_CARD_INSTANCE_LIMIT = 200;
export const G_CARD_DATA_LIMIT = 200;
export const G_CARD_PIN_LIMIT = 200;
export const G_CARD_SEND_LIMIT = 200;
export const G_CARD_VERSION_LIMIT = 1000;
export const G_CARD_VERSION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const G_CARD_ACTION_LIMIT = 200;
export const G_CARD_ACTION_RETENTION_MS = 24 * 60 * 60 * 1000;
export const G_CARD_ACTION_REPLAY_MS = 30_000;
export const G_CARD_PIN_PAGE_LIMIT = 5;

const templateId = z.string().regex(/^[a-z][a-z0-9-]{0,23}[.][a-z][a-z0-9-]{0,23}$/);
const alias = z.string().regex(/^[a-z][a-z0-9-]{0,23}$/);
const token = z.string().regex(/^[0-9a-f]{32}$/);
const controlOrLineBreak = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const invisibleOnly = /^[\s\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]*$/u;

export const G_CARD_EVENT_TYPE = "card-data";

function visibleText(text: string): boolean {
  return text.isWellFormed() && !invisibleOnly.test(text);
}

function cardText(maxCodePoints: number) {
  return z.string().refine(
    text => visibleText(text) && !controlOrLineBreak.test(text) && [...text].length <= maxCodePoints,
    "Expected visible well-formed text within the character limit, without control characters or line breaks",
  );
}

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

// One declared column of a view. Items come from approved external data.
const viewSection = z.object({
  key: alias,
  label: cardText(40),
  maxItems: z.number().int().min(1).max(5),
}).strict();

export const GCardViewV1Schema = z.object({
  key: alias,
  title: cardText(60),
  // Only views that may show the template's callback buttons set this.
  buttons: z.boolean(),
  sections: z.array(viewSection).min(1).max(5).refine(
    sections => new Set(sections.map(section => section.key)).size === sections.length,
    "Duplicate section key",
  ),
}).strict();

export const GCardCommandV1Schema = z.object({
  alias,
  view: alias,
}).strict();

// The only approved button action in v1 opens a declared view of the same template.
export const GCardActionV1Schema = z.object({
  id: alias,
  kind: z.literal("detail"),
  label: cardText(20),
  view: alias,
}).strict();

export const GCardTemplateV1Schema = z.object({
  id: templateId,
  appId: AppIdSchema,
  binding: BindingSchema.pick({ agentId: true, chatId: true, boundAt: true }),
  title: cardText(60),
  instance: z.object({ key: alias, view: alias }).strict(),
  // Command-less templates only create cards from external events.
  eventCreated: z.boolean(),
  // Explicit operator authorization to pin the template's confirmed own instance.
  pin: z.boolean(),
  views: z.array(GCardViewV1Schema).min(1).max(5).refine(
    views => new Set(views.map(view => view.key)).size === views.length,
    "Duplicate view key",
  ),
  commands: z.array(GCardCommandV1Schema).max(8).refine(
    commands => new Set(commands.map(command => command.alias)).size === commands.length,
    "Duplicate command alias",
  ),
  actions: z.array(GCardActionV1Schema).max(8).refine(
    actions => new Set(actions.map(action => action.id)).size === actions.length,
    "Duplicate action ID",
  ),
}).strict().superRefine((template, ctx) => {
  const views = new Set(template.views.map(view => view.key));
  if (!views.has(template.instance.view)) {
    ctx.addIssue({ code: "custom", path: ["instance", "view"], message: "Expected a declared instance view" });
  }
  for (const [index, command] of template.commands.entries()) {
    if (!views.has(command.view)) {
      ctx.addIssue({ code: "custom", path: ["commands", index, "view"], message: "Expected a declared view" });
    }
  }
  for (const [index, action] of template.actions.entries()) {
    if (!views.has(action.view)) {
      ctx.addIssue({ code: "custom", path: ["actions", index, "view"], message: "Expected a declared view" });
    }
  }
});

export const GCardRegistryV1Schema = z.object({
  version: z.literal(1),
  cards: z.array(GCardTemplateV1Schema).max(32).refine(
    cards => new Set(cards.map(card => card.id)).size === cards.length,
    "Duplicate card ID",
  ),
}).strict();

const sectionItems = z.array(cardText(500)).min(1).max(5);

export const GCardSectionDataSchema = z.object({
  key: alias,
  items: sectionItems,
}).strict();

export const GCardViewDataSchema = z.object({
  key: alias,
  sections: z.array(GCardSectionDataSchema).min(1).max(5).refine(
    sections => new Set(sections.map(section => section.key)).size === sections.length,
    "Duplicate section key",
  ),
}).strict();

// Card events carry the complete snapshot for one business instance.
export const GCardEventPayloadSchema = z.object({
  templateId,
  instanceKey: alias,
  revision: z.number().int().min(1).max(2_000_000_000),
  terminal: z.boolean(),
  views: z.array(GCardViewDataSchema).min(1).max(5).refine(
    views => new Set(views.map(view => view.key)).size === views.length,
    "Duplicate view key",
  ),
}).strict();

// G6 validates producer, destination and dedupe; G4 validates payload, shape and expiry again.
export const GCardDataEventSchema = z.object({
  eventId: cardText(128),
  expiresAt: z.iso.datetime({ offset: true }),
  payload: GCardEventPayloadSchema,
}).strict();

// Button callback envelope. The `fb` approval envelope stays separate.
export const GCardActionValueSchema = z.object({
  gc: z.literal(1),
  t: templateId,
  k: alias,
  v: z.number().int().nonnegative(),
  r: alias,
  a: alias,
  x: token,
}).strict();

export type GCardViewV1 = z.infer<typeof GCardViewV1Schema>;
export type GCardCommandV1 = z.infer<typeof GCardCommandV1Schema>;
export type GCardActionV1 = z.infer<typeof GCardActionV1Schema>;
export type GCardTemplateV1 = z.infer<typeof GCardTemplateV1Schema>;
export type GCardRegistryV1 = z.infer<typeof GCardRegistryV1Schema>;
export type GCardSectionData = z.infer<typeof GCardSectionDataSchema>;
export type GCardViewData = z.infer<typeof GCardViewDataSchema>;
export type GCardEventPayload = z.infer<typeof GCardEventPayloadSchema>;
export type GCardDataEvent = z.infer<typeof GCardDataEventSchema>;
export type GCardActionValue = z.infer<typeof GCardActionValueSchema>;

export type GCardEventOutcome = "accepted" | "ignored" | "invalid" | "expired" | "unavailable";

// G6 hands already-authorized card events to this port; tests inject the same shape.
export interface GCardEventPort {
  deliver(event: GCardDataEvent): Promise<GCardEventOutcome>;
}

// Match submitted view data against its declaration. Keys are unique, so count + key match is exact.
export function validateViewData(
  view: GCardViewV1,
  data: GCardViewData,
): { ok: true } | { ok: false; code: "G_INVALID_DATA" } {
  const matches = data.key === view.key &&
    data.sections.length === view.sections.length &&
    view.sections.every(({ key, maxItems }) => {
      const section = data.sections.find(entry => entry.key === key);
      return section !== undefined && section.items.length >= 1 && section.items.length <= maxItems;
    });
  return matches ? { ok: true } : { ok: false, code: "G_INVALID_DATA" };
}

export function gCardContentFits(card: object): boolean {
  return utf8ByteLength(JSON.stringify(card)) <= G_CARD_CONTENT_MAX_BYTES;
}

export function findGCardView(template: GCardTemplateV1, key: string): GCardViewV1 | undefined {
  return template.views.find(view => view.key === key);
}

export function findGCardTemplate(
  registry: GCardRegistryV1,
  templateIdValue: string,
): GCardTemplateV1 | undefined {
  return registry.cards.find(card => card.id === templateIdValue);
}
