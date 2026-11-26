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
import type { RegisterApp } from "../channel/feishu/register-app.ts";

export function createRegistrationAdapter(sdk: Pick<LarkModule, "registerApp">, signal: AbortSignal): RegisterApp {
  return options => sdk.registerApp({ ...options, signal,
    addons: { events: { items: { tenant: ["im.message.receive_v1"] } }, callbacks: { items: ["card.action.trigger"] } } });
}

type Ports = {
  appId: string; locale: Locale; store: BotOperationsStore;
  identity(): { appId: string; openId: string } | null;
  config(): Promise<{ profiles: unknown; directories: unknown }>;
  send(owner: string, card: object): Promise<{ messageId: string; chatId: string }>;
  start(operationId: string): Promise<unknown>;
  cancel(input: { operationId: string; managerAppId: string; ownerOpenId: string; messageId: string }): Promise<unknown>;
  randomId?: () => string;
  now?: () => number;
};
type Form = { owner: string; messageId: string; chatId: string; snapshot: SetupSnapshot; expiresAt: number; operationId: string };
const object = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

export function createManagerMenu(ports: Ports) {
  const forms = new Map<string, Form>();
  const pending = new Map<string, Promise<CardActionResponse>>();
  const randomId = ports.randomId ?? randomUUID;
  const now = ports.now ?? Date.now;
  const texts = messages(ports.locale);
  const denied = (): CardActionResponse => ({ toast: { type: "error", content: texts.m3FailedBody } });
  const accepted = (): CardActionResponse => ({ toast: { type: "info", content: texts.m3Submitted } });
  const authorized = (owner: string) => { const identity = ports.identity(); return identity?.appId === ports.appId && identity.openId === owner; };
  async function menu(event: { eventKey: string; operatorOpenId: string }): Promise<void> {
    if (event.eventKey !== "new_bot" || !authorized(event.operatorOpenId)) return;
    const config = await ports.config();
    const snapshot = createSetupSnapshot(config.profiles, config.directories);
    if (!snapshot.profiles.length || (!snapshot.directories.directories.length && !snapshot.directories.autoCreateRoot)) throw new Error("Setup options unavailable");
    const formId = randomId();
    if (forms.has(formId)) throw new Error("Duplicate form identity");
    const delivery = await ports.send(event.operatorOpenId, setupFormCard({ locale: ports.locale, formId, snapshot }));
    if (!delivery.messageId || !delivery.chatId || !authorized(event.operatorOpenId)) throw new Error("Form delivery unavailable");
    forms.set(formId, { owner: event.operatorOpenId, ...delivery, snapshot, expiresAt: now() + 30 * 60_000, operationId: randomId() });
  }
  async function action(input: CardAction): Promise<CardActionResponse> {
    if (!object(input.value) || !authorized(input.operatorOpenId)) return denied();
    if (input.value.action === "new_bot_cancel" && typeof input.value.operationId === "string") {
      const op = ports.store.get().operations[input.value.operationId];
      if (!op || op.managerAppId !== ports.appId || op.managerOwnerOpenId !== input.operatorOpenId ||
          op.formChatId !== input.chatId || op.confirmationMessageId !== input.messageId) return denied();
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
    if (existing) return existing.formChatId === input.chatId ? accepted() : denied();
    if (!form || form.owner !== input.operatorOpenId || form.messageId !== input.messageId || form.chatId !== input.chatId || form.expiresAt <= now()) return denied();
    const previous = pending.get(formId);
    if (previous) return previous;
    const work = (async (): Promise<CardActionResponse> => {
      try {
        const config = await ports.config();
        const data = await prepareProvision(input.formValue, form.snapshot, config.profiles, config.directories, form.operationId);
        if (!authorized(input.operatorOpenId)) return denied();
        const result = await acceptProvision(ports.store, { id: form.operationId, managerAppId: ports.appId,
          managerOwnerOpenId: input.operatorOpenId, formMessageId: input.messageId, formChatId: input.chatId, description: "", ...data });
        if (result.kind === "busy") return denied();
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
