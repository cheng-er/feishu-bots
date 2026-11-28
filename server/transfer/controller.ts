import type { GCapabilitiesV1, GTransferInput } from "../../shared/g-common.ts";
import { escapeMarkdown } from "../../shared/card-kit.ts";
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
  type GTransferTarget,
} from "../../shared/g-transfer.ts";
import { UserFacingError } from "../core/errors.ts";
import { logDiagnostic } from "../diag/log.ts";
import { isConnectionError } from "../paseo/agents.ts";
import { authorizeSource, checkSession, currentBinding, resolveTarget, type TransferRejectionCode } from "./plan.ts";
import { declaredRoleSlots, type ResolvedSlot, type RoleSlotSource } from "./slots.ts";
import { transferResultText } from "./result.ts";
import type {
  TransferCardSender, TransferPort, TransferSendOutcome, TransferSession, TransferStore, TransferTexts,
} from "./types.ts";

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
  roleOwned?: (agentId: string) => boolean;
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
  | { kind: "reuse"; state: GTransferState; target?: GTransferTarget; refusal?: string }
  | { kind: "conflict" }
  | { kind: "busy" }
  | { kind: "unavailable" }
  | { kind: "rejected"; code: TransferRejectionCode };

const UNCERTAIN: GTransferResult = { status: "uncertain", code: "SEND_UNCERTAIN", retryAfterMs: null };

