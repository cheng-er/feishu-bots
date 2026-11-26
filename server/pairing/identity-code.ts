import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { ProvisionIdentityOperation } from "../core/feishu-identity.ts";

export function hashProvisionIdentity(op: ProvisionIdentityOperation, suffix: string): string {
  return createHash("sha256").update(JSON.stringify(["provision-identity-v1", op.id, op.appId,
    op.managerAppId, op.managerOwnerOpenId, op.managerVerifiedAt, op.creatorOpenId ?? null, suffix.toLowerCase()])).digest("hex");
}

export function generateIdentityCode(appId: string): { id: string; codeText: string; codeHash: string } {
  const lowerHex = randomBytes(12).toString("hex");
  return { id: randomUUID(), codeText: `F6-ID ${lowerHex}`, codeHash: hashIdentityCode(appId, lowerHex) };
}

export function hashIdentityCode(appId: string, suffix: string): string {
  return createHash("sha256").update(`f6-identity-v1:${appId}:${suffix.toLowerCase()}`).digest("hex");
}
