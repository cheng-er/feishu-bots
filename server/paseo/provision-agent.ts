import { createHash } from "node:crypto";
import { z } from "zod";

const jsonRecord = z.record(z.string(), z.json());
const profileSchema = z.object({
  id: z.string().optional(), name: z.string().optional(), icon: z.string().optional(), color: z.string().optional(), notes: z.string().optional(),
  provider: z.string().min(1).refine(value => !value.includes("/")), model: z.string().min(1).optional(),
  modeId: z.string().min(1).optional(), thinkingOptionId: z.string().min(1).optional(),
  options: jsonRecord.optional(), featureValues: jsonRecord.optional(),
}).strict();
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
export function profileFingerprint(input: unknown): string {
  return createHash("sha256").update(canonical(profileSchema.parse(input))).digest("hex");
}
export function directoryFingerprint(input: unknown): string {
  return createHash("sha256").update(canonical(BotDirsConfigSchema.parse(input))).digest("hex");
}
export function mapProfile(input: unknown) {
  const p = profileSchema.parse(input);
  const options = p.options || p.featureValues ? { ...p.featureValues, ...p.options } : undefined;
  return { provider: p.model ? `${p.provider}/${p.model}` : p.provider,
    ...(p.modeId ? { modeId: p.modeId } : {}), ...(p.thinkingOptionId ? { thinkingOptionId: p.thinkingOptionId } : {}),
    ...(options ? { options } : {}) };
}

import { randomUUID } from "node:crypto";
import { BotDirsConfigSchema } from "../../shared/provision.ts";
import type { BotOperationsStore, BotSetupOperation } from "../store/bot-operations.ts";
import type { AgentOwnership } from "../store/bot-catalog.ts";
import { createAutoDirectory, planAutoDirectory, validatePresetDirectory } from "../store/provision-directory.ts";

type AgentConfig = ReturnType<typeof mapProfile>;
export type AgentReadback = { id: string; cwd: string; config: AgentConfig; background: boolean; archived: boolean;
  operationId: string; appId: string; ownerOpenId: string };
export interface ProvisionAgentHost {
  read(agentId: string): Promise<{ kind: "found"; agent: AgentReadback } | { kind: "absent" } | { kind: "unknown" }>;
  create(request: { agentId: string; idempotencyKey: string; cwd: string; title: string; background: true; config: AgentConfig;
    operationId: string; appId: string; ownerOpenId: string }): Promise<void>;
}
export interface ProvisionAgentInput {
  operations: BotOperationsStore;
  ownership: Pick<AgentOwnership, "updateOperations">;
  host: ProvisionAgentHost;
  // This is a trusted result of M3c, not a card payload or the registerApp candidate.
  verified: { operationId: string; appId: string; ownerOpenId: string };
  profile: { id: string; config: unknown };
  directories: unknown;
  newId?: () => string;
}
export type ProvisionAgentResult = { kind: "ready"; target: { agentId: string; cwd: string; ownerOpenId: string; profileId: string } } |
  { kind: "needs_reconciliation" };
const running = new WeakMap<BotOperationsStore, Set<string>>();
export async function provisionAgent(input: ProvisionAgentInput): Promise<ProvisionAgentResult> {
  const active = running.get(input.operations) ?? new Set<string>();
  running.set(input.operations, active);
  const id = input.verified.operationId;
  if (active.has(id)) throw new Error("Agent provisioning already running");
  active.add(id);
  try { return await provisionOnce(input); } finally { active.delete(id); }
}
async function provisionOnce(input: ProvisionAgentInput): Promise<ProvisionAgentResult> {
  const { operations, ownership, host, verified, profile } = input;
  let op = operations.get().operations[verified.operationId];
  if (!op || op.appId !== verified.appId || !verified.ownerOpenId ||
      !["verifying_owner", "creating_agent", "needs_reconciliation"].includes(op.phase) ||
      (op.phase === "needs_reconciliation" && !op.plannedAgentId) ||
      (op.agentOwnerOpenId && op.agentOwnerOpenId !== verified.ownerOpenId)) throw new Error("Invalid verified operation");
  if (op.profileId !== profile.id || op.profileFingerprint !== profileFingerprint(profile.config)) throw new Error("Profile changed");
  const config = mapProfile(profile.config);
  const dirs = BotDirsConfigSchema.parse(input.directories);
  if (!op.directoryFingerprint || op.directoryFingerprint !== directoryFingerprint(dirs)) throw new Error("Directory configuration changed");
  const preset = dirs.directories.find(entry => entry.path === op.cwd);
  if (preset) await validatePresetDirectory(op.cwd);
  else if (dirs.autoCreateRoot && await planAutoDirectory(dirs.autoCreateRoot, op.name, op.id) === op.cwd) {
    await createAutoDirectory(dirs.autoCreateRoot, op.cwd, op.id, !!op.plannedAgentId);
  } else throw new Error("Directory configuration changed");
  let fresh = false;
  if (!op.plannedAgentId) {
    const agentId = (input.newId ?? randomUUID)();
    const key = randomUUID();
    await ownership.updateOperations(draft => {
      const current = draft.operations[op.id];
      if (!current || current.phase !== "verifying_owner" || current.appId !== verified.appId || current.plannedAgentId) throw new Error("Operation changed");
      current.plannedAgentId = agentId; current.agentIdempotencyKey = key; current.agentOwnerOpenId = verified.ownerOpenId;
      current.phase = "creating_agent"; delete current.errorCode;
    });
    fresh = true; op = operations.get().operations[op.id];
  }
  if (!op.plannedAgentId || !op.agentIdempotencyKey || op.agentOwnerOpenId !== verified.ownerOpenId) throw new Error("Incomplete reservation");
  const read = async () => { try { return await host.read(op.plannedAgentId!); } catch { return { kind: "unknown" as const }; } };
  let result = await read();
  if (result.kind === "absent" && fresh) {
    try { await host.create({ agentId: op.plannedAgentId, idempotencyKey: op.agentIdempotencyKey, cwd: op.cwd, title: op.name,
      background: true, config, operationId: op.id, appId: verified.appId, ownerOpenId: verified.ownerOpenId }); } catch { /* Readback determines the result. */ }
    result = await read();
  }
  if (result.kind === "found" && matches(result.agent, op, verified, config)) {
    await ownership.updateOperations(draft => {
      const current = draft.operations[op.id];
      if (!current || current.plannedAgentId !== op.plannedAgentId || current.appId !== verified.appId || current.agentOwnerOpenId !== verified.ownerOpenId) throw new Error("Reservation changed");
      current.phase = "creating_agent"; delete current.errorCode;
    });
    return { kind: "ready", target: { agentId: op.plannedAgentId, cwd: op.cwd, ownerOpenId: verified.ownerOpenId, profileId: op.profileId } };
  }
  await ownership.updateOperations(draft => {
    const current = draft.operations[op.id];
    if (!current || current.plannedAgentId !== op.plannedAgentId) throw new Error("Reservation changed");
    current.phase = "needs_reconciliation"; current.errorCode = "AGENT_UNKNOWN";
  });
  return { kind: "needs_reconciliation" };
}
function matches(agent: AgentReadback, op: BotSetupOperation, verified: ProvisionAgentInput["verified"], config: AgentConfig): boolean {
  return agent.id === op.plannedAgentId && agent.cwd === op.cwd && agent.background === true && agent.archived === false &&
    agent.operationId === op.id && agent.appId === verified.appId && agent.ownerOpenId === verified.ownerOpenId &&
    canonical(agent.config) === canonical(config);
}
