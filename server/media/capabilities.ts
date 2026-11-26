import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import {
  G_CAPABILITIES_MAX_BYTES,
  G_CAPABILITIES_PATH,
  parseGCapabilities,
  type GBindingDeclaration,
  type GCapabilitiesLoadResult,
  type GCapabilitiesV1,
} from "../../shared/g-common.ts";
import type { Binding } from "../../shared/state.ts";
import { logDiagnostic } from "../diag/log.ts";

export type MediaCapability = "receive_media" | "send_file";

export type MediaApproval = {
  declaration: GCapabilitiesV1;
  declarationBinding: GBindingDeclaration;
  binding: Binding;
};

export interface MediaCapabilitySource {
  load(current?: () => boolean): Promise<void>;
  snapshot(): GCapabilitiesLoadResult;
  approve(binding: Binding, appId: string, capability: MediaCapability): MediaApproval | null;
}

async function readDeclaration(root: string): Promise<string | undefined | "invalid"> {
  if (!isAbsolute(root)) return "invalid";
  let canonicalRoot: string;
  try {
    canonicalRoot = await realpath(root);
  } catch {
    return undefined;
  }
  const path = join(canonicalRoot, ...G_CAPABILITIES_PATH.split("/"));
  let file;
  try {
    file = await lstat(path, { bigint: true });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    return "invalid";
  }
  if (!file.isFile() || file.isSymbolicLink() || file.size > BigInt(G_CAPABILITIES_MAX_BYTES)) return "invalid";
  try {
    const canonicalFile = await realpath(path);
    const rel = relative(canonicalRoot, canonicalFile);
    if (rel === "" || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) return "invalid";
    const handle = await open(canonicalFile, "r");
    try {
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile() || opened.size > BigInt(G_CAPABILITIES_MAX_BYTES)) return "invalid";
      const buffer = Buffer.alloc(Number(opened.size) + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      if (offset > G_CAPABILITIES_MAX_BYTES) return "invalid";
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, offset));
    } finally {
      await handle.close();
    }
  } catch {
    return "invalid";
  }
}

// G1 reads the operator-installed declaration once per plugin load. Missing
// disables media; a malformed file records one closed diagnostic.
export function createMediaCapabilities(root: string): MediaCapabilitySource {
  let current: GCapabilitiesLoadResult = { status: "disabled" };
  let loaded = false;
  return {
    async load(isCurrent = () => true) {
      if (loaded) return;
      const raw = await readDeclaration(root);
      if (loaded || !isCurrent()) return;
      if (raw === "invalid") {
        current = { status: "invalid", diagnostic: { operation: "load-capabilities", code: "G_CONFIG_INVALID" } };
        logDiagnostic("G_CONFIG_INVALID", { operation: "load-capabilities" });
      } else {
        current = parseGCapabilities(raw);
        if (current.status === "invalid") {
          logDiagnostic("G_CONFIG_INVALID", { operation: "load-capabilities" });
        }
      }
      loaded = true;
    },
    snapshot() {
      return current;
    },
    approve(binding, appId, capability) {
      if (current.status !== "loaded") return null;
      const { declaration } = current;
      if (declaration.appId !== appId) return null;
      const declarationBinding = declaration.bindings.find(entry =>
        entry.agentId === binding.agentId && entry.chatId === binding.chatId && entry.boundAt === binding.boundAt);
      if (!declarationBinding) return null;
      const granted = declaration.capabilities.some(entry =>
        entry.bindingId === declarationBinding.bindingId && entry.capability === capability);
      if (!granted) return null;
      return { declaration, declarationBinding, binding };
    },
  };
}
