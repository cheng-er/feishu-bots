import {
  decodeProviderModel,
  encodeProviderModel,
  recommendedModeId,
  recommendedProviderModel,
  type WizardSelection,
  type WizardSnapshot,
} from "../../shared/provision.ts";
import type { Locale } from "../../shared/settings.ts";
import { AppIdSchema } from "../../shared/state.ts";
import { buttonRow, callbackButton, card, field, fillTemplate, header, markdown, note, plain, text } from "../../shared/card-kit.ts";
import { messages } from "../i18n.ts";
import { BOT_NAME_MAX } from "./default-name.ts";

const option = (name: string, value: string) => ({ text: plain(name), value });
function id(value: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 128) throw new Error("Invalid card identity");
  return value;
}

type Messages = ReturnType<typeof messages>;
const named = (name?: string) => name?.trim() ? name.trim() : undefined;
const minutes = (seconds: number) => Math.max(1, Math.ceil(seconds / 60));

function formatRecommended(base: string, recommended: boolean, locale: Locale, m: Messages): string {
  if (!recommended) return base;
  return locale === "zh-CN" ? `${base}（${m.m3Recommended}）` : `${base} (${m.m3Recommended})`;
}

export function translateThinking(optionId: string, fallback: string, m: Messages): string {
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

type ModeMessageKey =
  | "m3ModeCodexAuto"
  | "m3ModeCodexAutoReview"
  | "m3ModeFullAccessRecommended"
  | "m3ModeConfirm"
  | "m3ModeAcceptEditsAskCmd"
  | "m3ModeAutoDecide"
  | "m3ModePlan";

const G5_MODE_KEYS: Record<string, Record<string, ModeMessageKey>> = Object.assign(Object.create(null), {
  codex: Object.assign(Object.create(null), {
    auto: "m3ModeCodexAuto",
    "auto-review": "m3ModeCodexAutoReview",
    "full-access": "m3ModeFullAccessRecommended",
  }),
  antigravity: Object.assign(Object.create(null), {
    default: "m3ModeConfirm",
    "accept-edits": "m3ModeAcceptEditsAskCmd",
    auto: "m3ModeAutoDecide",
    plan: "m3ModePlan",
    "full-access": "m3ModeFullAccessRecommended",
  }),
  "terminal-claude": Object.assign(Object.create(null), {
    default: "m3ModeConfirm",
    acceptEdits: "m3ModeAcceptEditsAskCmd",
    auto: "m3ModeAutoDecide",
    plan: "m3ModePlan",
    bypassPermissions: "m3ModeFullAccessRecommended",
  }),
});

const G5_RECOMMENDED_MODE: Record<string, string> = Object.assign(Object.create(null), {
  codex: "full-access",
  antigravity: "full-access",
  "terminal-claude": "bypassPermissions",
});

export function isKnownModeProvider(provider: string): boolean {
  return typeof provider === "string" && Object.hasOwn(G5_MODE_KEYS, provider);
}

/** P026-G6: provider name as displayed on cards (GPT, Gemini, 终端 Claude / Terminal Claude). */
export function providerDisplayName(providerId: string, fallback: string, locale: Locale): string {
  switch (providerId) {
    case "codex": return "GPT";
    case "antigravity": return "Gemini";
    case "terminal-claude": return messages(locale).newSessionTerminalClaude;
    default: return fallback || providerId;
  }
}

export type ModeLabelOptions = {
  /** Whether to append the "（推荐）" / "(recommended)" suffix on recommended direct-execution modes. Defaults to true (create form). */
  recommended?: boolean;
};

/** P026-G5: exact localized display label for a (provider, modeId) pair, or null when unlisted. */
export function modeLabel(
  provider: string,
  modeId: string,
  locale: Locale = "zh-CN",
  options?: ModeLabelOptions,
): string | null {
  if (typeof provider !== "string" || typeof modeId !== "string") return null;
  if (!Object.hasOwn(G5_MODE_KEYS, provider)) return null;
  const table = G5_MODE_KEYS[provider];
  if (!Object.hasOwn(table, modeId)) return null;
  const key = table[modeId];
  if (options?.recommended === false && key === "m3ModeFullAccessRecommended") {
    return messages(locale).m3ModeFullAccess;
  }
  return messages(locale)[key];
}

/** P026-G5: filter a provider's actual modes through the G5 table without duplicates or unlisted modes. */
export function providerModeOptions(
  provider: { id: string; modes: readonly { id: string; label: string }[] },
  locale: Locale = "zh-CN",
  options?: ModeLabelOptions,
): { id: string; label: string }[] {
  const out: { id: string; label: string }[] = [];
  const seenIds = new Set<string>();
  const seenLabels = new Set<string>();
  for (const mode of provider.modes) {
    if (seenIds.has(mode.id)) continue;
    const label = modeLabel(provider.id, mode.id, locale, options);
    if (!label || seenLabels.has(label)) continue;
    seenIds.add(mode.id);
    seenLabels.add(label);
    out.push({ id: mode.id, label });
  }
  return out;
}

/** P026-G5: recommended direct-execution mode ID for a provider. */
export function recommendedModeForProvider(
  provider: { id: string; modes: readonly { id: string; label: string }[] },
): string | undefined {
  const preferred = Object.hasOwn(G5_RECOMMENDED_MODE, provider.id) ? G5_RECOMMENDED_MODE[provider.id] : undefined;
  if (preferred && provider.modes.some(m => m.id === preferred)) return preferred;
  const legacyRec = recommendedModeId(provider as WizardSnapshot["providers"][number]);
  if (legacyRec && (!isKnownModeProvider(provider.id) || modeLabel(provider.id, legacyRec) !== null)) return legacyRec;
  if (isKnownModeProvider(provider.id)) return providerModeOptions(provider)[0]?.id;
  return provider.modes[0]?.id;
}

export function translateMode(modeId: string, fallback: string, m: Messages): string {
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
    case "accept-edits":
    case "edit":
      return m.m3ModeAcceptEditsAskCmd;
    case "auto-review":
      return m.m3ModeCodexAutoReview;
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

/** 表单字段标题：粗体标题 + 灰色说明。 */
export function fieldHeader(title: string, description: string): object {
  return markdown(`**${title}**\n<font color='grey'>${description}</font>`);
}

/** P023: before the bot exists its name is a prefill the owner can still change on the Feishu page. */
function editableName(name: string | undefined, m: Messages): string {
  const who = named(name);
  return who ? fillTemplate(m.m3NameEditable, { name: who }) : m.m3Unnamed;
}

export function setupConfirmationCard({ locale, operationId, url, expiresInSeconds, name }: {
  locale: Locale; operationId: string; url: string; expiresInSeconds: number; name?: string;
}) {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || !Number.isSafeInteger(expiresInSeconds) || expiresInSeconds <= 0) {
    throw new Error("Invalid confirmation link or expiry");
  }
  const m = messages(locale);
  return card(header("warn", m.m3ConfirmTitle, { subtitle: named(name), icon: "robot-add_outlined" }), [
    // P023: the name shown above is only prefilled; the owner can change it on the Feishu page.
    text(m.m3ConfirmBody + m.m3ConfirmNameHint),
    note(fillTemplate(m.m3Expires, { minutes: minutes(expiresInSeconds) })),
    buttonRow(
      { tag: "button", type: "primary_filled", text: plain(m.m3Confirm), behaviors: [{ type: "open_url",
        default_url: url, pc_url: url, android_url: url, ios_url: url }] },
      callbackButton(m.m3Cancel, "default", { action: "new_bot_cancel", operationId: id(operationId) }),
    ),
  ]);
}

export function botChatUrl(appId?: string): string | null {
  if (typeof appId !== "string" || !AppIdSchema.safeParse(appId).success) return null;
  return `https://applink.feishu.cn/client/bot/open?appId=${encodeURIComponent(appId)}`;
}

export function botChatButton(label: string, appId: string, extra: Record<string, unknown> = {}) {
  const url = botChatUrl(appId);
  if (!url) return null;
  return {
    tag: "button",
    text: plain(label),
    type: "primary_filled",
    behaviors: [{ type: "open_url", default_url: url }],
    ...extra,
  };
}

export function setupResultCard({ locale, state, name, appId }: { locale: Locale; state: "created" | "failed"; name?: string; appId?: string }) {
  const m = messages(locale);
  if (state === "failed") return card(header("error", m.m3Failed), [text(m.m3FailedBody)]);
  const who = named(name);
  const chat = appId ? botChatButton(m.m3Chat, appId, { width: "fill" }) : null;
  const elements: object[] = [text(m.m3CreatedBody)];
  if (chat) elements.push(chat);
  return card(header("success", who ? fillTemplate(m.m3CreatedTitle, { name: who }) : m.m3Created), elements);
}

/** P026-G4: step 1 in-place transition immediately after tapping Create. */
export function setupCreatingCard({ locale, name }: { locale: Locale; name?: string }) {
  const m = messages(locale);
  return card(header("progress", m.m3Creating, { subtitle: named(name), icon: "loading_outlined" }), [text(m.m3CreatingBody)]);
}

/** 飞书页面上确认之后、欢迎消息送达之前，确认卡原地换成这张。 */
export function setupStartingCard({ locale, name }: { locale: Locale; name?: string }) {
  const m = messages(locale);
  return card(header("progress", m.m3ApplicationCreated, { subtitle: named(name), icon: "loading_outlined" }), [text(m.m3CreatorBound)]);
}

/** Terminal replacement card sent when a confirmation link is cancelled or expired, keeping schema/config parity and removing all interactive buttons. */
export function setupWithdrawnCard({ locale, reason, name }: { locale: Locale; reason: "cancelled" | "expired"; name?: string }) {
  const m = messages(locale);
  const expired = reason === "expired";
  return card(header("ended", expired ? m.m3LinkExpiredTitle : m.m3Cancelled,
    { subtitle: named(name), icon: expired ? "time_outlined" : "close_outlined" }), [
    text(expired ? m.m3LinkExpiredBody : m.m3CancelledBody),
    note(m.m3ConfirmationClosed),
  ]);
}

export type SetupWelcomeDetails = {
  model?: string;
  directory?: string;
  mode?: string;
};

const shortModeLabel = (full: string) => full.split(" · ")[0] || full;

export function formatWelcomeMode(modeId: string, fallback: string, locale: Locale, provider?: string): string {
  const mapped = provider ? modeLabel(provider, modeId, locale, { recommended: false }) : null;
  return shortModeLabel(mapped ?? translateMode(modeId, fallback, messages(locale)));
}

export function setupWelcomeCard(locale: Locale, name?: string, details?: SetupWelcomeDetails) {
  const m = messages(locale);
  const who = named(name);
  const intro = who ? fillTemplate(m.m3WelcomeIntro, { name: who }) : m.m3WelcomeIntroNoName;
  const model = named(details?.model);
  const directory = named(details?.directory);
  const mode = named(details?.mode);
  const metaParts = [
    model ? fillTemplate(m.m3WelcomeMetaModel, { value: model }) : undefined,
    directory ? fillTemplate(m.m3WelcomeMetaDir, { value: directory }) : undefined,
    mode ? fillTemplate(m.m3WelcomeMetaMode, { value: mode }) : undefined,
  ].filter((part): part is string => !!part);
  const lines = metaParts.length ? [intro, metaParts.join(" · "), m.m3Welcome] : [intro, m.m3Welcome];
  return card(header("welcome", who ? fillTemplate(m.m3WelcomeTitle, { name: who }) : m.m3WelcomeTitleNoName), [text(lines.join("\n"))]);
}

export function setupWelcomeFailureCard(locale: Locale, code: string, name?: string, appId?: string) {
  const m = messages(locale);
  const reason = code === "WELCOME_RECEIPT_UNKNOWN" ? m.m3WelcomeUnconfirmed : m.m3WelcomeRejected;
  const chat = appId ? botChatButton(m.m3Chat, appId, { width: "fill" }) : null;
  const elements: object[] = [text(reason)];
  if (chat) elements.push(chat);
  elements.push(note(fillTemplate(m.m3ErrorCode, { code })));
  return card(header("warn", m.m3WelcomeIssueTitle, { subtitle: named(name) }), elements);
}

export function setupWizardCard({ locale, formId, revision, snapshot, draft }: {
  locale: Locale;
  formId: string;
  revision: number;
  step?: 1 | 2 | 3;
  snapshot: WizardSnapshot;
  draft: Partial<WizardSelection>;
}) {
  const m = messages(locale);
  const select = (
    name: string,
    label: string,
    items: { id: string; label: string }[],
    initial?: string,
    behaviors?: object[],
    required = true,
  ) => ({
    tag: "select_static",
    name,
    ...(required ? { required: true } : {}),
    width: "fill",
    placeholder: plain(label),
    options: items.map(o => option(o.label, o.id)),
    ...(initial && items.some(o => o.id === initial) ? { initial_option: initial } : {}),
    ...(behaviors ? { behaviors } : {}),
  });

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
  const initialPm = draftPm && providerModels.some(item => item.id === draftPm)
    ? draftPm
    : (recValue && providerModels.some(item => item.id === recValue) ? recValue : providerModels[0]?.id);
  const selectedPm = decodeProviderModel(initialPm);
  const selectedProvider = selectedPm ? snapshot.providers.find(p => p.id === selectedPm.provider) : undefined;
  const selectedModel = selectedProvider && selectedPm
    ? selectedProvider.models.find(x => x.id === selectedPm.model)
    : undefined;

  const recMode = selectedProvider ? recommendedModeForProvider(selectedProvider) : undefined;
  const modeItems = !selectedProvider
    ? []
    : isKnownModeProvider(selectedProvider.id)
      ? providerModeOptions(selectedProvider, locale)
      : selectedProvider.modes.map(mode => ({
        id: mode.id,
        label: formatRecommended(translateMode(mode.id, mode.label, m), mode.id === recMode, locale, m),
      }));
  const initialMode = draft.modeId && modeItems.some(x => x.id === draft.modeId)
    ? draft.modeId
    : (recMode && modeItems.some(x => x.id === recMode) ? recMode : modeItems[0]?.id);

  const carriedDraft: Partial<WizardSelection> = {
    ...(draft.role ? { role: draft.role } : {}),
    ...(selectedProvider && selectedModel ? { provider: selectedProvider.id, model: selectedModel.id } : {}),
    ...(initialMode ? { modeId: initialMode } : {}),
  };
  const validFormId = id(formId);

  const formElements: object[] = [
    fieldHeader(m.m3Role, m.m3RoleDesc),
    {
      tag: "input",
      name: "role",
      required: true,
      width: "fill",
      max_length: BOT_NAME_MAX,
      placeholder: plain(m.m3RolePlaceholder),
      ...(draft.role ? { default_value: draft.role } : {}),
    },
  ];

  if (modeItems.length) {
    formElements.push(
      fieldHeader(m.b6Mode, m.b6ModeDesc),
      select("modeId", m.b6ModePlaceholder, modeItems, initialMode),
    );
  }

  formElements.push(
    note(m.m3AutoDirNote),
    buttonRow({
      tag: "button",
      name: "create",
      type: "primary_filled",
      width: "fill",
      form_action_type: "submit",
      text: plain(m.m3CreateBtn),
      behaviors: [{ type: "callback", value: { action: "new_bot_submit", formId: validFormId, revision, direction: "create", draft: carriedDraft } }],
    }),
  );

  // P026-G6: Feishu form containers suppress standalone component callbacks; keep providerModel outside form for live mode updates.
  return card(header("form", m.m3Title), [
    fieldHeader(m.b6ProviderModel, m.b6ProviderModelDesc),
    select(
      "providerModel",
      m.b6ProviderModelPlaceholder,
      providerModels,
      initialPm,
      [{ type: "callback", value: { action: "new_bot_submit", formId: validFormId, revision, direction: "provider", draft: carriedDraft } }],
      false,
    ),
    { tag: "form", name: "new_bot_form", elements: formElements },
  ]);
}

/** 第 2 步提交后，表单原地换成这张摘要卡；之后不再更新。 */
export function setupSubmittedCard({ locale, snapshot, selection }: {
  locale: Locale; snapshot: WizardSnapshot; selection: Partial<WizardSelection>;
}) {
  const m = messages(locale);
  const name = named(selection.role) ?? m.m3Unnamed;
  const provider = snapshot.providers.find(p => p.id === selection.provider);
  const model = provider?.models.find(x => x.id === selection.model);
  const thinking = model?.thinkingOptions.find(t => t.id === selection.thinkingOptionId);
  const mode = provider?.modes.find(x => x.id === selection.modeId);
  const elements: object[] = [
    field(m.m3SummaryName, editableName(selection.role, m)),
    field(m.m3SummaryModel, provider && model ? `${provider.label} · ${model.label}` : selection.model ?? m.m3Unnamed),
  ];
  if (thinking) elements.push(field(m.m3SummaryThinking, translateThinking(thinking.id, thinking.label, m)));
  if (mode) {
    const resolved = provider ? modeLabel(provider.id, mode.id, locale, { recommended: false }) : null;
    elements.push(field(m.m3SummaryMode, resolved ?? translateMode(mode.id, mode.label, m)));
  }
  elements.push(note(m.m3Submitted));
  return card(header("success", m.m3SubmittedTitle, { subtitle: `${m.m3Title} · ${name}` }), elements);
}

export function setupIncompletePromptCard({ locale, promptId, name }: {
  locale: Locale;
  promptId: string;
  name?: string;
}) {
  const m = messages(locale);
  const displayName = named(name) ?? m.m3Unnamed;
  return card(header("warn", m.m3PendingPromptTitle, { icon: "edit-continue_outlined" }), [
    text(fillTemplate(m.m3PendingPromptBody, { name: displayName })),
    buttonRow(
      { tag: "button", name: "resume", type: "primary_filled", text: plain(m.m3Resume),
        behaviors: [{ type: "callback", value: { action: "new_bot_prompt", promptId: id(promptId), choice: "resume" } }] },
      { tag: "button", name: "abandon", type: "default", text: plain(m.m3AbandonAndRestart),
        behaviors: [{ type: "callback", value: { action: "new_bot_prompt", promptId: id(promptId), choice: "abandon" } }] },
    ),
  ]);
}

export function setupOperationStatusCard({ locale, name, kind }: {
  locale: Locale;
  name?: string;
  kind: "in_progress" | "needs_attention";
}) {
  const m = messages(locale);
  const displayName = named(name) ?? m.m3Unnamed;
  const attention = kind === "needs_attention";
  const body = fillTemplate(attention ? m.m3OperationNeedsAttention : m.m3OperationInProgress, { name: displayName });
  return card(header(attention ? "warn" : "progress", attention ? m.m3NeedsAttentionTitle : m.m3InProgressTitle,
    { subtitle: named(name) }), [text(body)]);
}

/** 表单不能继续时的卡：选项变了（changed）、上一个还没建完（busy）、没建成（failed）。按钮 value 都是 restart。 */
export function setupWizardInvalidCard({ locale, formId, revision, kind = "changed", remainingSeconds }: {
  locale: Locale; formId: string; revision: number; kind?: "changed" | "busy" | "failed"; remainingSeconds?: number;
}) {
  const m = messages(locale);
  const restart = (label: string) => callbackButton(label, "primary_filled",
    { action: "new_bot_submit", formId: id(formId), revision, direction: "restart" }, { width: "fill" });
  if (kind === "busy") {
    const elements: object[] = [text(m.m3Busy)];
    if (remainingSeconds !== undefined && Number.isFinite(remainingSeconds) && remainingSeconds > 0) {
      elements.push(note(fillTemplate(m.m3BusyRemaining, { minutes: minutes(remainingSeconds) })));
    }
    elements.push(restart(m.m3Refill));
    return card(header("warn", m.m3BusyTitle), elements);
  }
  if (kind === "failed") return card(header("error", m.m3Failed), [text(m.m3FailedBody), restart(m.m3Refill)]);
  return card(header("warn", m.m3ChangedTitle), [text(m.b6Invalid), restart(m.b6Restart)]);
}

/** 旧表单失效后原地换成的灰色卡：标题照旧，后面一个「已失效」标签。 */
export function setupClosedCard({ locale, reason }: { locale: Locale; reason: "moved" | "abandoned" | "expired" | "reconcile" }) {
  const m = messages(locale);
  const body = reason === "moved" ? m.m3FormMovedBelow
    : reason === "abandoned" ? m.m3FormAbandoned
    : reason === "expired" ? m.m3FormExpiredRestart
    : m.m3ConfirmationClosed;
  return card(header("ended", m.m3Title, { tags: [[m.m3ClosedTag, "neutral"]], icon: "robot-add_outlined" }), [text(body)]);
}

/** P026-G-R02: post-restart uncertain setup result card with an explicit discard button (never auto-retrying). */
export function setupUncertainCard({ locale, operationId, name }: {
  locale: Locale; operationId: string; name?: string;
}) {
  const m = messages(locale);
  const displayName = named(name) ?? m.m3Unnamed;
  return card(header("warn", m.m3NeedsAttentionTitle, { subtitle: named(name) }), [
    text(fillTemplate(m.m3UncertainBody, { name: displayName })),
    buttonRow(
      callbackButton(m.m3DiscardBtn, "default", { action: "new_bot_cancel", operationId: id(operationId), mode: "discard" }, { width: "fill" }),
    ),
  ]);
}

/** 读不到模型或工作目录时回给主人的卡。 */
export function setupUnavailableCard(locale: Locale) {
  const m = messages(locale);
  return card(header("error", m.m3UnavailableTitle), [text(m.m3SetupUnavailable)]);
}
