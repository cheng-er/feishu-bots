import { AppIdSchema } from "../../../shared/state.ts";
import type { Locale } from "../../../shared/settings.ts";
import { discardUnstartedProvision } from "../../bots/provision.ts";
import { setupConfirmationCard, setupResultCard, setupWithdrawnCard } from "../../bots/setup-cards.ts";
import { messages } from "../../i18n.ts";
import { logDiagnostic } from "../../diag/log.ts";
import type { BotOperationsStore, BotSetupOperation } from "../../store/bot-operations.ts";
import type { Credentials } from "../../store/secret-store.ts";

type Card = ReturnType<typeof setupConfirmationCard> | ReturnType<typeof setupResultCard> | object;
type RegisterResult = { client_id: string; client_secret: string; user_info?: { open_id?: string; union_id?: string } };
export type RegisterApp = (options: { source: string; createOnly: true; appPreset: { name: string; desc: string };
  signal?: AbortSignal; onQRCodeReady: (info: { url: string; expireIn: number }) => Promise<void> }) => Promise<RegisterResult>;
export interface RegistrationPorts {
  store: BotOperationsStore;
  registerApp: RegisterApp;
  secrets: (appId: string) => { read(): Promise<Credentials | null>; write(value: Credentials): Promise<void> };
  withIdentityLock?<T>(work: () => Promise<T>): Promise<T>;
  assertAppAvailable?(appId: string): Promise<void>;
  cards: { send(ownerOpenId: string, card: Card): Promise<string>; update(messageId: string, card: Card): Promise<void> };
  locale: Locale;
  now?: () => Date;
}
export const isPendingRegistration = (op: BotSetupOperation) =>
  (op.phase === "awaiting_confirmation" || op.phase === "needs_reconciliation") &&
  !op.plannedAgentId && op.errorCode !== "AGENT_DIRECTORY_KEY_MISSING";

function applicationCreatedCard(locale: Locale) {
  const card = setupResultCard({ locale, state: "created" });
  card.header.title.content = messages(locale).m3ApplicationCreated;
  card.body.elements[0].content = messages(locale).m3CreatorBound;
  return card;
}

