import type { GCapabilitiesV1, GTransferInput } from "../../shared/g-common.ts";
import { gInputFingerprint, gRequestKey, matchGRequest } from "../../shared/g-common.ts";
import {
  G_TRANSFER_OPERATION,
  G_TRANSFER_RECORD_LIMIT,
  formatTemplate,
  renderTransferCard,
  transferCardUuid,
  transferMessageId,
  type GTransferRecord,
  type GTransferResult,
  type GTransferScope,
  type GTransferState,
} from "../../shared/g-transfer.ts";
import { UserFacingError } from "../core/errors.ts";
import { logDiagnostic } from "../diag/log.ts";
import { isConnectionError } from "../paseo/agents.ts";
import { authorizeSource, checkSession, currentBinding, resolveTarget, slotLabel, type TransferRejectionCode } from "./plan.ts";
import { declaredRoleSlots, type RoleSlotSource } from "./slots.ts";
import { transferResultText } from "./result.ts";
import type { TransferCardSender, TransferPort, TransferSession, TransferStore, TransferTexts } from "./types.ts";

const rejectionCodes = new Set<string>([
  "G_INVALID_DATA", "G_NOT_AUTHORIZED", "G_REQUEST_CONFLICT", "G_BUSY", "NOT_CONFIGURED", "STOPPED", "INTERNAL",
  "AGENT_GONE", "PASEO_UNAVAILABLE", "FEISHU_AUTH", "FEISHU_RATE_LIMIT", "FEISHU_REJECTED", "FEISHU_UNAVAILABLE",
]);

function isRejectionCode(code: string): code is TransferRejectionCode {
  return rejectionCodes.has(code);
}

function rejectionFor(error: unknown): TransferRejectionCode {
  if (error instanceof UserFacingError) return isRejectionCode(error.code) ? error.code : "INTERNAL";
  return isConnectionError(error) ? "PASEO_UNAVAILABLE" : "INTERNAL";
}

export interface TransferCall {
  agentId: string;
  input: GTransferInput;
  signal?: AbortSignal;
}

export interface TransferOutcome {
  result: GTransferResult;
  text: string;
  target: string | null;
}

export interface TransferControllerDeps {
  store: TransferStore;
  readSession(): TransferSession;
  getDeclaration(): GCapabilitiesV1 | undefined;
  slots?: RoleSlotSource;
  agent: TransferPort;
  sendCard: TransferCardSender;
  texts(): TransferTexts;
  sha256(text: string): string;
}

type Admission =
  | { kind: "new" }
  | { kind: "reuse"; state: GTransferState }
  | { kind: "conflict" }
  | { kind: "busy" }
  | { kind: "unavailable" };

const UNCERTAIN: GTransferResult = { status: "uncertain", code: "SEND_UNCERTAIN", retryAfterMs: null };

