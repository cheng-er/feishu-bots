import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { errorCodes } from "./errors.ts";

export const status = defineRpc({
  name: "status",
  input: z.object({}).strict(),
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), state: z.enum(["stopped", "not_configured", "starting", "running", "error"]),
      code: z.enum(errorCodes).nullable(), bindings: z.number().int().nonnegative(),
      pendingJobs: z.number().int().nonnegative() }).strict(),
    z.object({ ok: z.literal(false), code: z.enum(errorCodes) }).strict(),
  ]),
});
