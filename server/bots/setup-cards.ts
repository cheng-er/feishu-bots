import {
  AUTO_DIRECTORY_KEY,
  encodeProviderModel,
  recommendedModeId,
  recommendedProviderModel,
  recommendedThinkingOptionId,
  type WizardSelection,
  type WizardSnapshot,
} from "../../shared/provision.ts";
import type { Locale } from "../../shared/settings.ts";
import { messages } from "../i18n.ts";

const plain = (content: string) => ({ tag: "plain_text", content });
const option = (name: string, value: string) => ({ text: plain(name), value });
function id(value: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 128) throw new Error("Invalid card identity");
  return value;
}

type Messages = ReturnType<typeof messages>;

function formatRecommended(base: string, recommended: boolean, locale: Locale, m: Messages): string {
  if (!recommended) return base;
  return locale === "zh-CN" ? `${base}（${m.m3Recommended}）` : `${base} (${m.m3Recommended})`;
}

function translateThinking(optionId: string, fallback: string, m: Messages): string {
  switch (optionId.toLowerCase()) {
    case "low": return m.m3ThinkingLow;
    case "medium":
    case "med": return m.m3ThinkingMedium;
    case "high": return m.m3ThinkingHigh;
    case "max":
    case "xhigh":
    case "highest": return m.m3ThinkingMax;
    case "minimal": return m.m3ThinkingMinimal;
    case "off":
    case "none": return m.m3ThinkingOff;
    default: return fallback;
  }
}

function translateMode(modeId: string, fallback: string, m: Messages): string {
  switch (modeId) {
    case "full-access":
    case "bypassPermissions":
    case "yolo":
    case "dontAsk":
      return m.m3ModeFullAccess;
    case "auto":
    case "default":
      return m.m3ModeConfirm;
    case "acceptEdits":
    case "edit":
      return m.m3ModeAcceptEdits;
    case "plan":
      return m.m3ModePlan;
    case "read-only":
      return m.m3ModeReadOnly;
    case "build":
      return m.m3ModeBuild;
    default:
      return fallback;
  }
}

function fieldHeader(title: string, description: string): object {
  return { tag: "markdown", text_size: "normal", content: `**${title}**\n${description}` };
}

function buttonRow(columns: { weight?: number; element: object }[]): object {
  return {
    tag: "column_set",
    flex_mode: "none",
    horizontal_spacing: "8px",
    columns: columns.map(col => ({
      tag: "column",
      width: "weighted",
      weight: col.weight ?? 1,
      elements: [col.element],
    })),
  };
}

export function setupConfirmationCard({ locale, operationId, url, expiresInSeconds }: {
  locale: Locale; operationId: string; url: string; expiresInSeconds: number;
}) {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || !Number.isSafeInteger(expiresInSeconds) || expiresInSeconds <= 0) {
    throw new Error("Invalid confirmation link or expiry");
  }
  const m = messages(locale);
  return { schema: "2.0", config: { update_multi: true }, header: { title: plain(m.m3ConfirmTitle), template: "orange" }, body: { elements: [
    { tag: "markdown", content: `${m.m3ConfirmBody}\n${m.m3Expires}: ${expiresInSeconds}` },
    { tag: "button", type: "primary", text: plain(m.m3Confirm), behaviors: [{ type: "open_url",
      default_url: url, pc_url: url, android_url: url, ios_url: url }] },
    { tag: "button", type: "default", text: plain(m.m3Cancel), behaviors: [{ type: "callback",
      value: { action: "new_bot_cancel", operationId: id(operationId) } }] },
  ] } };
}

export function setupResultCard({ locale, state }: { locale: Locale; state: "created" | "failed" }) {
  const m = messages(locale);
  return { schema: "2.0", config: { update_multi: true }, header: { title: plain(state === "created" ? m.m3Created : m.m3Failed),
    template: state === "created" ? "green" : "red" }, body: { elements: [
    { tag: "markdown", content: state === "created" ? m.m3CreatedBody : m.m3FailedBody },
  ] } };
}

/** Terminal replacement card sent when a confirmation link is cancelled or expired, keeping schema/config parity and removing all interactive buttons. */
export function setupWithdrawnCard({ locale, reason }: { locale: Locale; reason: "cancelled" | "expired" }) {
  const m = messages(locale);
  const title = reason === "expired" ? m.expired : m.m3Cancelled;
  return {
    schema: "2.0" as const,
    config: { update_multi: true },
    header: { title: plain(title), template: "grey" as const },
    body: { elements: [{ tag: "markdown" as const, content: m.m3ConfirmationClosed }] },
  };
}

export function setupWelcomeCard(locale: Locale) {
  return { schema: "2.0", body: { elements: [{ tag: "markdown", content: messages(locale).m3Welcome }] } };
}

