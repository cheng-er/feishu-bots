import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { errorCodes } from "./errors.ts";
import { BindingSchema } from "./state.ts";

const failure = z.object({ ok: z.literal(false), code: z.enum(errorCodes) }).strict();
const id = z.string().min(1).max(128);
const isoTime = z.string().min(1).max(40);

export const status = defineRpc({
  name: "status",
  input: z.object({}).strict(),
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), state: z.enum(["stopped", "not_configured", "starting", "running", "error"]),
      code: z.enum(errorCodes).nullable(), bindings: z.number().int().nonnegative(),
      pendingJobs: z.number().int().nonnegative() }).strict(),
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
export const AppIdSchema = z.string().regex(/^cli_[A-Za-z0-9]{1,60}$/);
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
