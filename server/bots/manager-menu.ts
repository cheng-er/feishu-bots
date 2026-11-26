import { randomUUID } from "node:crypto";
import { createSetupSnapshot, type SetupSnapshot } from "../../shared/provision.ts";
import type { Locale } from "../../shared/settings.ts";
import type { CardAction, CardActionResponse } from "../core/types.ts";
import { messages } from "../i18n.ts";
import { logDiagnostic } from "../diag/log.ts";
import type { BotOperationsStore } from "../store/bot-operations.ts";
import { acceptProvision, prepareProvision } from "./provision.ts";
import { setupFormCard } from "./setup-cards.ts";
import type { LarkModule } from "../channel/feishu/runtime-loader.ts";
import { ProvisionRegistration, type RegisterApp, type RegistrationPorts } from "../channel/feishu/register-app.ts";
import { createManagementHandler } from "./management-handler.ts";
import type { ManagementService } from "./management.ts";

export function createRegistrationAdapter(sdk: Pick<LarkModule, "registerApp">, signal: AbortSignal): RegisterApp {
  return options => sdk.registerApp({ ...options, signal,
    addons: { events: { items: { tenant: ["im.message.receive_v1"] } }, callbacks: { items: ["card.action.trigger"] } } });
}

type Ports = {
  appId: string; locale: Locale; store: BotOperationsStore;
  identity(): { appId: string; openId: string; verifiedAt: string } | null;
  config(): Promise<{ profiles: unknown; directories: unknown }>;
  send(owner: string, card: object): Promise<{ messageId: string; chatId: string }>;
  start(operationId: string): Promise<unknown>;
  cancel(input: { operationId: string; managerAppId: string; ownerOpenId: string; messageId: string }): Promise<unknown>;
  randomId?: () => string;
  now?: () => number;
};
type Form = { owner: string; verifiedAt: string; messageId: string; chatId: string; snapshot: SetupSnapshot; expiresAt: number; operationId: string };
const object = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

export function createManagerMenu(ports: Ports) {
  const forms = new Map<string, Form>();
  const pending = new Map<string, Promise<CardActionResponse>>();
  const randomId = ports.randomId ?? randomUUID;
  const now = ports.now ?? Date.now;
  const texts = messages(ports.locale);
  const denied = (): CardActionResponse => ({ toast: { type: "error", content: texts.m3FailedBody } });
  const accepted = (): CardActionResponse => ({ toast: { type: "info", content: texts.m3Submitted } });
  const authorized = (owner: string, verifiedAt?: string) => { const identity = ports.identity(); return identity?.appId === ports.appId && identity.openId === owner && !!identity.verifiedAt && (verifiedAt === undefined || identity.verifiedAt === verifiedAt); };
  async function menu(event: { eventKey: string; operatorOpenId: string }): Promise<void> {
    if (event.eventKey !== "new_bot" || !authorized(event.operatorOpenId)) return;
    const verifiedAt = ports.identity()!.verifiedAt;
    let snapshot: SetupSnapshot;
    try {
      const config = await ports.config();
      snapshot = createSetupSnapshot(config.profiles, config.directories);
      if (!snapshot.profiles.length || (!snapshot.directories.directories.length && !snapshot.directories.autoCreateRoot)) throw new Error("Setup options unavailable");
    } catch {
      logDiagnostic("INTERNAL", { operation: "bot.setupConfig" });
      if (authorized(event.operatorOpenId, verifiedAt)) await ports.send(event.operatorOpenId, {
        schema: "2.0", header: { title: { tag: "plain_text", content: texts.m3Failed }, template: "red" },
        body: { elements: [{ tag: "markdown", content: texts.m3SetupUnavailable }] },
      });
      return;
    }
    const formId = randomId();
    if (forms.has(formId)) throw new Error("Duplicate form identity");
    const delivery = await ports.send(event.operatorOpenId, setupFormCard({ locale: ports.locale, formId, snapshot }));
    if (!delivery.messageId || !delivery.chatId || !authorized(event.operatorOpenId, verifiedAt)) throw new Error("Form delivery unavailable");
    forms.set(formId, { owner: event.operatorOpenId, verifiedAt, ...delivery, snapshot, expiresAt: now() + 30 * 60_000, operationId: randomId() });
  }
  async function action(input: CardAction): Promise<CardActionResponse> {
    if (!object(input.value) || !authorized(input.operatorOpenId)) return denied();
    if (input.value.action === "new_bot_cancel" && typeof input.value.operationId === "string") {
      const op = ports.store.get().operations[input.value.operationId];
      if (!op || op.managerAppId !== ports.appId || op.managerOwnerOpenId !== input.operatorOpenId ||
          !op.managerVerifiedAt || !authorized(input.operatorOpenId, op.managerVerifiedAt) || op.formChatId !== input.chatId || op.confirmationMessageId !== input.messageId) return denied();
      try {
        await ports.cancel({ operationId: op.id, managerAppId: ports.appId, ownerOpenId: input.operatorOpenId, messageId: input.messageId });
        return { toast: { type: "info", content: texts.m3ConfirmationClosed } };
      } catch {
        logDiagnostic("INTERNAL", { operation: "bot.cancelRegistration" });
        return denied();
      }
    }
    if (input.value.action !== "new_bot_submit" || typeof input.value.formId !== "string") return denied();
    const formId = input.value.formId;
    const form = forms.get(formId);
    const existing = Object.values(ports.store.get().operations).find(op => op.managerAppId === ports.appId && op.managerOwnerOpenId === input.operatorOpenId && op.formMessageId === input.messageId);
    if (existing) return existing.managerVerifiedAt && authorized(input.operatorOpenId, existing.managerVerifiedAt) && existing.formChatId === input.chatId ? accepted() : denied();
    if (!form || form.owner !== input.operatorOpenId || !authorized(input.operatorOpenId, form.verifiedAt) || form.messageId !== input.messageId || form.chatId !== input.chatId || form.expiresAt <= now()) return denied();
    const previous = pending.get(formId);
    if (previous) return previous;
    const work = (async (): Promise<CardActionResponse> => {
      try {
        const config = await ports.config();
        const data = await prepareProvision(input.formValue, form.snapshot, config.profiles, config.directories, form.operationId);
        if (!authorized(input.operatorOpenId, form.verifiedAt)) return denied();
        const result = await acceptProvision(ports.store, { id: form.operationId, managerAppId: ports.appId,
          managerOwnerOpenId: input.operatorOpenId, managerVerifiedAt: form.verifiedAt, formMessageId: input.messageId, formChatId: input.chatId, description: "", ...data });
        if (result.kind === "busy") return denied();
        if (!authorized(input.operatorOpenId, form.verifiedAt)) return denied();
        if (result.kind === "accepted") void Promise.resolve().then(() => ports.start(result.operation.id))
          .catch(() => logDiagnostic("INTERNAL", { operation: "bot.registration" }));
        return accepted();
      } catch {
        logDiagnostic("INTERNAL", { operation: "bot.setupAcceptance" });
        return denied();
      }
    })();
    pending.set(formId, work);
    try { return await work; } finally { pending.delete(formId); }
  }
  return { menu, action };
}