export function setupWelcomeFailureCard(locale: Locale, code: string) {
  const card = setupResultCard({ locale, state: "failed" });
  const m = messages(locale);
  const reason = code === "WELCOME_RECEIPT_UNKNOWN" ? m.m3WelcomeUnconfirmed : m.m3WelcomeRejected;
  card.body.elements[0].content = `${reason} (${code})`;
  return card;
}

export function setupWizardCard({ locale, formId, revision, step, snapshot, draft }: {
  locale: Locale;
  formId: string;
  revision: number;
  step: 1 | 2 | 3;
  snapshot: WizardSnapshot;
  draft: Partial<WizardSelection>;
}) {
  const m = messages(locale);
  const effectiveStep = step === 1 ? 1 : 2;
  const select = (name: string, label: string, items: { id: string; label: string }[], initial?: string) => ({
    tag: "select_static",
    name,
    required: true,
    width: "fill",
    placeholder: plain(label),
    options: items.map(o => option(o.label, o.id)),
    ...(initial && items.some(o => o.id === initial) ? { initial_option: initial } : {}),
  });
  const wizardButton = (label: string, direction: "back" | "next", submit: boolean) => ({
    tag: "button",
    name: direction,
    type: direction === "next" ? "primary" : "default",
    width: "fill",
    ...(submit ? { form_action_type: "submit" } : {}),
    text: plain(label),
    behaviors: [{ type: "callback", value: { action: "new_bot_submit", formId: id(formId), revision, direction } }],
  });

  let elements: object[];
  if (effectiveStep === 1) {
    const directories = snapshot.directories.directories.map(d => ({ id: d.key, label: d.name }));
    if (snapshot.directories.autoCreateRoot) directories.push({ id: AUTO_DIRECTORY_KEY, label: m.m3Auto });

    const recPm = recommendedProviderModel(snapshot);
    const recValue = recPm ? encodeProviderModel(recPm.provider, recPm.model) : undefined;
    const providerModels = snapshot.providers.flatMap(provider =>
      provider.models.map(model => {
        const value = encodeProviderModel(provider.id, model.id);
        const recommended = value === recValue;
        return {
          id: value,
          label: formatRecommended(`${provider.label} · ${model.label}`, recommended, locale, m),
          recommended,
        };
      }),
    );
    providerModels.sort((a, b) => Number(b.recommended) - Number(a.recommended));

    const draftPm = draft.provider && draft.model ? encodeProviderModel(draft.provider, draft.model) : undefined;
    const initialPm = draftPm && providerModels.some(item => item.id === draftPm) ? draftPm : recValue;

    elements = [
      fieldHeader(m.m3Role, m.m3RoleDesc),
      {
        tag: "input",
        name: "role",
        required: true,
        width: "fill",
        placeholder: plain(m.m3RolePlaceholder),
        ...(draft.role ? { default_value: draft.role } : {}),
      },
      fieldHeader(m.m3Directory, m.m3DirectoryDesc),
      select("directoryKey", m.m3DirectoryPlaceholder, directories, draft.directoryKey),
      fieldHeader(m.b6ProviderModel, m.b6ProviderModelDesc),
      select("providerModel", m.b6ProviderModelPlaceholder, providerModels, initialPm),
      buttonRow([{ weight: 1, element: wizardButton(m.b6Next, "next", true) }]),
    ];
  } else {
    const provider = snapshot.providers.find(p => p.id === draft.provider);
    const model = provider?.models.find(x => x.id === draft.model);
    if (!provider || !model) throw new Error("Model unavailable");

    elements = [];
    const recThinking = recommendedThinkingOptionId(model);
    const initialThinking = draft.thinkingOptionId && model.thinkingOptions.some(t => t.id === draft.thinkingOptionId)
      ? draft.thinkingOptionId
      : recThinking;
    const thinkingItems = model.thinkingOptions.map(t => ({
      id: t.id,
      base: translateThinking(t.id, t.label, m),
      label: formatRecommended(translateThinking(t.id, t.label, m), t.id === recThinking, locale, m),
    }));
    if (thinkingItems.length) {
      elements.push(
        fieldHeader(m.b6Thinking, m.b6ThinkingDesc),
        select("thinkingOptionId", m.b6ThinkingPlaceholder, thinkingItems, initialThinking),
      );
    }

    const recMode = recommendedModeId(provider);
    const initialMode = draft.modeId && provider.modes.some(x => x.id === draft.modeId)
      ? draft.modeId
      : recMode;
    const modeItems = provider.modes.map(mode => ({
      id: mode.id,
      base: translateMode(mode.id, mode.label, m),
      label: formatRecommended(translateMode(mode.id, mode.label, m), mode.id === recMode, locale, m),
    }));
    if (modeItems.length) {
      elements.push(
        fieldHeader(m.b6Mode, m.b6ModeDesc),
        select("modeId", m.b6ModePlaceholder, modeItems, initialMode),
      );
    }

    const dirLabel = draft.directoryKey === AUTO_DIRECTORY_KEY
      ? m.m3Auto
      : snapshot.directories.directories.find(d => d.key === draft.directoryKey)?.name ?? draft.directoryKey ?? m.m3Unnamed;
    const sep = locale === "zh-CN" ? "：" : ": ";
    const summaryLines = [
      `${m.m3Role}${sep}${draft.role ?? m.m3Unnamed}`,
      `${m.m3Directory}${sep}${dirLabel}`,
      `${m.b6ProviderModel}${sep}${provider.label} · ${model.label}`,
    ];
    const adjustSuffix = locale === "zh-CN" ? `（${m.m3SummaryAdjustHint}）` : ` (${m.m3SummaryAdjustHint})`;
    if (thinkingItems.length) {
      const selectedThinking = thinkingItems.find(t => t.id === initialThinking) ?? thinkingItems[0];
      summaryLines.push(`${m.b6Thinking}${sep}${selectedThinking.label}${adjustSuffix}`);
    }
    if (modeItems.length) {
      const selectedMode = modeItems.find(x => x.id === initialMode) ?? modeItems[0];
      summaryLines.push(`${m.b6Mode}${sep}${selectedMode.label}${adjustSuffix}`);
    }

    elements.push(
      { tag: "markdown", text_size: "normal", content: `**${m.m3SummaryTitle}**` },
      { tag: "div", text: plain(summaryLines.join("\n")) },
      buttonRow([
        { weight: 1, element: wizardButton(m.b6Back, "back", false) },
        { weight: 1, element: wizardButton(m.b6Create, "next", true) },
      ]),
    );
  }

  return {
    schema: "2.0",
    config: { update_multi: true },
    header: { title: plain(effectiveStep === 1 ? m.m3Step1Title : m.m3Step2Title), template: "blue" },
    body: { elements: [{ tag: "form", name: "new_bot_form", elements }] },
  };
}

