import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { errorCodes } from "./errors.ts";
import {
  AppIdSchema, BindingSchema, FeishuIdentityChallengeSchema, GroupCreationSchema, VerifiedFeishuIdentitySchema,
} from "./state.ts";

export { AppIdSchema };

const failure = z.object({ ok: z.literal(false), code: z.enum(errorCodes) }).strict();
const id = z.string().min(1).max(128);
const isoTime = z.string().min(1).max(40);

export const status = defineRpc({
  name: "status",
  input: z.object({}).strict(),
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), state: z.enum(["stopped", "not_configured", "starting", "running", "error"]),
      code: z.enum(errorCodes).nullable(), bindings: z.number().int().nonnegative(),
      pendingJobs: z.number().int().nonnegative(), toolInjection: z.enum(["enabled", "disabled", "unknown"]).optional() }).strict(),
    failure,
  ]),
});

// F1: create (or replace) the pairing code for one agent. The code is shown once; only its hash is stored.
export const pairingCreate = defineRpc({
  name: "pairing.create",
  input: z.object({ agentId: id }).strict(),
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), pairCode: z.string().regex(/^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/),
      expiresAt: isoTime }).strict(),
    failure,
  ]),
});

export const pairingCancel = defineRpc({
  name: "pairing.cancel",
  input: z.object({ agentId: id }).strict(),
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), removed: z.boolean() }).strict(),
    failure,
  ]),
});

// F2: chatName is the Feishu chat name when known (cached lookup), otherwise null.
export const BindingRowSchema = z.object({ ...BindingSchema.shape,
  chatName: z.string().max(200).nullable().default(null) }).strict();

export const bindingsList = defineRpc({
  name: "bindings.list",
  input: z.object({}).strict(),
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), bindings: z.array(BindingRowSchema).max(500),
      pairings: z.array(z.object({ agentId: id, expiresAt: isoTime }).strict()).max(50) }).strict(),
    failure,
  ]),
});

export const bindingsRemove = defineRpc({
  name: "bindings.remove",
  input: z.object({ chatId: id }).strict(),
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), removed: z.boolean() }).strict(),
    failure,
  ]),
});

// F2: app credentials. The secret goes in and never comes back; reads expose only its last 4 characters.
export const AppSecretSchema = z.string().min(1).max(128).regex(/^\S+$/);
const credentialsInput = z.object({ appId: AppIdSchema, appSecret: AppSecretSchema.optional() }).strict();
const botName = z.string().max(100).nullable();

export const credentialsGet = defineRpc({
  name: "credentials.get",
  input: z.object({}).strict(),
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), configured: z.boolean(), appId: AppIdSchema.nullable(),
      secretHint: z.string().regex(/^\S{4}$/).nullable(), botName }).strict(),
    failure,
  ]),
});

// Omitted appSecret means "use the stored secret", allowed only when appId equals the stored appId.
export const credentialsTest = defineRpc({
  name: "credentials.test",
  input: credentialsInput,
  output: z.discriminatedUnion("ok", [z.object({ ok: z.literal(true), botName }).strict(), failure]),
});

export const credentialsSave = defineRpc({
  name: "credentials.save",
  input: credentialsInput,
  output: z.discriminatedUnion("ok", [z.object({ ok: z.literal(true), botName }).strict(), failure]),
});

export const credentialsClear = defineRpc({
  name: "credentials.clear",
  input: z.object({}).strict(),
  output: z.discriminatedUnion("ok", [z.object({ ok: z.literal(true), removed: z.boolean() }).strict(), failure]),
});

export const connectionRestart = defineRpc({
  name: "connection.restart",
  input: z.object({}).strict(),
  output: z.discriminatedUnion("ok", [z.object({ ok: z.literal(true) }).strict(), failure]),
});

// F2 ruling 2: the settings surface has no client state-hook context, so the agent picker
// reads agents through the server. Unarchived agents of this host, most recently updated first.
export const AgentRowSchema = z.object({ agentId: id, title: z.string().max(200).nullable(),
  cwd: z.string().max(500).nullable() }).strict();

export const agentsList = defineRpc({
  name: "agents.list",
  input: z.object({}).strict(),
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), agents: z.array(AgentRowSchema).max(500), truncated: z.boolean() }).strict(),
    failure,
  ]),
});

const groupCreation = GroupCreationSchema.shape;
const identityChallenge = FeishuIdentityChallengeSchema.shape;

