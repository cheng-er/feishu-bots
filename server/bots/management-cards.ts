import { managementEn } from "../../shared/i18n/en.ts";
import { managementZhCN } from "../../shared/i18n/zh-CN.ts";
import { buttonRow, callbackButton, card, escapeMarkdown, field, fillTemplate, header, hr, inlineButtons, markdown, note, plain, standardIcon, text } from "../../shared/card-kit.ts";
import type { WizardSnapshot } from "../../shared/provision.ts";
import { messages } from "../i18n.ts";
import { resolveDashboardStatus, sortDashboardRows, type DashboardStatus } from "./management-dashboard.ts";
import { botChatButton, fieldHeader, isKnownModeProvider, modeLabel, providerModeOptions, translateMode, translateThinking } from "./setup-cards.ts";

export type ManagementLocale = "en" | "zh-CN";
export type ManagementStatus = "online" | "disabled" | "error" | "repair";
export type ManagementRow = {
  appId: string;
  name: string;
  status: ManagementStatus;
  model: string;
  cwd: string;
  generation: string;
  managementRevision?: string;
  dashboardStatus?: DashboardStatus;
  pendingApprovals?: number;
  provider?: string;
  modeId?: string;
};
export type ManagementInlineConfirm = {
  appId: string;
  action: "disable" | "delete";
  token: string;
  inFlightCount?: number;
};
/** 列表显示用的模型目录和工作目录预设（与新建表单同一份）；读不到时为 undefined。 */
export type ManagementDisplay = Pick<WizardSnapshot, "providers" | "directories">;
const bounded = (value: string, limit: number) => [...value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ")].slice(0, limit).join("");
const strings = (locale?: ManagementLocale) => locale === "en" ? managementEn : managementZhCN;
/** 显示用的名字：去掉控制字符、限长、去首尾空白；空白时显示「未命名」。 */
const nameOf = (name: string, t: { unnamed: string }) => bounded(name, 120).trim() || t.unnamed;
const DASHBOARD_STATUS_COLOR: Record<DashboardStatus, string> = {
  waiting: "orange",
  busy: "blue",
  session_closed: "orange",
  error: "red",
  idle: "green",
  disabled: "neutral",
};
const AUTO_SUFFIX = /-[0-9a-f]{32}$/;

// display 来自守护进程，形状不可信：任何一层缺失或类型不对都退回原值，不抛错。
const list = (value: unknown): readonly unknown[] => Array.isArray(value) ? value : [];
const prop = (value: unknown, key: string): unknown => value !== null && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
const nonBlank = (value: unknown): string | undefined => typeof value === "string" && value.trim() ? value : undefined;

/** 模型显示成「厂商 · 模型名」，和新建表单下拉框一致；查不到或名字缺失时退回原 ID。 */
export function modelLabel(modelId: string, display?: ManagementDisplay): string {
  for (const provider of list(prop(display, "providers"))) {
    const model = list(prop(provider, "models")).find(item => prop(item, "id") === modelId);
    const providerName = nonBlank(prop(provider, "label"));
    const modelName = nonBlank(prop(model, "label"));
    if (providerName && modelName) return `${providerName} · ${modelName}`;
  }
  return modelId;
}

/** 目录显示短名：预设目录用它的名字；自动新建的目录去掉 32 位哈希后缀并注明；其他取文件夹名。 */
export function directoryLabel(cwd: string, t: { autoDir: string }, display?: ManagementDisplay): string {
  const preset = list(prop(prop(display, "directories"), "directories")).find(item => prop(item, "path") === cwd);
  const presetName = nonBlank(prop(preset, "name"));
  if (presetName) return presetName;
  const base = cwd.split(/[\\/]/).filter(Boolean).pop() ?? cwd;
  const short = base.replace(AUTO_SUFFIX, "");
  return short !== base && short ? fillTemplate(t.autoDir, { name: short }) : base;
}

export function managementLoadingCard(locale?: ManagementLocale) {
  const t = strings(locale);
  return card(header("list", t.title), [note(t.loading)]);
}

// The service supplies only authorized, bounded rows and server-issued page tokens.
export function managementListCard(
  rows: readonly ManagementRow[],
  options: {
    locale?: ManagementLocale;
    previousToken?: string;
    nextToken?: string;
    display?: ManagementDisplay;
    totalPendingApprovals?: number;
    offset?: number;
    listRevision?: string;
    chatId?: string;
    verifiedAt?: string;
    seq?: number;
    confirming?: ManagementInlineConfirm;
  } = {},
) {
  const t = strings(options.locale);
  const sorted = sortDashboardRows(rows);
  const elements: object[] = [];
  const totalPending = options.totalPendingApprovals ?? sorted.reduce(
    (sum, row) => sum + (resolveDashboardStatus(row) === "waiting" ? Math.max(1, row.pendingApprovals ?? 0) : 0),
    0,
  );
  if (totalPending > 0) {
    elements.push(markdown(fillTemplate(t.pendingBanner, { count: totalPending }), {
      icon: standardIcon("approval_outlined", "orange"),
    }));
  }
  const cardMeta: Record<string, string | number> = {
    ...(options.chatId ? { chatId: options.chatId } : {}),
    ...(options.verifiedAt ? { verifiedAt: options.verifiedAt } : {}),
    ...(options.offset !== undefined ? { offset: options.offset } : {}),
    ...(typeof options.seq === "number" && Number.isInteger(options.seq) && options.seq >= 0 ? { seq: options.seq } : {}),
  };
  if (!sorted.length) elements.push(markdown(t.empty, { icon: standardIcon("robot-add_outlined", "grey") }));
  sorted.forEach((row, index) => {
    if (index > 0 || totalPending > 0) elements.push(hr());
    const dashStatus = resolveDashboardStatus(row);
    const revMeta = row.managementRevision ? { managementRevision: row.managementRevision } : {};
    const value = (action: string, extra: Record<string, unknown> = {}) => ({
      action,
      appId: row.appId,
      generation: row.generation,
      ...revMeta,
      ...cardMeta,
      ...extra,
    });
    if (options.confirming && options.confirming.appId === row.appId) {
      const isDelete = options.confirming.action === "delete";
      const displayName = nameOf(row.name, t);
      elements.push(text(fillTemplate(isDelete ? t.inlineDeletePrompt : t.inlineDisablePrompt, { name: displayName })));
      if (options.confirming.inFlightCount && options.confirming.inFlightCount > 0) {
        elements.push(note(fillTemplate(t.tasksImpact, { count: options.confirming.inFlightCount })));
      }
      if (isDelete && row.cwd && row.cwd !== "-") {
        elements.push(note(fillTemplate(t.pathLabel, { path: bounded(row.cwd, 300) })));
      }
      elements.push(inlineButtons(
        callbackButton(
          t.inlineConfirm,
          isDelete ? "danger_filled" : "primary_filled",
          value("confirm", { op: options.confirming.action, token: options.confirming.token }),
        ),
        callbackButton(
          t.cancel,
          "default",
          value("cancel", { op: options.confirming.action, token: options.confirming.token }),
        ),
      ));
      return;
    }
    const statusLabel = dashStatus === "waiting"
      ? fillTemplate(t.waiting, { count: Math.max(1, row.pendingApprovals ?? 1) })
      : t[dashStatus];
    elements.push({ tag: "column_set", flex_mode: "none", horizontal_spacing: "8px", columns: [
      { tag: "column", width: "weighted", weight: 1, vertical_align: "center", elements: [markdown(`**${escapeMarkdown(bounded(row.name, 120), t.unnamed)}**`)] },
      { tag: "column", width: "auto", vertical_align: "center", elements: [markdown(`<text_tag color='${DASHBOARD_STATUS_COLOR[dashStatus]}'>${statusLabel}</text_tag>`)] },
    ] });
    elements.push(field(t.modelLabel, bounded(modelLabel(row.model, options.display), 100)));
    elements.push(field(t.dirLabel, bounded(directoryLabel(row.cwd, t, options.display), 300)));
    if (row.provider && row.modeId) {
      const resolvedMode = modeLabel(row.provider, row.modeId, options.locale ?? "zh-CN", { recommended: false });
      if (resolvedMode) {
        elements.push(field(t.modeLabel, bounded(shortModeLabel(resolvedMode), 80)));
      }
    }
    const isInteractiveOnline = row.status === "online" && dashStatus !== "session_closed" && dashStatus !== "error" && dashStatus !== "disabled";
    const moreOptions: { text: object; value: string }[] = [];
    if (isInteractiveOnline) moreOptions.push({ text: plain(t.settings), value: "settings" });
    if (row.status === "online" || row.status === "error") moreOptions.push({ text: plain(t.disable), value: "disable" });
    moreOptions.push({ text: plain(t.delete), value: "delete" });
    const more = { tag: "overflow", options: moreOptions, value: value("more") };
    const actions: object[] = [];
    if (isInteractiveOnline) {
      const chat = botChatButton(t.chat, row.appId, { size: "small" });
      if (chat) actions.push(chat);
    } else if (row.status === "disabled") {
      actions.push(callbackButton(t.enable, "primary", value("enable"), { size: "small" }));
    }
    actions.push(more);
    elements.push({
      tag: "column_set", flex_mode: "none", horizontal_spacing: "8px",
      columns: actions.map(item => ({ tag: "column", width: "auto", vertical_align: "center", elements: [item] })),
    });
  });
  const footer: object[] = [];
  const currentOffset = options.offset ?? 0;
  if (options.previousToken) {
    footer.push(callbackButton(t.previous, "default", {
      ...cardMeta,
      action: "page",
      token: options.previousToken,
      ...(options.offset !== undefined ? { offset: Math.max(0, currentOffset - 5) } : {}),
      ...(options.listRevision ? { listRevision: options.listRevision } : {}),
    }));
  }
  if (options.nextToken) {
    footer.push(callbackButton(t.next, "default", {
      ...cardMeta,
      action: "page",
      token: options.nextToken,
      ...(options.offset !== undefined ? { offset: currentOffset + 5 } : {}),
      ...(options.listRevision ? { listRevision: options.listRevision } : {}),
    }));
  }
  footer.push(callbackButton(t.refresh, "default", {
    action: "refresh",
    ...cardMeta,
  }));
  elements.push(hr(), inlineButtons(...footer));
  return card(header("list", t.title), elements);
}

export function managementConfirmCard(input: { action: "disable" | "delete"; token: string; name: string; locale?: ManagementLocale; inFlightCount?: number; cwd?: string }) {
  const t = strings(input.locale);
  const isDelete = input.action === "delete";
  const name = nameOf(input.name, t);
  const elements: object[] = [text(isDelete ? t.deleteImpact : t.disableImpact)];
  if (input.inFlightCount && input.inFlightCount > 0) elements.push(text(fillTemplate(t.tasksImpact, { count: input.inFlightCount })));
  if (isDelete && input.cwd && input.cwd !== "-") elements.push(note(fillTemplate(t.pathLabel, { path: bounded(input.cwd, 300) })));
  elements.push(buttonRow(
    callbackButton(isDelete ? t.confirmDelete : t.confirmDisable, isDelete ? "danger_filled" : "primary_filled", { action: "confirm", token: input.token }),
    callbackButton(t.cancel, "default", { action: "cancel", token: input.token }),
  ));
  return card(header("warn", fillTemplate(isDelete ? t.deleteTitle : t.disableTitle, { name })), elements);
}

/** 确认卡点完后原地换成的结果卡（不带按钮）。 */
export function managementResultCard(input: { action: "disable" | "delete" | "cancel"; name: string; locale?: ManagementLocale }) {
  const t = strings(input.locale);
  if (input.action === "cancel") return card(header("ended", t.cancel, { icon: "close_outlined" }), [note(t.doneCancel)]);
  const name = nameOf(input.name, t);
  return input.action === "disable"
    ? card(header("success", fillTemplate(t.doneDisable, { name })), [note(t.doneDisableBody)])
    : card(header("success", fillTemplate(t.doneDelete, { name })), [note(t.doneDeleteBody)]);
}

export function managementDoneToast(action: "disable" | "delete", name: string, locale?: ManagementLocale): string {
  const t = strings(locale);
  return fillTemplate(action === "disable" ? t.doneDisable : t.doneDelete, { name: nameOf(name, t) });
}

export type BotSettingsProvider = WizardSnapshot["providers"][number];
export type BotSettingsValues = {
  model: string | null;
  thinkingOptionId: string | null;
  modeId: string | null;
};
export type ThinkingAdjustment =
  | { kind: "changed"; id: string; label: string }
  | { kind: "cleared" };

const shortModeLabel = (full: string) => full.split(" · ")[0] || full;

function formatSettingsSummary(
  provider: BotSettingsProvider,
  values: BotSettingsValues,
  locale: ManagementLocale,
) {
  const m = messages(locale);
  const modelEntry = values.model ? provider.models.find(item => item.id === values.model) : undefined;
  const modelText = modelEntry
    ? `${provider.label} · ${modelEntry.label}`
    : values.model || m.botSettingsNone;
  const thinkingEntry = values.thinkingOptionId
    ? modelEntry?.thinkingOptions.find(item => item.id === values.thinkingOptionId)
    : undefined;
  const thinkingText = values.thinkingOptionId
    ? translateThinking(values.thinkingOptionId, thinkingEntry?.label ?? values.thinkingOptionId, m)
    : m.botSettingsNone;
  const modeEntry = values.modeId ? provider.modes.find(item => item.id === values.modeId) : undefined;
  const resolvedMode = values.modeId ? modeLabel(provider.id, values.modeId, locale, { recommended: false }) : null;
  const modeText = values.modeId
    ? shortModeLabel(resolvedMode ?? translateMode(values.modeId, modeEntry?.label ?? values.modeId, m))
    : m.botSettingsNone;
  return { modelText, thinkingText, modeText, modelEntry };
}

export function botSettingsCard(input: {
  locale?: ManagementLocale;
  appId: string;
  generation: string;
  name?: string;
  provider: BotSettingsProvider;
  current: BotSettingsValues;
}) {
  const locale = input.locale ?? "zh-CN";
  const m = messages(locale);
  const t = strings(locale);
  const subtitle = input.name?.trim() ? bounded(input.name, 120).trim() : t.unnamed;
  const summary = formatSettingsSummary(input.provider, input.current, locale);

  const select = (name: string, placeholder: string, items: { id: string; label: string }[], initial?: string | null) => ({
    tag: "select_static",
    name,
    required: true,
    width: "fill",
    placeholder: plain(placeholder),
    options: items.map(item => ({ text: plain(item.label), value: item.id })),
    ...(initial && items.some(item => item.id === initial) ? { initial_option: initial } : {}),
  });

  const elements: object[] = [
    markdown(`**${m.botSettingsCurrent}**`),
    field(m.botSettingsLabelModel, bounded(summary.modelText, 120)),
    field(m.botSettingsLabelThinking, bounded(summary.thinkingText, 80)),
    field(m.botSettingsLabelMode, bounded(summary.modeText, 80)),
    hr(),
    fieldHeader(m.b6ProviderModel, m.botSettingsModelDesc),
    select(
      "model",
      m.b6ProviderModelPlaceholder,
      input.provider.models.map(item => ({ id: item.id, label: `${input.provider.label} · ${item.label}` })),
      input.current.model,
    ),
  ];

  const activeModel = summary.modelEntry ?? input.provider.models[0];
  const thinkingOptions = activeModel?.thinkingOptions ?? [];
  if (thinkingOptions.length) {
    elements.push(
      fieldHeader(m.b6Thinking, m.b6ThinkingDesc),
      select(
        "thinkingOptionId",
        m.b6ThinkingPlaceholder,
        thinkingOptions.map(item => ({ id: item.id, label: translateThinking(item.id, item.label, m) })),
        input.current.thinkingOptionId,
      ),
    );
  }

  const modeItems = isKnownModeProvider(input.provider.id)
    ? providerModeOptions(input.provider, locale, { recommended: false })
    : input.provider.modes.map(item => ({ id: item.id, label: translateMode(item.id, item.label, m) }));
  if (modeItems.length) {
    elements.push(
      fieldHeader(m.b6Mode, m.b6ModeDesc),
      select(
        "modeId",
        m.b6ModePlaceholder,
        modeItems,
        input.current.modeId,
      ),
    );
  }

  const baseValue = { action: "bot_settings", appId: input.appId, generation: input.generation };
  elements.push(
    note(m.botSettingsHint),
    buttonRow(
      callbackButton(m.botSettingsSave, "primary_filled", { ...baseValue, op: "save" }, { name: "save", form_action_type: "submit" }),
      callbackButton(m.m3Cancel, "default", { ...baseValue, op: "cancel" }, { name: "cancel" }),
    ),
  );

  return card(header("form", m.botSettingsTitle, { subtitle, icon: "setting_outlined" }), [
    { tag: "form", name: "bot_settings_form", elements },
  ]);
}

export function botSettingsUpdatedCard(input: {
  locale?: ManagementLocale;
  name?: string;
  provider: BotSettingsProvider;
  values: BotSettingsValues;
  thinkingAdjusted?: ThinkingAdjustment | null;
}) {
  const locale = input.locale ?? "zh-CN";
  const m = messages(locale);
  const t = strings(locale);
  const subtitle = input.name?.trim() ? bounded(input.name, 120).trim() : t.unnamed;
  const summary = formatSettingsSummary(input.provider, input.values, locale);
  const elements: object[] = [
    field(m.botSettingsLabelModel, bounded(summary.modelText, 120)),
    field(m.botSettingsLabelThinking, bounded(summary.thinkingText, 80)),
    field(m.botSettingsLabelMode, bounded(summary.modeText, 80)),
  ];
  if (input.thinkingAdjusted?.kind === "changed") {
    const label = translateThinking(input.thinkingAdjusted.id, input.thinkingAdjusted.label, m);
    elements.push(note(fillTemplate(m.botSettingsThinkingChanged, { thinking: label })));
  } else if (input.thinkingAdjusted?.kind === "cleared") {
    elements.push(note(m.botSettingsThinkingCleared));
  }
  elements.push(note(m.botSettingsUpdatedHint));
  return card(header("success", m.botSettingsUpdatedTitle, { subtitle }), elements);
}

export function botSettingsFailedCard(input: {
  locale?: ManagementLocale;
  name?: string;
  provider: BotSettingsProvider;
  failedStep: "config" | "model" | "thinking" | "mode";
  busy?: boolean;
  actual?: BotSettingsValues | null;
}) {
  const locale = input.locale ?? "zh-CN";
  const m = messages(locale);
  const t = strings(locale);
  const subtitle = input.name?.trim() ? bounded(input.name, 120).trim() : t.unnamed;
  const stepName = input.failedStep === "model" ? m.botSettingsStepModel
    : input.failedStep === "thinking" ? m.botSettingsStepThinking
    : input.failedStep === "mode" ? m.botSettingsStepMode
    : undefined;
  const reason = input.busy
    ? m.botSettingsBusy
    : stepName
    ? fillTemplate(m.botSettingsFailedStep, { step: stepName })
    : m.botSettingsFailedConfig;
  const elements: object[] = [text(reason)];
  if (input.actual) {
    const summary = formatSettingsSummary(input.provider, input.actual, locale);
    elements.push(
      hr(),
      markdown(`**${m.botSettingsActual}**`),
      field(m.botSettingsLabelModel, bounded(summary.modelText, 120)),
      field(m.botSettingsLabelThinking, bounded(summary.thinkingText, 80)),
      field(m.botSettingsLabelMode, bounded(summary.modeText, 80)),
    );
  }
  return card(header("error", m.botSettingsFailedTitle, { subtitle }), elements);
}

export function botSettingsExpiredCard(input: { locale?: ManagementLocale; name?: string } = {}) {
  const locale = input.locale ?? "zh-CN";
  const m = messages(locale);
  const subtitle = input.name?.trim() ? bounded(input.name, 120).trim() : undefined;
  return card(header("ended", m.botSettingsExpiredTitle, { subtitle, icon: "time_outlined" }), [
    text(m.botSettingsExpiredBody),
  ]);
}

export function botSettingsCancelledCard(input: { locale?: ManagementLocale; name?: string } = {}) {
  const locale = input.locale ?? "zh-CN";
  const m = messages(locale);
  const subtitle = input.name?.trim() ? bounded(input.name, 120).trim() : undefined;
  return card(header("ended", m.m3Cancel, { subtitle, icon: "close_outlined" }), [
    note(m.botSettingsCancelled),
  ]);
}