export function setupIncompletePromptCard({ locale, promptId, name }: {
  locale: Locale;
  promptId: string;
  name?: string;
}) {
  const m = messages(locale);
  const displayName = name?.trim() ? name.trim() : m.m3Unnamed;
  return {
    schema: "2.0" as const,
    config: { update_multi: true },
    header: { title: plain(m.m3PendingPromptTitle), template: "orange" as const },
    body: {
      elements: [
        { tag: "div", text: plain(m.m3PendingPromptBody.replace("{{name}}", displayName)) },
        buttonRow([
          {
            weight: 1,
            element: {
              tag: "button",
              name: "resume",
              type: "primary",
              width: "fill",
              text: plain(m.m3Resume),
              behaviors: [{ type: "callback", value: { action: "new_bot_prompt", promptId: id(promptId), choice: "resume" } }],
            },
          },
          {
            weight: 2,
            element: {
              tag: "button",
              name: "abandon",
              type: "default",
              width: "fill",
              text: plain(m.m3AbandonAndRestart),
              behaviors: [{ type: "callback", value: { action: "new_bot_prompt", promptId: id(promptId), choice: "abandon" } }],
            },
          },
        ]),
      ],
    },
  };
}

export function setupOperationStatusCard({ locale, name, kind }: {
  locale: Locale;
  name?: string;
  kind: "in_progress" | "needs_attention";
}) {
  const m = messages(locale);
  const displayName = name?.trim() ? name.trim() : m.m3Unnamed;
  const text = (kind === "needs_attention" ? m.m3OperationNeedsAttention : m.m3OperationInProgress).replace("{{name}}", displayName);
  return {
    schema: "2.0" as const,
    config: { update_multi: true },
    header: { title: plain(kind === "needs_attention" ? m.m3Failed : m.m3Title), template: kind === "needs_attention" ? "orange" : "blue" },
    body: { elements: [{ tag: "markdown", content: text }] },
  };
}

export function setupWizardInvalidCard({ locale, formId, revision, reason }: { locale: Locale; formId: string; revision: number; reason?: string }) {
  const m = messages(locale);
  return {
    schema: "2.0",
    config: { update_multi: true },
    header: { title: plain(m.m3Failed), template: "red" },
    body: {
      elements: [
        { tag: "markdown", content: reason ?? m.b6Invalid },
        { tag: "button", type: "primary", width: "fill", text: plain(m.b6Restart), behaviors: [{ type: "callback", value: { action: "new_bot_submit", formId: id(formId), revision, direction: "restart" } }] },
      ],
    },
  };
}