export const F6OperationViewSchema = z.object({
  id: groupCreation.id,
  agentId: groupCreation.agentId,
  name: groupCreation.name,
  chatId: groupCreation.chatId,
  currentApp: z.boolean(),
  state: groupCreation.state,
  code: groupCreation.code,
  revision: groupCreation.revision,
  updatedAt: groupCreation.updatedAt,
  retryMode: z.enum(["same_request", "check_member"]).nullable(),
  retryNotBefore: groupCreation.retryNotBefore,
  bindingPresent: z.boolean(),
}).strict();

const f6Read = z.object({
  agentId: groupCreation.agentId.optional(),
  pinNeedsConfiguration: z.boolean().optional(),
  identity: VerifiedFeishuIdentitySchema.pick({ verifiedAt: true }).nullable(),
  challenge: FeishuIdentityChallengeSchema.pick({ id: true, expiresAt: true }).nullable(),
  operations: z.array(F6OperationViewSchema).max(50),
}).strict();

const f6Action = z.object({ appId: AppIdSchema.optional(), operationId: groupCreation.id, revision: groupCreation.revision }).strict();
const f6OperationResult = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), operation: F6OperationViewSchema }).strict(),
  failure,
]);

export const f6Get = defineRpc({
  name: "f6.get",
  input: z.object({ appId: AppIdSchema.optional() }).strict(),
  output: z.discriminatedUnion("ok", [f6Read.extend({ ok: z.literal(true) }), failure]),
});

export const f6StartIdentity = defineRpc({
  name: "f6.identity.start",
  input: z.object({ appId: AppIdSchema.optional() }).strict(),
  output: z.discriminatedUnion("ok", [
    z.object({
      ok: z.literal(true),
      challengeId: identityChallenge.id,
      codeText: z.string().regex(/^F6-ID [0-9a-fA-F]{24}$/),
      expiresAt: identityChallenge.expiresAt,
    }).strict(),
    failure,
  ]),
});

export const f6CreateChat = defineRpc({
  name: "f6.create",
  input: z.object({ appId: AppIdSchema.optional(), agentId: groupCreation.agentId, previousOperationId: groupCreation.id.nullable() }).strict(),
  output: f6OperationResult,
});

export const f6Retry = defineRpc({
  name: "f6.retry",
  input: f6Action,
  output: f6OperationResult,
});

export const f6Abandon = defineRpc({
  name: "f6.abandon",
  input: f6Action,
  output: f6OperationResult,
});

export type F6Failure = z.infer<typeof failure>;
export type F6OperationView = z.infer<typeof F6OperationViewSchema>;
export type F6Read = z.infer<typeof f6Read>;
export type F6Action = z.infer<typeof f6Action>;
export type F6OperationResult = z.infer<typeof f6OperationResult>;
export type F6GetInput = z.infer<typeof f6Get.input>;
export type F6GetOutput = z.infer<typeof f6Get.output>;
export type F6StartIdentityInput = z.infer<typeof f6StartIdentity.input>;
export type F6StartIdentityOutput = z.infer<typeof f6StartIdentity.output>;
export type F6CreateChatInput = z.infer<typeof f6CreateChat.input>;
export type F6CreateChatOutput = F6OperationResult;
export type F6RetryInput = F6Action;
export type F6RetryOutput = F6OperationResult;
export type F6AbandonInput = F6Action;
export type F6AbandonOutput = F6OperationResult;

// M4: role status is supplied by the runtime adapter, without credentials.
export const BotStatusRowSchema = z.object({
  appId: AppIdSchema, name: z.string().min(1),
  status: z.enum(["online", "disabled", "error", "repair"]),
  profile: z.string(), cwd: z.string(), generation: z.string().min(1).max(128),
  inFlightCount: z.number().int().nonnegative().optional(), inFlightGeneration: z.string().min(1).max(128).optional(),
}).strict();
export type BotStatusRow = z.infer<typeof BotStatusRowSchema>;
export const botsList = defineRpc({
  name: "bots.list", input: z.object({}).strict(),
  output: z.discriminatedUnion("ok", [z.object({ ok: z.literal(true), bots: z.array(BotStatusRowSchema).max(500) }).strict(), failure]),
});
export const botsDisable = defineRpc({
  name: "bots.disable", input: BotStatusRowSchema.pick({ appId: true, generation: true, inFlightGeneration: true }).extend({ confirmed: z.literal(true) }).strict(),
  output: z.discriminatedUnion("ok", [z.object({ ok: z.literal(true) }).strict(), failure]),
});
