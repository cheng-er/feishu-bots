import { settingsCommand } from "../../shared/i18n/zh-CN.ts";
import { createWizardSnapshot } from "../../shared/provision.ts";
import type { Locale } from "../../shared/settings.ts";
import {
  botSettingsCancelledCard,
  botSettingsCard,
  botSettingsExpiredCard,
  botSettingsFailedCard,
  botSettingsUpdatedCard,
  type BotSettingsProvider,
  type BotSettingsValues,
  type ThinkingAdjustment,
} from "../bots/management-cards.ts";
import type { CardAction, CardActionResponse } from "../core/types.ts";
import { messages } from "../i18n.ts";
import type { AgentConfigUpdate, AgentLiveConfig, BotSettingsDaemonPort } from "../paseo/daemon.ts";

export const SETTINGS_COMMAND = settingsCommand;
export const SETTINGS_FORM_TTL_MS = 30 * 60_000;

const BUSY_ERROR_CODES = ["NATIVE_RUN_SEND_UNRESOLVED", "OPTIONS_RESTART_CANCELLED"];

export function isSettingsCommand(text: string): boolean {
  const trimmed = text.trim();
  const lower = trimmed.toLowerCase();
  return trimmed === SETTINGS_COMMAND || trimmed === messages("zh-CN").m3WelcomeFollowUpSettings ||
    lower === "settings" || lower === messages("en").m3WelcomeFollowUpSettings.toLowerCase();
}

export function isBusySettingsError(error: unknown): boolean {
  const haystack = error instanceof Error
    ? `${error.name} ${error.message} ${String((error as { code?: unknown }).code ?? "")}`
    : typeof error === "string"
    ? error
    : error && typeof error === "object"
    ? JSON.stringify(error)
    : "";
  return BUSY_ERROR_CODES.some(code => haystack.includes(code));
}

export function findProviderInCatalog(rawCatalog: unknown, providerId: string): BotSettingsProvider | null {
  try {
    const snapshot = createWizardSnapshot(rawCatalog, { version: 1, directories: [] });
    return snapshot.providers.find(p => p.id === providerId) ?? null;
  } catch {
    return null;
  }
}

export type ResolvedSettingsSubmission = {
  modelId: string;
  thinkingOptionId?: string;
  modeId?: string;
  values: BotSettingsValues;
  thinkingAdjusted: ThinkingAdjustment | null;
};

export function resolveSettingsSubmission(input: {
  provider: BotSettingsProvider;
  current: BotSettingsValues;
  formValue: unknown;
}): ResolvedSettingsSubmission | null {
  if (!input.formValue || typeof input.formValue !== "object" || Array.isArray(input.formValue)) return null;
  const raw = input.formValue as Record<string, unknown>;
  const modelId = typeof raw.model === "string" ? raw.model : input.current.model;
  if (!modelId) return null;
  const selectedModel = input.provider.models.find(m => m.id === modelId);
  // Enforce same-provider model selection.
  if (!selectedModel) return null;

  let modeId: string | undefined;
  if (input.provider.modes.length > 0) {
    const submittedMode = typeof raw.modeId === "string" ? raw.modeId : input.current.modeId;
    if (!submittedMode || !input.provider.modes.some(m => m.id === submittedMode)) return null;
    modeId = submittedMode;
  }

  const submittedThinking = typeof raw.thinkingOptionId === "string"
    ? raw.thinkingOptionId
    : input.current.thinkingOptionId ?? undefined;

  let thinkingOptionId: string | undefined;
  let thinkingAdjusted: ThinkingAdjustment | null = null;

  if (selectedModel.thinkingOptions.length === 0) {
    thinkingOptionId = undefined;
    if (submittedThinking) thinkingAdjusted = { kind: "cleared" };
  } else if (submittedThinking && selectedModel.thinkingOptions.some(t => t.id === submittedThinking)) {
    thinkingOptionId = submittedThinking;
  } else {
    const defId = selectedModel.defaultThinkingOptionId;
    const defEntry = defId ? selectedModel.thinkingOptions.find(t => t.id === defId) : undefined;
    if (defEntry) {
      thinkingOptionId = defEntry.id;
      thinkingAdjusted = { kind: "changed", id: defEntry.id, label: defEntry.label };
    } else {
      thinkingOptionId = undefined;
      if (submittedThinking) thinkingAdjusted = { kind: "cleared" };
    }
  }

  return {
    modelId,
    ...(thinkingOptionId !== undefined ? { thinkingOptionId } : {}),
    ...(modeId !== undefined ? { modeId } : {}),
    values: {
      model: modelId,
      thinkingOptionId: thinkingOptionId ?? null,
      modeId: modeId ?? null,
    },
    thinkingAdjusted,
  };
}

