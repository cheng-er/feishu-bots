import { rename } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { AppIdSchema } from "../../shared/state.ts";
import { UserFacingError } from "../core/errors.ts";
import { logDiagnostic } from "../diag/log.ts";
import { WriteChain } from "./chain.ts";
import { atomicWrite, readJsonStrict, StateWriteFence, STORE_RENAME_DELAYS } from "./files.ts";
import { ensureDir } from "./paths.ts";
import { CorruptSidecarTracker } from "./sidecar-backup.ts";
import type { StateStore } from "./state-store.ts";

export const PIN_CONFIG_FILE = "pin-needs-configuration.v1.json";

const PinConfigEntrySchema = z.object({
  appId: AppIdSchema,
  agentId: z.string().min(1).max(128),
  chatId: z.string().min(1).max(128),
  boundAt: z.string().min(1).max(40),
  templateId: z.string().min(1).max(128),
  instanceKey: z.string().min(1).max(128),
}).strict();

const PinConfigStateSchema = z.object({
  version: z.literal(1),
  entries: z.array(PinConfigEntrySchema).max(200),
}).strict();

export type PinConfigEntry = z.infer<typeof PinConfigEntrySchema>;
type PinConfigState = z.infer<typeof PinConfigStateSchema>;

function sameEntry(a: PinConfigEntry, b: PinConfigEntry): boolean {
  return a.appId === b.appId && a.agentId === b.agentId && a.chatId === b.chatId &&
    a.boundAt === b.boundAt && a.templateId === b.templateId && a.instanceKey === b.instanceKey;
}

export class PinConfigStore {
  private readonly root: string;
  private readonly path: string;
  private readonly chain = new WriteChain();
  private readonly fence: StateWriteFence;
  private readonly corrupt: CorruptSidecarTracker;
  private state: PinConfigState | null = null;

  constructor({ root }: { root: string }) {
    this.root = root;
    this.path = join(root, PIN_CONFIG_FILE);
    this.fence = new StateWriteFence(this.path);
    this.corrupt = new CorruptSidecarTracker(this.path, "pinConfig", rename);
  }

  private async reload(): Promise<void> {
    await this.fence.beforeLoad();
    try {
      this.state = await readJsonStrict(this.path, PinConfigStateSchema) ?? { version: 1, entries: [] };
      this.corrupt.clear();
    } catch (error) {
      await this.corrupt.handleCorruptLoad(error);
      this.state = { version: 1, entries: [] };
    }
  }

  load(): Promise<void> {
    return this.chain.run(async () => {
      try {
        await this.reload();
      } catch (error) {
        this.state = null;
        throw error;
      }
    });
  }

  set(entry: PinConfigEntry, needed: boolean, beforePublish?: () => void): Promise<void> {
    return this.chain.run(async () => {
      this.fence.assertOpen();
      const wasLoaded = this.state !== null;
      if (!this.state) await this.reload();
      const parsed = PinConfigEntrySchema.parse(entry);
      const exists = this.state!.entries.some(row => sameEntry(row, parsed));
      if (needed === exists) return;
      const nextEntries = needed
        ? [...this.state!.entries.slice(-199), parsed]
        : this.state!.entries.filter(row => !sameEntry(row, parsed));
      const next = PinConfigStateSchema.parse({ version: 1, entries: nextEntries });
      beforePublish?.();
      await this.corrupt.ensureBackedUpBeforeOverwrite(wasLoaded);
      await ensureDir(this.root);
      await atomicWrite(this.path, JSON.stringify(next), this.fence, beforePublish, { renameDelays: STORE_RENAME_DELAYS });
      this.fence.assertOpen();
      this.state = next;
    });
  }

  close(): Promise<void> {
    return this.fence.close();
  }

  drain(): Promise<void> {
    return this.chain.drain();
  }
}

export async function migrateLegacyRootPinConfig(
  stateStore: StateStore,
  pinConfig: PinConfigStore,
  guard?: () => void,
): Promise<void> {
  const rows = (stateStore.get().gCardInstances ?? []).filter(card => card.pin === "needs_configuration");
  if (!rows.length) return;
  try {
    await pinConfig.load();
    for (const row of rows) {
      await pinConfig.set({
        appId: row.appId, agentId: row.agentId, chatId: row.chatId,
        boundAt: row.boundAt, templateId: row.templateId, instanceKey: row.instanceKey,
      }, true, guard);
    }
  } catch (error) {
    if (error instanceof UserFacingError && error.code === "STOPPED") throw error;
    logDiagnostic("INTERNAL", { operation: "pinConfig.migrate" });
    return;
  }
  await stateStore.update(draft => {
    guard?.();
    for (const card of draft.gCardInstances ?? []) {
      if (card.pin === "needs_configuration") card.pin = "unconfirmed";
    }
  }, guard);
}