export function createTransferController(deps: TransferControllerDeps) {
  // One request ID in flight per contribution. The store still guards cross-process writes.
  const inFlight = new Map<string, string>();

  function outcome(result: GTransferResult, target: string | null): TransferOutcome {
    return { result, text: transferResultText(result, target, deps.texts()), target };
  }

  function rejected(code: TransferRejectionCode): GTransferResult {
    return { status: "rejected", code, retryAfterMs: null };
  }

  function safeSession(): TransferSession {
    try {
      return deps.readSession();
    } catch {
      return { kind: "stopped" };
    }
  }

  function readRecords(): GTransferRecord[] | null {
    try {
      return deps.store.get().gTransferRequests ?? [];
    } catch {
      return null;
    }
  }

  function reuseOutcome(state: GTransferState, label: string): TransferOutcome {
    switch (state.status) {
      case "confirmed": return outcome({ status: "confirmed" }, label);
      case "rejected":
        return outcome({ status: "rejected", code: state.code, retryAfterMs: state.retryAfterMs }, null);
      case "uncertain": return outcome(UNCERTAIN, null);
      case "queued": return outcome({ status: "queued" }, null);
      // The caller settles an abandoned intent before returning.
      case "started": return outcome(UNCERTAIN, null);
    }
  }

  async function settle(key: string, fingerprint: string, state: GTransferState): Promise<void> {
    try {
      await deps.store.update(draft => {
        const rows = draft.gTransferRequests ?? (draft.gTransferRequests = []);
        const row = rows.find(entry => gRequestKey(entry.scope) === key);
        if (!row || row.fingerprint !== fingerprint) return;
        row.state = state;
      });
    } catch {
      // The truthful transfer outcome was already obtained; never turn a late state
      // write failure into a second submission.
      logDiagnostic("INTERNAL", { operation: "g3.transfer.settle" });
    }
  }

  async function admit(key: string, fingerprint: string, scope: GTransferScope): Promise<Admission> {
    let admission: Admission = { kind: "unavailable" };
    try {
      await deps.store.update(draft => {
        const rows = draft.gTransferRequests ?? (draft.gTransferRequests = []);
        const existing = rows.find(row => gRequestKey(row.scope) === key);
        if (existing) {
          admission = existing.fingerprint === fingerprint
            ? { kind: "reuse", state: existing.state } : { kind: "conflict" };
          return;
        }
        if (rows.length >= G_TRANSFER_RECORD_LIMIT) {
          const oldestSettled = rows.findIndex(row => row.state.status !== "started");
          if (oldestSettled < 0) {
            admission = { kind: "busy" };
            return;
          }
          rows.splice(oldestSettled, 1);
        }
        rows.push({ scope, fingerprint, state: { status: "started" } });
        admission = { kind: "new" };
      });
    } catch {
      admission = { kind: "unavailable" };
    }
    return admission;
  }

  async function sendReceipt(scope: GTransferScope, label: string, signal: AbortSignal | undefined): Promise<void> {
    const checked = checkSession(safeSession());
    if (!checked.ok) return;
    const session = checked.session;
    if (session.appId !== scope.appId) return;
    if (currentBinding(session, scope) === null) return;
    const card = renderTransferCard(formatTemplate(deps.texts().transferSent, { target: label }));
    try {
      const sent = await deps.sendCard(scope.chatId, card, transferCardUuid(scope.requestId), signal ?? new AbortController().signal);
      if (sent.kind === "sent") return;
      logDiagnostic(sent.kind === "rate_limited" ? "FEISHU_RATE_LIMIT"
        : sent.kind === "rejected" ? "FEISHU_REJECTED" : "FEISHU_UNAVAILABLE", { operation: "g3.transferCard" });
    } catch (error) {
      logDiagnostic(error instanceof UserFacingError && error.code === "STOPPED" ? "STOPPED" : "INTERNAL",
        { operation: "g3.transferCard" });
    }
  }

  async function executeAdmitted(
    call: TransferCall, declaration: GCapabilitiesV1, slots: RoleSlotSource,
    scope: GTransferScope, key: string, fingerprint: string, label: string,
    route: { targetSlotId: string }, generation: number,
  ): Promise<TransferOutcome> {    const records = readRecords();
    if (records === null) return outcome(rejected("STOPPED"), null);
    const existing = records.find(row => gRequestKey(row.scope) === key);
    if (existing) {
      const match = matchGRequest(existing, key, fingerprint);
      if (match.status === "conflict") return outcome(rejected("G_REQUEST_CONFLICT"), null);
      if (match.status === "reuse") {
        if (match.state.status === "started") {
          await settle(key, fingerprint, UNCERTAIN);
          return outcome(UNCERTAIN, null);
        }
        return reuseOutcome(match.state, label);
      }
    }

    const target = resolveTarget(declaration, route, call.agentId, slots);
    if (!target.ok) return outcome(rejected(target.code), null);

    let snapshot: { archived: boolean; busy: boolean } | null;
    try {
      snapshot = await deps.agent.snapshot(target.slot.agentId, call.signal);
    } catch (error) {
      return outcome(rejected(rejectionFor(error)), null);
    }
    if (!snapshot || snapshot.archived) return outcome(rejected("AGENT_GONE"), null);

    // Recheck session, app and binding immediately before the submit intent.
    const recheck = checkSession(safeSession());
    if (!recheck.ok) return outcome(rejected(recheck.code), null);
    const reauthorized = authorizeSource(call.agentId, call.input.routeId, declaration, recheck.session);
    if (!reauthorized.ok) return outcome(rejected(reauthorized.code), null);
    if (recheck.session.generation !== generation) return outcome(rejected("STOPPED"), null);

    const admission = await admit(key, fingerprint, scope);
    if (admission.kind === "conflict") return outcome(rejected("G_REQUEST_CONFLICT"), null);
    if (admission.kind === "busy") return outcome(rejected("G_BUSY"), null);
    if (admission.kind === "unavailable") return outcome(rejected("STOPPED"), null);
    if (admission.kind === "reuse") {
      if (admission.state.status === "started") {
        await settle(key, fingerprint, UNCERTAIN);
        return outcome(UNCERTAIN, null);
      }
      return reuseOutcome(admission.state, label);
    }

    let result: GTransferResult;
    try {
      const sent = await deps.agent.transfer(target.slot.agentId, call.input.text,
        transferMessageId(scope.requestId), call.agentId, call.signal);
      result = sent === "accepted" ? { status: "confirmed" }
        : sent === "duplicate" ? rejected("G_REQUEST_CONFLICT") : UNCERTAIN;
    } catch (error) {
      // Only the runtime adapter's pre-dispatch refusal is a definite rejection; any
      // other throw may have reached the host, so it stays uncertain.
      result = error instanceof UserFacingError && (error.code === "PASEO_UNAVAILABLE" || error.code === "STOPPED")
        ? rejected(error.code) : UNCERTAIN;
    }
    await settle(key, fingerprint, result);
    if (result.status !== "confirmed") return outcome(result, null);
    await sendReceipt(scope, label, call.signal);
    return outcome(result, label);
  }

  async function execute(call: TransferCall): Promise<TransferOutcome> {
    const checked = checkSession(safeSession());
    if (!checked.ok) return outcome(rejected(checked.code), null);
    const declaration = deps.getDeclaration();
    if (!declaration) return outcome(rejected("NOT_CONFIGURED"), null);
    const authorized = authorizeSource(call.agentId, call.input.routeId, declaration, checked.session);
    if (!authorized.ok) return outcome(rejected(authorized.code), null);

    const { binding, route } = authorized.authorization;
    const slots = deps.slots ?? declaredRoleSlots(declaration);
    const label = slotLabel(declaration, route, deps.slots);
    const scope: GTransferScope = {
      agentId: call.agentId, chatId: binding.chatId, boundAt: binding.boundAt, appId: declaration.appId,
      operation: G_TRANSFER_OPERATION, requestId: call.input.requestId,
    };
    const key = gRequestKey(scope);
    const fingerprint = gInputFingerprint("transfer", call.input, deps.sha256);

    const active = inFlight.get(key);
    if (active !== undefined) {
      return active === fingerprint
        ? outcome({ status: "queued" }, null)
        : outcome(rejected("G_REQUEST_CONFLICT"), null);
    }
    inFlight.set(key, fingerprint);
    try {
      return await executeAdmitted(call, declaration, slots, scope, key, fingerprint, label, route,
        checked.session.generation);
    } finally {
      inFlight.delete(key);
    }
  }

  return { execute };
}
