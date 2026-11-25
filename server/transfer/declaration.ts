import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import {
  G_CAPABILITIES_MAX_BYTES,
  G_CAPABILITIES_PATH,
  parseGCapabilities,
  type GCapabilitiesLoadResult,
  type GCapabilitiesV1,
  type GBindingDeclaration,
  type GRoleSlot,
  type GRoute,
} from "../../shared/g-common.ts";

async function ifPresent<T>(operation: Promise<T>): Promise<T | undefined> {
  try {
    return await operation;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
}

async function inspectPath(path: string, kind: "directory" | "file") {
  const stat = await ifPresent(lstat(path, { bigint: true }));
  if (!stat) return;
  const expectedType = kind === "directory" ? stat.isDirectory() : stat.isFile();
  if (!expectedType || stat.isSymbolicLink() || relative(path, await realpath(path)) !== "") {
    throw new Error("Unexpected declaration path");
  }
  return stat;
}

function sameFile(first: { dev: bigint; ino: bigint }, second: { dev: bigint; ino: bigint }) {
  return first.dev === second.dev && first.ino === second.ino;
}

// Reads the operator-installed capabilities file with the same path checks as the F7
// registry reader. Returns undefined when the file is absent.
async function readDeclaration(root: string, signal?: AbortSignal): Promise<string | undefined> {
  if (!isAbsolute(root) || (process.platform === "win32" && !/^(?:\\\\\?\\)?[a-z]:[\\/]/i.test(root))) {
    throw new Error("Declaration root must be absolute");
  }
  const canonicalRoot = await ifPresent(realpath(root));
  if (!canonicalRoot) return;
  if (!(await lstat(canonicalRoot)).isDirectory()) throw new Error("Declaration root must be a directory");
  const directory = join(canonicalRoot, "extensions");
  const directoryBefore = await inspectPath(directory, "directory");
  if (!directoryBefore) return;
  const path = join(canonicalRoot, G_CAPABILITIES_PATH);
  const fileBefore = await inspectPath(path, "file");
  if (!fileBefore) return;
  if (fileBefore.size > G_CAPABILITIES_MAX_BYTES) throw new Error("Declaration exceeds size limit");

  signal?.throwIfAborted();
  const handle = await open(path, "r");
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || opened.size > G_CAPABILITIES_MAX_BYTES || !sameFile(opened, fileBefore)) {
      throw new Error("Unexpected opened declaration file");
    }
    const directoryNow = await inspectPath(directory, "directory");
    const fileNow = await inspectPath(path, "file");
    if (!directoryNow || !sameFile(directoryNow, directoryBefore) || !fileNow || !sameFile(fileNow, opened)) {
      throw new Error("Declaration path changed during open");
    }

    const buffer = Buffer.alloc(G_CAPABILITIES_MAX_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > G_CAPABILITIES_MAX_BYTES) throw new Error("Declaration exceeds size limit");
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, offset));
  } finally {
    await handle.close();
  }
}

// The operator declaration is read once per plugin contribution, like the F7 registry.
export async function loadTransferDeclaration(root: string, signal?: AbortSignal): Promise<GCapabilitiesLoadResult> {
  if (signal?.aborted) return { status: "disabled" };
  try {
    const json = await readDeclaration(root, signal);
    if (signal?.aborted || json === undefined) return { status: "disabled" };
    return parseGCapabilities(json);
  } catch {
    if (signal?.aborted) return { status: "disabled" };
    return { status: "invalid", diagnostic: { operation: "load-capabilities", code: "G_CONFIG_INVALID" } };
  }
}

export function transferBinding(declaration: GCapabilitiesV1, agentId: string): GBindingDeclaration | undefined {
  return declaration.bindings.find(binding => binding.agentId === agentId);
}

export function hasTransferGrant(declaration: GCapabilitiesV1, bindingId: string): boolean {
  return declaration.capabilities.some(grant => grant.bindingId === bindingId && grant.capability === "transfer");
}

export function transferRoute(declaration: GCapabilitiesV1, routeId: string, bindingId: string): GRoute | undefined {
  return declaration.routes.find(route => route.routeId === routeId && route.sourceBindingId === bindingId);
}

export function declaredSlot(declaration: GCapabilitiesV1, slotId: string): GRoleSlot | undefined {
  return declaration.roleSlots.find(slot => slot.slotId === slotId);
}

export function transferRouteIds(declaration: GCapabilitiesV1): string[] {
  return declaration.routes.map(route => route.routeId);
}

export function approvedTransferAgent(declaration: GCapabilitiesV1, agentId: string): boolean {
  const binding = transferBinding(declaration, agentId);
  if (!binding || !hasTransferGrant(declaration, binding.bindingId)) return false;
  return declaration.routes.some(route => route.sourceBindingId === binding.bindingId);
}
