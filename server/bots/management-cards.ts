import { managementEn } from "../../shared/i18n/en.ts";
import { managementZhCN } from "../../shared/i18n/zh-CN.ts";
import { buttonRow, callbackButton, card, escapeMarkdown, field, fillTemplate, header, hr, inlineButtons, markdown, note, plain, standardIcon, text } from "../../shared/card-kit.ts";
import type { WizardSnapshot } from "../../shared/provision.ts";
import { botChatButton } from "./setup-cards.ts";

export type ManagementLocale = "en" | "zh-CN";
export type ManagementStatus = "online" | "disabled" | "error" | "repair";
export type ManagementRow = { appId: string; name: string; status: ManagementStatus; model: string; cwd: string; generation: string };
/** 列表显示用的模型目录和工作目录预设（与新建表单同一份）；读不到时为 undefined。 */
export type ManagementDisplay = Pick<WizardSnapshot, "providers" | "directories">;
const bounded = (value: string, limit: number) => [...value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ")].slice(0, limit).join("");
const strings = (locale?: ManagementLocale) => locale === "en" ? managementEn : managementZhCN;
/** 显示用的名字：去掉控制字符、限长、去首尾空白；空白时显示「未命名」。 */
const nameOf = (name: string, t: { unnamed: string }) => bounded(name, 120).trim() || t.unnamed;
const STATUS_COLOR: Record<ManagementStatus, string> = { online: "green", disabled: "neutral", error: "red", repair: "orange" };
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
export function managementListCard(rows: readonly ManagementRow[], options: { locale?: ManagementLocale; previousToken?: string; nextToken?: string; display?: ManagementDisplay } = {}) {
  const t = strings(options.locale);
  const elements: object[] = [];
  if (!rows.length) elements.push(markdown(t.empty, { icon: standardIcon("robot-add_outlined", "grey") }));
  rows.forEach((row, index) => {
    if (index > 0) elements.push(hr());
    elements.push({ tag: "column_set", flex_mode: "none", horizontal_spacing: "8px", columns: [
      { tag: "column", width: "weighted", weight: 1, vertical_align: "center", elements: [markdown(`**${escapeMarkdown(bounded(row.name, 120), t.unnamed)}**`)] },
      { tag: "column", width: "auto", vertical_align: "center", elements: [markdown(`<text_tag color='${STATUS_COLOR[row.status]}'>${t[row.status]}</text_tag>`)] },
    ] });
    elements.push(field(t.modelLabel, bounded(modelLabel(row.model, options.display), 100)));
    elements.push(field(t.dirLabel, bounded(directoryLabel(row.cwd, t, options.display), 300)));
    const value = (action: string) => ({ action, appId: row.appId, generation: row.generation });
    const moreOptions: { text: object; value: string }[] = [];
    if (row.status === "online" || row.status === "error") moreOptions.push({ text: plain(t.disable), value: "disable" });
    moreOptions.push({ text: plain(t.delete), value: "delete" });
    const more = { tag: "overflow", options: moreOptions, value: value("more") };
    const actions: object[] = [];
    if (row.status === "online") {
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
  const pager: object[] = [];
  if (options.previousToken) pager.push(callbackButton(t.previous, "default", { action: "page", token: options.previousToken }));
  if (options.nextToken) pager.push(callbackButton(t.next, "default", { action: "page", token: options.nextToken }));
  if (pager.length) elements.push(hr(), inlineButtons(...pager));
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