export function createTransferController(deps: TransferControllerDeps) {
  // One request ID in flight per contribution. Entries exist before admission; only a
  // durable "started" record may be reported as queued.
  const inFlight = new Map<string, { fingerprint: string }>();

  function outcome(result: GTransferResult, target: string | null, text?: string): TransferOutcome {
    return { result, text: text ?? transferResultText(result, target, deps.texts()), target };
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

  function reuseOutcome(state: GTransferState, label: string | null, refusal?: string): TransferOutcome {
    switch (state.status) {
      case "confirmed":
        // A legacy row has no frozen label; never borrow the current slot name.
        return label === null
          ? outcome({ status: "confirmed" }, null, deps.texts().transferConfirmed)
          : outcome({ status: "confirmed" }, label);
      case "rejected":
        return outcome({ status: "rejected", code: state.code, retryAfterMs: state.retryAfterMs }, null,
          refusal !== undefined && refusal !== "ROLE_OWNED" ? deps.texts().transferFailed : undefined);
      case "uncertain": return outcome(UNCERTAIN, null);
      case "queued": return outcome({ status: "queued" }, null);
      // The caller settles an abandoned intent before returning.
      case "started": return outcome(UNCERTAIN, null);
    }
  }

  async function settle(key: string, fingerprint: string, state: GTransferState, refusal?: string): Promise<void> {
    try {
      await deps.store.update(draft => {
        const rows = draft.gTransferRequests ?? (draft.gTransferRequests = []);
        const row = rows.find(entry => gRequestKey(entry.scope) === key);
        if (!row || row.fingerprint !== fingerprint) return;
        row.state = state;
        if (refusal !== undefined) row.refusal = refusal;
      });
    } catch {
      // The truthful transfer outcome was already obtained; never turn a late state
      // write failure into a second submission.
      logDiagnostic("INTERNAL", { operation: "g3.transfer.settle" });
    }
  }

  async function admit(key: string, fingerprint: string, scope: GTransferScope, target: ResolvedSlot, beforePublish: () => void): Promise<Admission> {
    let admission: Admission = { kind: "unavailable" };
    try {
      await deps.store.update(draft => {
        const rows = draft.gTransferRequests ?? (draft.gTransferRequests = []);
        const existing = rows.find(row => gRequestKey(row.scope) === key);
        if (existing) {
          admission = existing.fingerprint === fingerprint
            ? {
              kind: "reuse", state: existing.state,
              ...(existing.target ? { target: existing.target } : {}),
              ...(existing.refusal !== undefined ? { refusal: existing.refusal } : {}),
            }
            : { kind: "conflict" };
          return;
        }
        if (rows.length >= G_TRANSFER_RECORD_LIMIT) {
          // Confirmed, uncertain and started records are retained for the whole period;
          // only a definitively rejected request may be evicted.
          const evictable = rows.findIndex(row => row.state.status === "rejected");
          if (evictable < 0) {
            admission = { kind: "busy" };
            return;
          }
          rows.splice(evictable, 1);
        }
        rows.push({
          scope, fingerprint, state: { status: "started" },
          target: { agentId: target.agentId, label: target.displayName },
        });
        admission = { kind: "new" };
      }, beforePublish);
    } catch (error) {
      admission = error instanceof UserFacingError && isRejectionCode(error.code)
        ? { kind: "rejected", code: error.code } : { kind: "unavailable" };
    }
    return admission;
  }

  // Runs synchronously from the adapter at the dispatch boundary; zero awaits separate
  // this check from the SDK request.
  function validateBeforeSend(
    call: TransferCall, declaration: GCapabilitiesV1, scope: GTransferScope,
    generation: number, ownerOpenId: string,
  ): TransferRejectionCode | null {
    if (call.signal?.aborted) return "STOPPED";
    const checked = checkSession(safeSession());
    if (!checked.ok) return checked.code;
    if (checked.session.generation !== generation) return "STOPPED";
    const authorized = authorizeSource(call.agentId, call.input.routeId, declaration, checked.session);
    if (!authorized.ok) return authorized.code;
    const binding = currentBinding(checked.session, scope);
    if (!binding || binding.ownerOpenId !== ownerOpenId) return "G_NOT_AUTHORIZED";
    return null;
  }

  async function sendReceipt(
    scope: GTransferScope, label: string, signal: AbortSignal | undefined,
    generation: number, ownerOpenId: string, cardUuid: string,
  ): Promise<void> {
    // The note sender runs this after the rate-limit wait and immediately before the
    // Feishu call. An accepted transfer stays confirmed even if the receipt is skipped.
    const beforePost = (): boolean => {
      if (signal?.aborted) return false;
      const checked = checkSession(safeSession());
      if (!checked.ok) return false;
      if (checked.session.generation !== generation || checked.session.appId !== scope.appId) return false;
      const binding = currentBinding(checked.session, scope);
      return binding !== null && binding.ownerOpenId === ownerOpenId;
    };
    // 已转交卡是 markdown：目标机器人名字先转义（给模型看的工具结果 result.ts 不转义）。
    const card = renderTransferCard(formatTemplate(deps.texts().transferSent, { target: escapeMarkdown(label) }));
    try {
      const sent = await deps.sendCard(scope.chatId, card, cardUuid,
        signal ?? new AbortController().signal, beforePost);
      if (sent.kind === "sent") return;
      logDiagnostic(sent.kind === "rate_limited" ? "FEISHU_RATE_LIMIT"
        : sent.kind === "rejected" ? "FEISHU_REJECTED" : "FEISHU_UNAVAILABLE", { operation: "g3.transferCard" });
    } catch (error) {
      logDiagnostic(error instanceof UserFacingError && error.code === "STOPPED" ? "STOPPED" : "INTERNAL",
        { operation: "g3.transferCard" });
    }
  }

  function replay(existing: GTransferRecord, key: string, fingerprint: string): TransferOutcome | null {
    const match = matchGRequest(existing, key, fingerprint);
    if (match.status === "conflict") return outcome(rejected("G_REQUEST_CONFLICT"), null);
    if (match.status !== "reuse") return null;
    if (match.state.status !== "started") {
      // A legacy row has no frozen label; a null label selects the generic confirmation.
      return reuseOutcome(match.state, existing.target?.label ?? null, existing.refusal);
    }
    return null;
  }

  async function executeAdmitted(
    call: TransferCall, declaration: GCapabilitiesV1, slots: RoleSlotSource,
    scope: GTransferScope, key: string, fingerprint: string, digest: string,
    route: { targetSlotId: string }, generation: number, ownerOpenId: string,
  ): Promise<TransferOutcome> {
    if (call.signal?.aborted) return outcome(rejected("STOPPED"), null);
    const records = readRecords();
    if (records === null) return outcome(rejected("STOPPED"), null);
    const existing = records.find(row => gRequestKey(row.scope) === key);
    if (existing) {
      if (existing.state.status === "started") {
        // A "started" row from another process is abandoned; our own row keeps the
        // in-flight entry and is reported as queued by execute().
        const match = matchGRequest(existing, key, fingerprint);
        if (match.status === "conflict") return outcome(rejected("G_REQUEST_CONFLICT"), null);
        await settle(key, fingerprint, UNCERTAIN);
        return outcome(UNCERTAIN, null);
      }
      const replayed = replay(existing, key, fingerprint);
      if (replayed) return replayed;
    }

    const target = resolveTarget(declaration, route, call.agentId, slots);
    if (!target.ok) {
      return outcome(rejected(target.code), null,
        target.code === "NOT_CONFIGURED" ? deps.texts().transferSlotMissing : undefined);
    }

    if (deps.roleOwned?.(target.slot.agentId)) return outcome(rejected("G_NOT_AUTHORIZED"), null);

    let snapshot: { archived: boolean; busy: boolean } | null;
    try {
      snapshot = await deps.agent.snapshot(target.slot.agentId, call.signal);
    } catch (error) {
      return outcome(rejected(rejectionFor(error)), null);
    }
    if (!snapshot || snapshot.archived) return outcome(rejected("AGENT_GONE"), null);
    if (call.signal?.aborted) return outcome(rejected("STOPPED"), null);

    // Recheck session, app and binding before recording the intent.
    const recheck = checkSession(safeSession());
    if (!recheck.ok) return outcome(rejected(recheck.code), null);
    const reauthorized = authorizeSource(call.agentId, call.input.routeId, declaration, recheck.session);
    if (!reauthorized.ok) return outcome(rejected(reauthorized.code), null);
    if (recheck.session.generation !== generation) return outcome(rejected("STOPPED"), null);

    if (deps.roleOwned?.(target.slot.agentId)) return outcome(rejected("G_NOT_AUTHORIZED"), null);
    const admission = await admit(key, fingerprint, scope, target.slot, () => {
      const failure = validateBeforeSend(call, declaration, scope, generation, ownerOpenId);
      if (failure || deps.roleOwned?.(target.slot.agentId)) throw new UserFacingError(failure ?? "G_NOT_AUTHORIZED");
    });
    if (admission.kind === "rejected") return outcome(rejected(admission.code), null);
    if (admission.kind === "conflict") return outcome(rejected("G_REQUEST_CONFLICT"), null);
    if (admission.kind === "busy") return outcome(rejected("G_BUSY"), null);
    if (admission.kind === "unavailable") return outcome(rejected("STOPPED"), null);
    if (admission.kind === "reuse") {
      if (admission.state.status === "started") {
        await settle(key, fingerprint, UNCERTAIN);
        return outcome(UNCERTAIN, null);
      }
      return reuseOutcome(admission.state, admission.target?.label ?? null, admission.refusal);
    }

    let blocked: TransferRejectionCode | null = null;
    let roleBlocked = false;
    const beforeSend = (): boolean => {
      roleBlocked = deps.roleOwned?.(target.slot.agentId) === true;
      const failure = roleBlocked ? "G_NOT_AUTHORIZED" :
        validateBeforeSend(call, declaration, scope, generation, ownerOpenId);
      if (failure !== null) {
        blocked = failure;
        return false;
      }
      return true;
    };

    let sent: TransferSendOutcome;
    let thrown: unknown;
    let refused: string | null = null;
    try {
      sent = await deps.agent.transfer(target.slot.agentId, call.input.text,
        transferMessageId(digest, scope.requestId), call.agentId, beforeSend, call.signal,
        reason => { refused = reason; });
    } catch (error) {
      thrown = error;
      sent = "uncertain";
    }

    if (sent === "cancelled_before_send") {
      // The dispatch guard refused before any request. This is a definite termination,
      // never a pending/uncertain result.
      const result = rejected(blocked ?? "STOPPED");
      await settle(key, fingerprint, result, roleBlocked ? "ROLE_OWNED" : undefined);
      return outcome(result, null);
    }
    if (sent === "rejected") {
      // The daemon answered accepted=false; persist its reason and keep its failure copy.
      const result = rejected("INTERNAL");
      await settle(key, fingerprint, result, refused ?? "sendAgentMessage rejected");
      return outcome(result, null, deps.texts().transferFailed);
    }
    const result: GTransferResult = thrown !== undefined
      ? (thrown instanceof UserFacingError && (thrown.code === "PASEO_UNAVAILABLE" || thrown.code === "STOPPED")
        ? rejected(thrown.code) : UNCERTAIN)
      : sent === "accepted" ? { status: "confirmed" }
      : sent === "duplicate" ? rejected("G_REQUEST_CONFLICT") : UNCERTAIN;
    await settle(key, fingerprint, result);
    if (result.status !== "confirmed") return outcome(result, null);
    await sendReceipt(scope, target.slot.displayName, call.signal, generation, ownerOpenId,
      transferCardUuid(digest));
    return outcome(result, target.slot.displayName);
  }

  async function execute(call: TransferCall): Promise<TransferOutcome> {
    if (call.signal?.aborted) return outcome(rejected("STOPPED"), null);
    const checked = checkSession(safeSession());
    if (!checked.ok) return outcome(rejected(checked.code), null);
    const declaration = deps.getDeclaration();
    if (!declaration) return outcome(rejected("NOT_CONFIGURED"), null);
    const authorized = authorizeSource(call.agentId, call.input.routeId, declaration, checked.session);
    if (!authorized.ok) return outcome(rejected(authorized.code), null);

    const { binding, route } = authorized.authorization;
    const liveBinding = currentBinding(checked.session, binding);
    if (!liveBinding) return outcome(rejected("G_NOT_AUTHORIZED"), null);
    const slots = deps.slots ?? declaredRoleSlots(declaration);
    const scope: GTransferScope = {
      agentId: call.agentId, chatId: binding.chatId, boundAt: binding.boundAt, appId: declaration.appId,
      operation: G_TRANSFER_OPERATION, requestId: call.input.requestId,
    };
    const key = gRequestKey(scope);
    const fingerprint = gInputFingerprint("transfer", call.input, deps.sha256);
    const digest = deps.sha256(key);

    // Durable state wins over process-local in-flight state: a receipt still in flight
    // must replay as confirmed.
    const records = readRecords();
    if (records === null) return outcome(rejected("STOPPED"), null);
    const existing = records.find(row => gRequestKey(row.scope) === key);
    if (existing) {
      if (existing.state.status === "started") {
        const match = matchGRequest(existing, key, fingerprint);
        if (match.status === "conflict") return outcome(rejected("G_REQUEST_CONFLICT"), null);
        const active = inFlight.get(key);
        if (active?.fingerprint === fingerprint) return outcome({ status: "queued" }, null);
        await settle(key, fingerprint, UNCERTAIN);
        return outcome(UNCERTAIN, null);
      }
      const replayed = replay(existing, key, fingerprint);
      if (replayed) return replayed;
    }

    const active = inFlight.get(key);
    if (active !== undefined) {
      return active.fingerprint === fingerprint
        // Not durable yet: the request exists only in this process, so "queued" would lie.
        ? outcome(rejected("G_BUSY"), null)
        : outcome(rejected("G_REQUEST_CONFLICT"), null);
    }
    inFlight.set(key, { fingerprint });
    try {
      return await executeAdmitted(call, declaration, slots, scope, key, fingerprint, digest,
        route, checked.session.generation, liveBinding.ownerOpenId);
    } finally {
      inFlight.delete(key);
    }
  }

  return { execute };
}