export type SettingsApplyResult =
  | { ok: true }
  | { ok: false; busy: boolean; failedStep: "config" | "model" | "thinking" | "mode"; actual: AgentLiveConfig | null };

function isErrorNotice(value: unknown): value is { type: "error"; message?: string } {
  return !!value && typeof value === "object" && (value as { type?: unknown }).type === "error";
}

export async function applySettingsUpdate(
  port: Omit<BotSettingsDaemonPort, "readCatalog">,
  agentId: string,
  resolved: ResolvedSettingsSubmission,
): Promise<SettingsApplyResult> {
  const execute = async (conn: Omit<BotSettingsDaemonPort, "readCatalog" | "withConnection">): Promise<SettingsApplyResult> => {
    const readActual = async (): Promise<AgentLiveConfig | null> => {
      try { return await conn.readConfig(agentId); } catch { return null; }
    };
    const payload: AgentConfigUpdate = {
      modelId: resolved.modelId,
      ...(resolved.thinkingOptionId !== undefined ? { thinkingOptionId: resolved.thinkingOptionId } : {}),
      ...(resolved.modeId !== undefined ? { modeId: resolved.modeId } : {}),
    };
    if (conn.supportsAgentConfigApply()) {
      try {
        const notice = await conn.applyAgentConfig(agentId, payload);
        if (isErrorNotice(notice)) {
          return { ok: false, busy: isBusySettingsError(notice.message ?? notice), failedStep: "config", actual: await readActual() };
        }
        return { ok: true };
      } catch (error) {
        return { ok: false, busy: isBusySettingsError(error), failedStep: "config", actual: await readActual() };
      }
    }

    let step: "model" | "thinking" | "mode" = "model";
    try {
      await conn.setAgentModel(agentId, resolved.modelId);
      if (resolved.thinkingOptionId !== undefined) {
        step = "thinking";
        const notice = await conn.setAgentThinkingOption(agentId, resolved.thinkingOptionId);
        if (isErrorNotice(notice)) {
          return { ok: false, busy: isBusySettingsError(notice.message ?? notice), failedStep: step, actual: await readActual() };
        }
      }
      if (resolved.modeId !== undefined) {
        step = "mode";
        const notice = await conn.setAgentMode(agentId, resolved.modeId);
        if (isErrorNotice(notice)) {
          return { ok: false, busy: isBusySettingsError(notice.message ?? notice), failedStep: step, actual: await readActual() };
        }
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, busy: isBusySettingsError(error), failedStep: step, actual: await readActual() };
    }
  };
  return port.withConnection ? port.withConnection(execute) : execute(port);
}

export type BotSettingsInspectResult = {
  appId: string;
  agentId: string;
  name: string;
  generation: string;
  provider: BotSettingsProvider;
  current: AgentLiveConfig;
};

export type BotSettingsSession = {
  appId: string;
  agentId: string;
  name: string;
  ownerOpenId: string;
  chatId: string;
  verifiedAt?: string;
  generation: string;
  provider: BotSettingsProvider;
  current: AgentLiveConfig;
  expiresAt: number;
  listMessageId?: string;
};

export interface BotSettingsControllerPorts {
  locale(): Locale;
  now?: () => number;
  isAuthorized(ownerOpenId: string, verifiedAt?: string): boolean;
  deniedToast(): string;
  validateTarget(session: BotSettingsSession): boolean;
  applyPort: Omit<BotSettingsDaemonPort, "readCatalog">;
  onUpdated?(session: BotSettingsSession, resolved: ResolvedSettingsSubmission): Promise<void> | void;
}

