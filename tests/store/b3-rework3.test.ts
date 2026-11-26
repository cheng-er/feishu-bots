import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BotOperationsStore } from "../../server/store/bot-operations.ts";
import { BotCatalogStore, AgentOwnership } from "../../server/store/bot-catalog.ts";
import { StateStore } from "../../server/store/state-store.ts";
import { planAutoDirectory } from "../../server/store/provision-directory.ts";
import {
  directoryFingerprint, mapProfile, profileFingerprint, provisionAgent,
  type AgentReadback, type ProvisionAgentHost,
} from "../../server/paseo/provision-agent.ts";

const profile = { id: "low", config: { provider: "codex", model: "model" } };
const verified = { operationId: "op1", appId: "cli_app", ownerOpenId: "owner" };
const scenarios = [
  { name: "R10 two preset entries, no reservation", auto: false, reserved: false },
  { name: "R11 a preset overlaps the automatic path, existing reservation", auto: true, reserved: true },
  { name: "R12 a preset overlaps the automatic path, no reservation", auto: true, reserved: false },
];

for (const { name, auto, reserved } of scenarios) {
  test(`B3-返工3 ${name}: missing directory key persists reconciliation`, async () => {
    const root = await mkdtemp(join(tmpdir(), "b3-missing-key-"));
    let operations = new BotOperationsStore({ root });
    const catalog = new BotCatalogStore({ root });
    const legacy = new StateStore({ root });
    try {
      await operations.load();
      await catalog.load();
      await legacy.load();
      const cwd = auto ? await planAutoDirectory(root, "Bot", verified.operationId) : join(root, "work");
      await mkdir(cwd);
      const preset = { key: "work", name: "Work", path: cwd };
      const directories = {
        version: 1 as const,
        directories: auto ? [preset] : [preset, { ...preset, key: "other", name: "Other" }],
        ...(auto ? { autoCreateRoot: root } : {}),
      };
      const reservation = reserved
        ? { plannedAgentId: "agent-1", agentIdempotencyKey: "key-1", agentOwnerOpenId: verified.ownerOpenId }
        : {};
      await operations.update(draft => {
        draft.operations.op1 = {
          id: verified.operationId, appId: verified.appId, managerAppId: "cli_manager",
          managerOwnerOpenId: "manager", formMessageId: "form", name: "Bot", description: "",
          phase: reserved ? "creating_agent" : "verifying_owner", cwd, profileId: profile.id,
          profileFingerprint: profileFingerprint(profile.config), directoryFingerprint: directoryFingerprint(directories),
          ...reservation,
        };
      });
      await operations.close();
      operations = new BotOperationsStore({ root });
      await operations.load();
      assert.equal(operations.get().operations.op1.directoryKey, undefined);

      const reads: string[] = [];
      let creates = 0;
      let agent: AgentReadback | undefined = reserved ? {
        id: "agent-1", cwd, config: mapProfile(profile.config), background: true, archived: false,
        operationId: verified.operationId, appId: verified.appId, ownerOpenId: verified.ownerOpenId,
      } : undefined;
      const host: ProvisionAgentHost = {
        async read(id) {
          reads.push(id);
          return agent ? { kind: "found", agent } : { kind: "absent" };
        },
        async create(request) {
          creates++;
          agent = { ...request, id: request.agentId, archived: false };
        },
      };
      const ownership = new AgentOwnership({ operations, catalog, legacy });
      const outcome = await provisionAgent({
        operations, ownership, host, verified, profile, directories, newId: () => "agent-1",
      }).catch((error: unknown) => error);

      await operations.close();
      operations = new BotOperationsStore({ root });
      await operations.load();
      const operation = operations.get().operations.op1;
      assert.equal(operation.phase, "needs_reconciliation");
      assert.equal(operation.errorCode, "AGENT_DIRECTORY_KEY_MISSING");
      assert.equal(operation.directoryKey, undefined);
      assert.equal(operation.plannedAgentId, reservation.plannedAgentId);
      assert.equal(operation.agentIdempotencyKey, reservation.agentIdempotencyKey);
      assert.equal(operation.agentOwnerOpenId, reservation.agentOwnerOpenId);
      assert.ok(outcome instanceof Error);
      assert.deepEqual(reads, reserved ? ["agent-1"] : []);
      assert.equal(creates, 0);
      if (auto) await assert.rejects(stat(join(cwd, ".feishu-bot-operation")), { code: "ENOENT" });
    } finally {
      await operations.close();
      await catalog.close();
      await legacy.close();
      await rm(root, { recursive: true, force: true });
    }
  });
}
