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
import { AUTO_DIRECTORY_KEY, BotDirsConfigSchema } from "../../shared/provision.ts";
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
  const read = async (agentId: string) => { try { return await host.read(agentId); } catch { return { kind: "unknown" as const }; } };
  // A reserved ID may already exist, even when local configuration is no longer usable.
  let result = op.plannedAgentId ? await read(op.plannedAgentId) : undefined;
  let config: AgentConfig;
  try {
    if (op.plannedAgentId && (!op.agentIdempotencyKey || op.agentOwnerOpenId !== verified.ownerOpenId)) throw new Error("Incomplete reservation");
    if (op.profileId !== profile.id || op.profileFingerprint !== profileFingerprint(profile.config)) throw new Error("Profile changed");
    config = mapProfile(profile.config);
    const dirs = BotDirsConfigSchema.parse(input.directories);
    if (!op.directoryFingerprint || op.directoryFingerprint !== directoryFingerprint(dirs)) throw new Error("Directory configuration changed");
    // Legacy records lack a key. Only a unique path candidate may be checked;
    // a case-fold collision cannot identify which entry the user selected.
    const candidates = op.directoryKey ? [] : dirs.directories.filter(entry =>
      process.platform === "win32" ? entry.path.toLowerCase() === op.cwd.toLowerCase() : entry.path === op.cwd);
    if (candidates.length > 1) throw new Error("Ambiguous legacy directory");
    const preset = op.directoryKey && op.directoryKey !== AUTO_DIRECTORY_KEY
      ? dirs.directories.find(entry => entry.key === op.directoryKey)
      : candidates[0];
    if (preset) {
      const configured = await validatePresetDirectory(preset.path);
      const selected = await validatePresetDirectory(op.cwd);
      if (configured !== selected) throw new Error("Directory configuration changed");
    } else if ((!op.directoryKey || op.directoryKey === AUTO_DIRECTORY_KEY) && dirs.autoCreateRoot && await planAutoDirectory(dirs.autoCreateRoot, op.name, op.id) === op.cwd) {
      await createAutoDirectory(dirs.autoCreateRoot, op.cwd, op.id, !!op.plannedAgentId);
    } else throw new Error("Directory configuration changed");
  } catch (error) {
    if (op.plannedAgentId) await ownership.updateOperations(draft => {
      const current = draft.operations[op.id];
      if (!current || current.phase !== op.phase || current.plannedAgentId !== op.plannedAgentId || current.appId !== verified.appId || current.agentOwnerOpenId !== op.agentOwnerOpenId || current.agentIdempotencyKey !== op.agentIdempotencyKey) throw new Error("Reservation changed");
      current.phase = "needs_reconciliation"; current.errorCode = "AGENT_LOCAL_INVALID";
    });
    throw error;
  }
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
  if (!result) result = await read(op.plannedAgentId);
  if (result.kind === "absent" && fresh) {
    try { await host.create({ agentId: op.plannedAgentId, idempotencyKey: op.agentIdempotencyKey, cwd: op.cwd, title: op.name,
      background: true, config, operationId: op.id, appId: verified.appId, ownerOpenId: verified.ownerOpenId }); } catch { /* Readback determines the result. */ }
    result = await read(op.plannedAgentId);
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