export function createBotSettingsController(ports: BotSettingsControllerPorts) {
  const sessions = new Map<string, BotSettingsSession>();
  const now = () => ports.now?.() ?? Date.now();

  const remember = (messageId: string, session: Omit<BotSettingsSession, "expiresAt">) => {
    const currentNow = now();
    for (const [key, item] of sessions) {
      if (item.expiresAt <= currentNow) sessions.delete(key);
    }
    while (sessions.size >= 1000) sessions.delete(sessions.keys().next().value!);
    sessions.set(messageId, { ...session, expiresAt: currentNow + SETTINGS_FORM_TTL_MS });
  };

  const isBotSettingsAction = (value: unknown): value is { action: "bot_settings"; appId: string; generation: string; op: string } =>
    !!value && typeof value === "object" && !Array.isArray(value) &&
    (value as Record<string, unknown>).action === "bot_settings";

  const owns = (messageId: string) => sessions.has(messageId);

  const buildCard = (inspected: BotSettingsInspectResult) =>
    botSettingsCard({
      locale: ports.locale(),
      appId: inspected.appId,
      generation: inspected.generation,
      name: inspected.name,
      provider: inspected.provider,
      current: inspected.current,
    });

  async function handleAction(input: CardAction): Promise<CardActionResponse | null> {
    if (!isBotSettingsAction(input.value)) return null;
    const locale = ports.locale();
    const m = messages(locale);
    const denied = (): CardActionResponse => ({ toast: { type: "error", content: ports.deniedToast() } });
    const session = sessions.get(input.messageId);
    if (!session) {
      // After plugin restart (in-memory session lost): verified owner sees expired card; non-owner is denied.
      if (!ports.isAuthorized(input.operatorOpenId)) return denied();
      return {
        card: { type: "raw", data: botSettingsExpiredCard({ locale }) },
        toast: { type: "error", content: m.botSettingsExpiredToast },
      };
    }

    if (
      session.ownerOpenId !== input.operatorOpenId ||
      session.chatId !== input.chatId ||
      !ports.isAuthorized(session.ownerOpenId, session.verifiedAt)
    ) {
      return denied();
    }

    if (now() >= session.expiresAt || !ports.validateTarget(session)) {
      sessions.delete(input.messageId);
      return {
        card: { type: "raw", data: botSettingsExpiredCard({ locale, name: session.name }) },
        toast: { type: "error", content: m.botSettingsExpiredToast },
      };
    }

    const op = input.value.op;
    if (op === "cancel") {
      sessions.delete(input.messageId);
      return {
        card: { type: "raw", data: botSettingsCancelledCard({ locale, name: session.name }) },
        toast: { type: "info", content: m.botSettingsCancelled },
      };
    }

    if (op !== "save") return denied();

    const resolved = resolveSettingsSubmission({
      provider: session.provider,
      current: session.current,
      formValue: input.formValue,
    });
    if (!resolved) return denied();

    const outcome = await applySettingsUpdate(ports.applyPort, session.agentId, resolved);
    sessions.delete(input.messageId);

    // L-AUTH-AFTER-AWAIT: re-check authorization before returning card.
    if (!ports.isAuthorized(session.ownerOpenId, session.verifiedAt)) return denied();

    if (!outcome.ok) {
      return {
        card: {
          type: "raw",
          data: botSettingsFailedCard({
            locale,
            name: session.name,
            provider: session.provider,
            failedStep: outcome.failedStep,
            busy: outcome.busy,
            actual: outcome.actual,
          }),
        },
        toast: { type: "error", content: outcome.busy ? m.botSettingsBusyToast : m.botSettingsFailedTitle },
      };
    }

    if (ports.onUpdated) {
      try { await ports.onUpdated(session, resolved); } catch { /* best-effort refresh */ }
    }
    if (!ports.isAuthorized(session.ownerOpenId, session.verifiedAt)) return denied();

    return {
      card: {
        type: "raw",
        data: botSettingsUpdatedCard({
          locale,
          name: session.name,
          provider: session.provider,
          values: resolved.values,
          thinkingAdjusted: resolved.thinkingAdjusted,
        }),
      },
      toast: { type: "info", content: m.botSettingsUpdatedTitle },
    };
  }

  return { remember, owns, isBotSettingsAction, buildCard, handleAction };
}