type SetupServicePorts = Omit<Ports, "start" | "cancel"> & {
  management?: ManagementService;
  registerApp: RegisterApp;
  secrets: RegistrationPorts["secrets"];
  update(messageId: string, card: object): Promise<void>;
  sweepIntervalMs?: number;
};

export async function createSetupService(ports: SetupServicePorts) {
  let stopped = false;
  const tasks = new Set<Promise<unknown>>();
  const withdrawn = new Set<string>();
  const updating = new Set<string>();
  const track = <T>(promise: Promise<T>): Promise<T> => {
    tasks.add(promise);
    void promise.then(() => tasks.delete(promise), () => tasks.delete(promise));
    return promise;
  };
  const registration = new ProvisionRegistration({ store: ports.store, locale: ports.locale,
    registerApp: ports.registerApp, secrets: ports.secrets,
    cards: { send: async (owner, card) => {
      const operation = Object.values(ports.store.get().operations).find(op => op.managerAppId === ports.appId && op.managerOwnerOpenId === owner && op.phase === "awaiting_confirmation");
      const identity = ports.identity();
      if (!operation?.formChatId || !operation.managerVerifiedAt || stopped || identity?.appId !== ports.appId ||
          identity.openId !== owner || identity.verifiedAt !== operation.managerVerifiedAt) throw new Error("Confirmation source unavailable");
      const result = await ports.send(owner, card);
      if (result.chatId !== operation.formChatId) throw new Error("Confirmation chat changed");
      return result.messageId;
    }, update: async (messageId, card) => {
      updating.add(messageId);
      try {
        await ports.update(messageId, card);
        const operation = Object.values(ports.store.get().operations).find(op => op.confirmationMessageId === messageId && op.managerAppId === ports.appId);
        if (operation?.confirmationClosedReason) withdrawn.add(messageId);
      } finally { updating.delete(messageId); }
    } } });
  const manager = createManagerMenu({ ...ports,
    start: id => stopped ? Promise.reject(new Error("Setup stopped")) : track(registration.start(id)),
    cancel: input => track(registration.cancel(input)),
  });
  const management = ports.management ? createManagementHandler({ ...ports, service: ports.management }) : undefined;
  for (const op of Object.values(ports.store.get().operations)) {
    if (op.managerAppId === ports.appId && (op.phase === "awaiting_confirmation" || op.phase === "saving_credentials")) await registration.recover(op.id);
  }
  const timer = setInterval(() => {
    if (stopped) return;
    for (const op of Object.values(ports.store.get().operations)) {
      if (op.managerAppId === ports.appId && (op.phase === "awaiting_confirmation" || op.phase === "needs_reconciliation") &&
          !op.confirmationClosedReason && op.expiresAt && Date.parse(op.expiresAt) <= Date.now()) {
        void track(registration.expire(op.id)).catch(() => logDiagnostic("INTERNAL", { operation: "bot.expireRegistration" }));
      }
      const messageId = op.confirmationMessageId;
      if (op.managerAppId === ports.appId && op.confirmationClosedReason && messageId && !withdrawn.has(messageId) && !updating.has(messageId)) {
        updating.add(messageId);
        const card = { schema: "2.0", body: { elements: [{ tag: "markdown", content: messages(ports.locale).m3ConfirmationClosed }] } };
        void track(ports.update(messageId, card)).then(() => withdrawn.add(messageId), () => {
          logDiagnostic("INTERNAL", { operation: "bot.withdrawConfirmation" });
        }).finally(() => updating.delete(messageId));
      }
    }
  }, ports.sweepIntervalMs ?? 5000);
  timer.unref();
  return {
    menu: (event: Parameters<typeof manager.menu>[0]) => stopped ? Promise.resolve() : track(event.eventKey === "list_bots" && management ? management.menu(event) : manager.menu(event)),
    action: (action: CardAction) => stopped ? Promise.resolve({}) : track(management?.owns(action.messageId) ? management.action(action) : manager.action(action)),
    ownsManagementCard: (messageId: string) => management?.owns(messageId) === true,
    async stop() { stopped = true; clearInterval(timer); while (tasks.size) await Promise.allSettled([...tasks]); },
  };
}
