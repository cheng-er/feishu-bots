import type { ErrorCode } from "../../shared/errors.ts";
import { UserFacingError } from "../core/errors.ts";
import { logDiagnostic } from "../diag/log.ts";
import { StoreCorruptError } from "./files.ts";

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "ENOENT";
}

/**
 * Coordinates corrupt sidecar backup state so a damaged file is never overwritten
 * until its original bytes have been moved to `.corrupt-<timestamp>` (or vanished).
 */
export class CorruptSidecarTracker {
  private pendingBackup = false;
  private readonly path: string;
  private readonly operationPrefix: string;
  private readonly move: (from: string, to: string) => Promise<void>;

  constructor(path: string, operationPrefix: string, move: (from: string, to: string) => Promise<void>) {
    this.path = path;
    this.operationPrefix = operationPrefix;
    this.move = move;
  }

  async tryBackup(): Promise<boolean> {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    try {
      await this.move(this.path, `${this.path}.corrupt-${stamp}`);
      this.pendingBackup = false;
      return true;
    } catch (error) {
      if (isMissingFile(error)) {
        this.pendingBackup = false;
        return true;
      }
      this.pendingBackup = true;
      logDiagnostic("INTERNAL", { operation: `${this.operationPrefix}.backup` });
      return false;
    }
  }

  async handleCorruptLoad(error: unknown): Promise<void> {
    if (error instanceof UserFacingError && error.code === "STOPPED") throw error;
    const code: ErrorCode = error instanceof StoreCorruptError ? "STORE_CORRUPT" : "INTERNAL";
    logDiagnostic(code, { operation: `${this.operationPrefix}.load` });
    await this.tryBackup();
  }

  clear(): void {
    this.pendingBackup = false;
  }

  async ensureBackedUpBeforeOverwrite(wasLoaded: boolean): Promise<void> {
    if (!this.pendingBackup) return;
    if (!wasLoaded || !(await this.tryBackup())) {
      throw new Error(`Corrupt ${this.operationPrefix} sidecar backup failed`);
    }
  }
}