// A single instance is owned by the runtime. Durable phase is the cross-instance guard.
export class ProvisionRegistration {
  private readonly running = new Map<string, Promise<BotSetupOperation>>();
  private readonly controllers = new Map<string, AbortController>();
  // Share the actual update outcome across callbacks, late completions, and sweeps per message.
  private readonly withdrawals = new Map<string, { reason: "cancelled" | "expired"; promise?: Promise<void>; patched: boolean; persisted: boolean; inFlight: boolean }>();
  private readonly ports: RegistrationPorts;
  constructor(ports: RegistrationPorts) { this.ports = ports; }
  private async withdraw(id: string, messageId: string): Promise<void> {
    const op = this.get(id);
    const reason = op.confirmationClosedReason === "expired" ? "expired" : op.confirmationClosedReason === "cancelled" ? "cancelled" : null;
    if (!reason || op.confirmationMessageId !== messageId || (op.confirmationNextAt ?? 0) > (this.ports.now?.() ?? new Date()).getTime() || (op.confirmationWithdrawn?.messageId === messageId && op.confirmationWithdrawn.reason === reason)) return;
    let entry = this.withdrawals.get(messageId);
    if (!entry || entry.reason !== reason) {
      entry = { reason, patched: false, persisted: false, inFlight: false };
      this.withdrawals.set(messageId, entry);
    }
    if (entry.persisted) return;
    if (!entry.inFlight) this.startWithdrawal(id, entry, messageId, reason);
    await entry.promise; }
  private get(id: string): BotSetupOperation {
    const op = this.ports.store.get().operations[id];
    if (!op) throw new Error("Unknown setup operation");
    return op;
  }
  private async change(id: string, mutate: (op: BotSetupOperation) => void, signal?: AbortSignal, beforePublish?: () => void): Promise<BotSetupOperation> {
    const state = await this.ports.store.update(draft => {
      signal?.throwIfAborted();
      beforePublish?.();
      const op = draft.operations[id]; if (!op) throw new Error("Unknown setup operation"); mutate(op);
    }, beforePublish);
    return state.operations[id];
  }
  pending(id: string): boolean { return this.running.has(id); }
  start(id: string, isCurrent?: () => boolean): Promise<BotSetupOperation> {
    const pending = this.running.get(id); if (pending) return pending;
    const controller = new AbortController();
    this.controllers.set(id, controller);
    const work = this.execute(id, controller.signal, isCurrent).finally(() => { this.running.delete(id); this.controllers.delete(id); this.confirmationUrls.delete(id); });
    this.running.set(id, work); return work;
  }
  private async execute(id: string, signal: AbortSignal, isCurrent?: () => boolean): Promise<BotSetupOperation> {
    const assertCurrent = isCurrent && (() => {
      if (!isCurrent()) throw new Error("Setup expired or authorization changed before registration");
    });
    let op: BotSetupOperation;
    try {
      op = await this.change(id, current => {
        if (current.phase !== "starting") throw new Error("Registration already started or requires reconciliation");
        current.phase = "needs_reconciliation";
        current.errorCode = "REGISTRATION_PENDING";
      }, undefined, assertCurrent);
    } catch (error) {
      if (isCurrent && !isCurrent()) await discardUnstartedProvision(this.ports.store, id, "starting");
      throw error;
    }
    if (isCurrent && !isCurrent()) {
      await discardUnstartedProvision(this.ports.store, id, "needs_reconciliation");
      throw new Error("Setup expired or authorization changed before registration");
    }
    let result: RegisterResult;
    let linkFailed = false;
    const links: Promise<void>[] = [];
    const onQRCodeReady = (info: { url: string; expireIn: number }) => {
      const task = this.linkReady(id, info).catch(() => { linkFailed = true; });
      links.push(task);
      return task;
    };
    const withdrawClosed = async () => {
      await Promise.all(links);
      if (linkFailed) throw new Error("Confirmation processing failed; operation requires reconciliation");
      const current = this.get(id);
      if (current.confirmationClosedReason && current.confirmationMessageId) {
        await this.withdraw(id, current.confirmationMessageId);
      }
    };
    try {
      result = await this.ports.registerApp({ source: "feishu-bots", createOnly: true, signal,
        appPreset: { name: op.name, desc: op.description }, onQRCodeReady });
    } catch {
      await this.change(id, current => {
        if (current.confirmationClosedReason) current.phase = current.confirmationClosedReason;
        else { current.phase = "needs_reconciliation"; if (current.errorCode === "REGISTRATION_PENDING") current.errorCode = "REGISTRATION_UNKNOWN"; }
      });
      await Promise.all(links);
      if (linkFailed) throw new Error("Confirmation processing failed; operation requires reconciliation");
      return this.get(id);
    }
    const appId = AppIdSchema.parse(result.client_id);
    if (typeof result.client_secret !== "string" || !result.client_secret) throw new Error("Registration returned invalid credentials");
    const completedAt = (this.ports.now?.() ?? new Date()).getTime();
    const save = async () => {
      try { await this.ports.assertAppAvailable?.(appId); }
      catch {
        await this.change(id, current => { current.phase = "needs_reconciliation"; current.errorCode = "CREDENTIAL_CONFLICT"; });
        return false;
      }
      await this.change(id, current => {
        if (current.phase === "awaiting_confirmation" && !current.confirmationClosedReason && current.expiresAt && completedAt >= Date.parse(current.expiresAt)) {
          current.confirmationClosedReason = "expired"; current.errorCode = "EXPIRED_PENDING";
        }
        // Preserve any closed confirmationNextAt when late credentials transition into reconciliation.
        current.appId = appId;
        current.phase = "saving_credentials";
        if (result.user_info?.open_id) current.creatorOpenId = result.user_info.open_id;
        if (result.user_info?.union_id) current.creatorUnionId = result.user_info.union_id;
      });
      const vault = this.ports.secrets(appId);
      const existing = await vault.read();
      if (existing && (existing.appId !== appId || existing.appSecret !== result.client_secret)) {
        await this.change(id, current => { current.phase = "needs_reconciliation"; current.errorCode = "CREDENTIAL_CONFLICT"; });
        return false;
      }
      try { if (!existing) await vault.write({ appId, appSecret: result.client_secret }); }
      catch {
        await this.change(id, current => { current.phase = "needs_reconciliation"; current.errorCode = "CREDENTIAL_SAVE_UNKNOWN"; });
        return false;
      }
      return true;
    };
    if (!await (this.ports.withIdentityLock ? this.ports.withIdentityLock(save) : save())) {
      await withdrawClosed();
      return this.get(id);
    }
    await this.change(id, current => {
      if (current.confirmationClosedReason) {
        current.phase = "needs_reconciliation";
      } else if (!current.creatorOpenId) { current.phase = "needs_reconciliation"; current.errorCode = "CREATOR_ID_MISSING";
      } else { current.agentOwnerOpenId = current.creatorOpenId; current.phase = "verifying_owner"; if (current.errorCode !== "CONFIRMATION_DELIVERY_UNKNOWN") delete current.errorCode; }
    });
    await Promise.all(links);
    if (linkFailed) throw new Error("Confirmation processing failed; check operation state");
    const latest = this.get(id);
    if (latest.phase === "verifying_owner" && latest.confirmationMessageId) {
      try { await this.ports.cards.update(latest.confirmationMessageId, applicationCreatedCard(this.ports.locale)); }
      catch { await this.change(id, current => { current.errorCode = "CONFIRMATION_UPDATE_FAILED"; }); }
    }
    if (latest.confirmationClosedReason && latest.confirmationMessageId) {
      try { await this.withdraw(id, latest.confirmationMessageId); }
      catch { await this.change(id, current => { current.errorCode = "CONFIRMATION_UPDATE_FAILED"; }); }
    }
    return this.get(id);
  }
  private async linkReady(id: string, info: { url: string; expireIn: number }): Promise<void> {
    const card = setupConfirmationCard({ locale: this.ports.locale, operationId: id, url: info.url, expiresInSeconds: info.expireIn });
    const expiresAtMs = (this.ports.now?.() ?? new Date()).getTime() + info.expireIn * 1000;
    const expiresAt = new Date(expiresAtMs).toISOString();
    this.confirmationUrls.set(id, { url: info.url, expiresAtMs });
    const op = await this.change(id, current => {
      if (current.phase !== "needs_reconciliation" || current.errorCode !== "REGISTRATION_PENDING") throw new Error("Confirmation is no longer available");
      current.phase = "awaiting_confirmation"; current.expiresAt = expiresAt;
    });
    let messageId: string;
    try { messageId = await this.ports.cards.send(op.managerOwnerOpenId, card); }
    catch {
      await this.change(id, current => {
        if (current.phase === "awaiting_confirmation") current.phase = "needs_reconciliation";
        current.errorCode = "CONFIRMATION_DELIVERY_UNKNOWN";
      });
      return;
    }
    const after = await this.change(id, current => { current.confirmationMessageId = messageId; });
    if (after.phase !== "awaiting_confirmation" && after.phase !== "saving_credentials" && after.phase !== "verifying_owner") {
      await this.withdraw(id, messageId);
    }
  }
  // Invoke only after the old runtime has stopped; never restart a pending SDK call.
  async recover(id: string, signal?: AbortSignal): Promise<BotSetupOperation> {
    if (this.running.has(id)) throw new Error("Registration is still running");
    const op = this.get(id);
    const unknownRegistration = (current: BotSetupOperation) => !current.appId &&
      (current.phase === "awaiting_confirmation" || (current.phase === "needs_reconciliation" && current.errorCode === "REGISTRATION_UNKNOWN"));
    if (unknownRegistration(op) && op.expiresAt && (this.ports.now?.() ?? new Date()).getTime() >= Date.parse(op.expiresAt)) {
      let finalized = false;
      const recovered = await this.change(id, current => {
        if (unknownRegistration(current) && current.expiresAt && (this.ports.now?.() ?? new Date()).getTime() >= Date.parse(current.expiresAt)) {
          current.phase = "expired";
          current.confirmationClosedReason ??= "expired";
          finalized = true;
        }
      }, signal);
      if (finalized) logDiagnostic("INTERNAL", { operation: "bot.expiredUnknownRegistration", operationId: id });
      return recovered;
    }
    if (op.phase === "awaiting_confirmation") {
      return this.change(id, current => { current.phase = "needs_reconciliation"; current.errorCode = "REGISTRATION_UNKNOWN"; }, signal);
    }
    if ((op.phase === "saving_credentials" || (op.phase === "needs_reconciliation" && op.errorCode === "CREDENTIAL_SAVE_UNKNOWN")) && op.appId) {
      return this.change(id, current => {
        // A pre-existing secret for this app might differ from the lost SDK result.
        // Its presence alone cannot prove this operation saved the right credential.
        current.phase = "needs_reconciliation"; current.errorCode = "CREDENTIAL_SAVE_UNKNOWN";
      }, signal);
    }
    return op;
  }
  async cancel(input: { operationId: string; managerAppId: string; ownerOpenId: string; messageId: string }, opts?: { deferPatchMs?: number }): Promise<BotSetupOperation> {
    const op = await this.change(input.operationId, current => {
      if (!input.messageId || current.managerAppId !== input.managerAppId || current.managerOwnerOpenId !== input.ownerOpenId || current.confirmationMessageId !== input.messageId) throw new Error("Invalid cancellation source");
      if (!isPendingRegistration(current) || current.confirmationClosedReason) throw new Error("Confirmation is no longer active");
      if (current.phase === "awaiting_confirmation") current.errorCode = "CANCELLED_PENDING";
      current.phase = "needs_reconciliation"; current.confirmationClosedReason = "cancelled";
      if (opts?.deferPatchMs && opts.deferPatchMs > 0) {
        current.confirmationNextAt = (this.ports.now?.() ?? new Date()).getTime() + opts.deferPatchMs;
      }
    });
    this.confirmationUrls.delete(input.operationId);
    this.controllers.get(input.operationId)?.abort();
    if (!opts?.deferPatchMs || opts.deferPatchMs <= 0) await this.withdraw(input.operationId, input.messageId);
    return op;
  }
  async abandon(input: { operationId: string; managerAppId: string; ownerOpenId: string }): Promise<BotSetupOperation> {
    const isRunning = this.running.has(input.operationId);
    const op = await this.change(input.operationId, current => {
      if (current.managerAppId !== input.managerAppId || current.managerOwnerOpenId !== input.ownerOpenId) throw new Error("Invalid cancellation source");
      if (current.appId || current.plannedAgentId || !["starting", "awaiting_confirmation", "needs_reconciliation"].includes(current.phase)) {
        throw new Error("Operation cannot be abandoned");
      }
      if (current.phase === "awaiting_confirmation") current.errorCode = "CANCELLED_PENDING";
      current.confirmationClosedReason ??= "cancelled";
      current.phase = isRunning ? "needs_reconciliation" : "cancelled";
    });
    this.confirmationUrls.delete(input.operationId);
    this.controllers.get(input.operationId)?.abort();
    let withdrawError: unknown;
    if (op.confirmationMessageId) {
      try { await this.withdraw(input.operationId, op.confirmationMessageId); }
      catch (error) { withdrawError = error; }
    }
    const pending = this.running.get(input.operationId);
    if (pending) {
      await Promise.race([pending.catch(() => {}), new Promise<void>(resolve => setTimeout(resolve, 800).unref())]);
    }
    if (withdrawError) throw withdrawError;
    return this.get(input.operationId);
  }
  async expire(id: string, now = this.ports.now?.() ?? new Date()): Promise<BotSetupOperation> {
    const op = await this.change(id, current => {
      if (!isPendingRegistration(current) || current.confirmationClosedReason || !current.expiresAt || now.getTime() < Date.parse(current.expiresAt)) throw new Error("Confirmation has not expired");
      if (current.phase === "awaiting_confirmation") current.errorCode = "EXPIRED_PENDING";
      current.phase = "needs_reconciliation"; current.confirmationClosedReason = "expired";
    });
    this.controllers.get(id)?.abort();
    if (op.confirmationMessageId) await this.withdraw(id, op.confirmationMessageId);
    return op;
  }
  private startWithdrawal(id: string, entry: { reason: "cancelled" | "expired"; promise?: Promise<void>; patched: boolean; persisted: boolean; inFlight: boolean }, messageId: string, reason: "cancelled" | "expired"): void {
    const card = setupWithdrawnCard({ locale: this.ports.locale, reason });
    entry.inFlight = true;
    entry.promise = Promise.resolve().then(async () => {
      if (!entry.patched) {
        await this.ports.cards.update(messageId, card);
        entry.patched = true;
      }
      try {
        let wrote = false;
        await this.change(id, current => {
          if (current.confirmationMessageId === messageId && current.confirmationClosedReason === reason) {
            current.confirmationWithdrawn = { messageId, reason };
            wrote = true;
          }
        });
        if (wrote) entry.persisted = true;
      } catch {
        logDiagnostic("INTERNAL", { operation: "bot.persistWithdrawal", operationId: id });
      }
    }).finally(() => { entry.inFlight = false; });
  }
  isWithdrawn(messageId: string, reason: "cancelled" | "expired", persisted?: BotSetupOperation["confirmationWithdrawn"]): boolean {
    if (persisted?.messageId === messageId && persisted.reason === reason) return true;
    const entry = this.withdrawals.get(messageId);
    return entry?.reason === reason && (entry.persisted || entry.inFlight);
  }
  async withdrawClosed(id: string): Promise<void> {
    const op = this.get(id);
    if (op.confirmationClosedReason && op.confirmationMessageId) await this.withdraw(id, op.confirmationMessageId);
  }
  private readonly confirmationUrls = new Map<string, { url: string; expiresAtMs: number }>();
  confirmationUrl(id: string): string | undefined {
    const entry = this.confirmationUrls.get(id);
    if (!entry) return undefined;
    if ((this.ports.now?.() ?? new Date()).getTime() >= entry.expiresAtMs) {
      this.confirmationUrls.delete(id);
      return undefined;
    }
    return entry.url;
  }
}
