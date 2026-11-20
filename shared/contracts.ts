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

export const bindingsList = defineRpc({
  name: "bindings.list",
  input: z.object({}).strict(),
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), bindings: z.array(BindingSchema).max(500),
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
