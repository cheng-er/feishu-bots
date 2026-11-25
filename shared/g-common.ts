import { z } from "zod";
import type { ErrorCode } from "./errors.ts";
import { AppIdSchema } from "./state.ts";

export const G_CAPABILITIES_PATH = "extensions/capabilities.v1.json";
export const G_CAPABILITIES_MAX_BYTES = 65536;
export const G_EVENT_MAX_BYTES = 65536;
export const G_TOOL_NAMES = {
  sendFile: "feishu_bots_send_file",
  transfer: "feishu_bots_transfer",
  notify: "feishu_bots_notify",
} as const;

const controlOrLineBreak = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const invalidBodyControl = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029]|\r(?!\n)/;
const loneSurrogate = /[\ud800-\udfff]/u;
const alias = z.string().regex(/^[a-z][a-z0-9-]{0,23}$/);
const requestId = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

function isNonBlankText(text: string): boolean {
  return text.trim().length > 0 && !loneSurrogate.test(text);
}

function boundedText(maxCodePoints: number) {
  return z.string().refine(
    text => isNonBlankText(text) && !controlOrLineBreak.test(text) && [...text].length <= maxCodePoints,
    "Expected non-blank Unicode text within the character limit, without control characters or line breaks",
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

function boundedBody(maxBytes: number) {
  return z.string().refine(
    text => isNonBlankText(text) && !invalidBodyControl.test(text) && utf8ByteLength(text) <= maxBytes,
    "Expected non-blank Unicode text within the UTF-8 byte limit, with only LF, CRLF and tab as controls",
  );
}

const bindingGeneration = z.object({
  agentId: boundedText(128),
  chatId: boundedText(128),
  boundAt: boundedText(40),
}).strict();

export const GBindingDeclarationSchema = bindingGeneration.extend({
  bindingId: alias,
  followSlotId: alias.optional(),
});

export const GRoleSlotSchema = z.object({
  slotId: alias,
  agentId: bindingGeneration.shape.agentId,
  displayName: boundedText(60),
  allowFollow: z.boolean(),
}).strict();

const capability = z.enum(["receive_media", "send_file", "stop", "transfer", "interactive_cards", "notify", "group_status"]);

export const GCapabilityGrantSchema = z.object({
  bindingId: alias,
  capability,
  followSlot: z.boolean().optional(),
}).strict();

export const GRouteSchema = z.object({
  routeId: alias,
  sourceBindingId: alias,
  targetSlotId: alias,
}).strict();

function uniqueBy<T>(values: readonly T[], key: (value: T) => string): boolean {
  return new Set(values.map(key)).size === values.length;
}

const producerDestination = z.object({
  destinationAlias: alias,
  type: alias,
  target: z.union([
    z.object({ bindingId: alias }).strict(),
    z.object({ slotId: alias }).strict(),
  ]),
}).strict();

export const GProducerSchema = z.object({
  producerId: alias,
  destinations: z.array(producerDestination).refine(
    entries => uniqueBy(entries, entry => entry.destinationAlias), "Duplicate destination alias",
  ),
}).strict();

export const GCapabilitiesV1Schema = z.object({
  version: z.literal(1),
  appId: AppIdSchema,
  bindings: z.array(GBindingDeclarationSchema).refine(
    entries => uniqueBy(entries, entry => entry.bindingId) && uniqueBy(entries, entry => entry.chatId) &&
      uniqueBy(entries, entry => entry.agentId),
    "Duplicate binding ID, chat ID or agent ID",
  ),
  roleSlots: z.array(GRoleSlotSchema).refine(entries => uniqueBy(entries, entry => entry.slotId), "Duplicate role slot"),
  capabilities: z.array(GCapabilityGrantSchema).refine(
    entries => uniqueBy(entries, entry => `${entry.bindingId}:${entry.capability}`), "Duplicate capability grant",
  ),
  routes: z.array(GRouteSchema).refine(entries => uniqueBy(entries, entry => entry.routeId), "Duplicate route ID"),
  producers: z.array(GProducerSchema).refine(entries => uniqueBy(entries, entry => entry.producerId), "Duplicate producer ID"),
}).strict().superRefine((declaration, ctx) => {
  const slots = new Map(declaration.roleSlots.map(slot => [slot.slotId, slot]));
  const bindings = new Map(declaration.bindings.map(binding => [binding.bindingId, binding]));
  for (const [index, binding] of declaration.bindings.entries()) {
    if (binding.followSlotId === undefined) continue;
    const slot = slots.get(binding.followSlotId);
    if (!slot?.allowFollow || slot.agentId !== binding.agentId) {
      ctx.addIssue({
        code: "custom", path: ["bindings", index, "followSlotId"], message: "Expected an authorized slot for this agent",
      });
    }
  }
  for (const [index, grant] of declaration.capabilities.entries()) {
    const binding = bindings.get(grant.bindingId);
    if (!binding || (grant.followSlot === true && !binding.followSlotId)) {
      ctx.addIssue({ code: "custom", path: ["capabilities", index], message: "Expected a binding that supports this grant" });
    }
  }
  for (const [index, route] of declaration.routes.entries()) {
    if (!bindings.has(route.sourceBindingId) || !slots.has(route.targetSlotId)) {
      ctx.addIssue({ code: "custom", path: ["routes", index], message: "Expected a registered source binding and target slot" });
    }
  }
  for (const [index, producer] of declaration.producers.entries()) {
    for (const [destinationIndex, { target }] of producer.destinations.entries()) {
      if ("bindingId" in target ? !bindings.has(target.bindingId) : !slots.has(target.slotId)) {
        ctx.addIssue({
          code: "custom", path: ["producers", index, "destinations", destinationIndex, "target"],
          message: "Expected a registered target",
        });
      }
    }
  }
});

export type GBindingDeclaration = z.infer<typeof GBindingDeclarationSchema>;
export type GRoleSlot = z.infer<typeof GRoleSlotSchema>;
export type GCapabilityGrant = z.infer<typeof GCapabilityGrantSchema>;
export type GRoute = z.infer<typeof GRouteSchema>;
export type GProducer = z.infer<typeof GProducerSchema>;
export type GCapabilitiesV1 = z.infer<typeof GCapabilitiesV1Schema>;

function parseBoundedJson(raw: unknown, maxBytes: number): unknown {
  if (typeof raw !== "string" || utf8ByteLength(raw) > maxBytes) return undefined;
  try {
    return JSON.parse(raw);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
}

export type GCapabilitiesLoadResult =
  | { status: "disabled" }
  | { status: "loaded"; declaration: GCapabilitiesV1 }
  | { status: "invalid"; diagnostic: { operation: "load-capabilities"; code: "G_CONFIG_INVALID" } };

// The loader supplies a fresh JSON string on plugin load; undefined represents an absent file.
export function parseGCapabilities(raw: unknown): GCapabilitiesLoadResult {
  if (raw === undefined) return { status: "disabled" };
  const parsed = GCapabilitiesV1Schema.safeParse(parseBoundedJson(raw, G_CAPABILITIES_MAX_BYTES));
  return parsed.success ? { status: "loaded", declaration: parsed.data } :
    { status: "invalid", diagnostic: { operation: "load-capabilities", code: "G_CONFIG_INVALID" } };
}

export const GSendFileInputSchema = z.object({
  requestId,
  relativePath: boundedText(4096).refine(
    path => !/^(?:[\\/]|[a-zA-Z]:)/.test(path), "Expected a relative path",
  ),
}).strict();

// Pass the route IDs authorized for the current binding from the declaration snapshot.
export function gTransferInputSchema(routeIds: readonly string[]) {
  return z.object({ requestId, routeId: z.enum(routeIds), text: boundedBody(16384) }).strict();
}

export const GNotifyInputSchema = z.object({ requestId, text: boundedBody(8192) }).strict();

export type GSendFileInput = z.infer<typeof GSendFileInputSchema>;
export type GTransferInput = z.infer<ReturnType<typeof gTransferInputSchema>>;
export type GNotifyInput = z.infer<typeof GNotifyInputSchema>;

function payloadHasLoneSurrogate(payload: object): boolean {
  const pending: unknown[] = [payload];
  const visited = new WeakSet<object>();
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value === "string" && loneSurrogate.test(value)) return true;
    if (typeof value !== "object" || value === null || visited.has(value)) continue;
    visited.add(value);
    for (const [key, entry] of Object.entries(value)) {
      if (loneSurrogate.test(key)) return true;
      pending.push(entry);
    }
  }
  return false;
}

// Each consumer pairs one event type with its payload schema. Expiry is checked at consumption time.
export function gEventSchema<T extends string, P extends z.ZodRawShape>(
  declaration: GCapabilitiesV1,
  type: T,
  payload: z.ZodObject<P>,
) {
  const destinations = new Map(declaration.producers.map(producer => [producer.producerId, new Set(
    producer.destinations.filter(destination => destination.type === type).map(destination => destination.destinationAlias),
  )]));
  return z.object({
    producerId: alias,
    eventId: boundedText(128),
    type: z.literal(type),
    version: z.number().int().positive(),
    expiresAt: z.iso.datetime({ offset: true }),
    destinationAlias: alias,
    payload: payload.strict(),
  }).strict().refine(
    event => destinations.get(event.producerId)?.has(event.destinationAlias) === true,
    "Expected a registered producer and destination for this event type",
  ).refine(event => !payloadHasLoneSurrogate(event.payload), {
    path: ["payload"], message: "Expected well-formed Unicode in the event payload",
  });
}

export function parseGEvent<T>(raw: unknown, schema: z.ZodType<T>):
  { ok: true; event: T } | { ok: false; code: "G_INVALID_DATA" } {
  const parsed = schema.safeParse(parseBoundedJson(raw, G_EVENT_MAX_BYTES));
  return parsed.success ? { ok: true, event: parsed.data } : { ok: false, code: "G_INVALID_DATA" };
}

const rejectionCodes = [
  "G_INVALID_DATA", "G_NOT_AUTHORIZED", "G_REQUEST_CONFLICT", "G_BUSY", "NOT_CONFIGURED", "STOPPED", "INTERNAL",
  "AGENT_GONE", "PASEO_UNAVAILABLE", "FEISHU_AUTH", "FEISHU_RATE_LIMIT", "FEISHU_REJECTED", "FEISHU_UNAVAILABLE",
] as const satisfies readonly ErrorCode[];

export const GOperationResultSchema = z.discriminatedUnion("status", [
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

export type GOperationResult = z.infer<typeof GOperationResultSchema>;

export const GRequestScopeSchema = bindingGeneration.extend({
  appId: AppIdSchema,
  operation: capability.or(z.literal("role_follow")),
  requestId: boundedText(128),
});

export const GRequestRecordSchema = z.object({
  scope: GRequestScopeSchema,
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  state: z.union([z.object({ status: z.literal("started") }).strict(), GOperationResultSchema]),
}).strict();

export type GRequestScope = z.infer<typeof GRequestScopeSchema>;
export type GRequestRecord = z.infer<typeof GRequestRecordSchema>;

export function gRequestKey({ appId, agentId, chatId, boundAt, operation, requestId }: GRequestScope): string {
  return JSON.stringify([appId, agentId, chatId, boundAt, operation, requestId]);
}

type Sha256 = (utf8Text: string) => string;

// The host supplies SHA-256 over UTF-8 with lowercase hex output. IDs are already part of the request scope.
export function gInputFingerprint(...[operation, input, sha256]:
  | ["send_file", GSendFileInput, Sha256]
  | ["transfer", GTransferInput, Sha256]
  | ["notify", GNotifyInput, Sha256]
): string {
  switch (operation) {
    case "send_file": return sha256(JSON.stringify([operation, input.relativePath]));
    case "transfer": return sha256(JSON.stringify([operation, input.routeId, input.text]));
    case "notify": return sha256(JSON.stringify([operation, input.text]));
  }
}

export function matchGRequest(record: GRequestRecord | undefined, key: string, fingerprint: string):
  | { status: "new" }
  | { status: "reuse"; state: GRequestRecord["state"] }
  | { status: "conflict"; code: "G_REQUEST_CONFLICT" } {
  if (record === undefined || gRequestKey(record.scope) !== key) return { status: "new" };
  return record.fingerprint === fingerprint ? { status: "reuse", state: record.state } :
    { status: "conflict", code: "G_REQUEST_CONFLICT" };
}
