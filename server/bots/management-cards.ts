import { managementEn } from "../../shared/i18n/en.ts";
import { managementZhCN } from "../../shared/i18n/zh-CN.ts";
import { buttonRow, callbackButton, card, escapeMarkdown, field, fillTemplate, header, hr, inlineButtons, markdown, note, standardIcon, text } from "../../shared/card-kit.ts";
import type { WizardSnapshot } from "../../shared/provision.ts";

export type ManagementLocale = "en" | "zh-CN";
export type ManagementStatus = "online" | "disabled" | "error" | "repair";
export type ManagementRow = { appId: string; name: string; status: ManagementStatus; model: string; cwd: string; generation: string };
/** 列表显示用的模型目录和工作目录预设（与新建表单同一份）；读不到时为 undefined。 */
export type ManagementDisplay = Pick<WizardSnapshot, "providers" | "directories">;
const bounded = (value: string, limit: number) => [...value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ")].slice(0, limit).join("");
const strings = (locale?: ManagementLocale) => locale === "en" ? managementEn : managementZhCN;
const STATUS_COLOR: Record<ManagementStatus, string> = { online: "green", disabled: "neutral", error: "red", repair: "orange" };
const AUTO_SUFFIX = /-[0-9a-f]{32}$/;

/** 模型显示成「厂商 · 模型名」，和新建表单下拉框一致；查不到时退回原 ID。 */
export function modelLabel(modelId: string, display?: ManagementDisplay): string {
  for (const provider of display?.providers ?? []) {
    const model = provider.models.find(item => item.id === modelId);
    if (model) return `${provider.label} · ${model.label}`;
  }
  return modelId;
}

/** 目录显示短名：预设目录用它的名字；自动新建的目录去掉 32 位哈希后缀并注明；其他取文件夹名。 */
export function directoryLabel(cwd: string, t: { autoDir: string }, display?: ManagementDisplay): string {
  const preset = display?.directories.directories.find(item => item.path === cwd);
  if (preset) return preset.name;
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
      { tag: "column", width: "weighted", weight: 1, vertical_align: "center", elements: [markdown(`**${escapeMarkdown(bounded(row.name, 120))}**`)] },
      { tag: "column", width: "auto", vertical_align: "center", elements: [markdown(`<text_tag color='${STATUS_COLOR[row.status]}'>${t[row.status]}</text_tag>`)] },
    ] });
    elements.push(field(t.modelLabel, bounded(modelLabel(row.model, options.display), 100)));
    elements.push(field(t.dirLabel, bounded(directoryLabel(row.cwd, t, options.display), 300)));
    const value = (action: string) => ({ action, appId: row.appId, generation: row.generation });
    const buttons = row.status === "disabled" ? [callbackButton(t.enable, "primary", value("enable")), callbackButton(t.delete, "danger", value("delete"))]
      : row.status === "repair" ? [callbackButton(t.delete, "danger", value("delete"))]
      : [callbackButton(t.disable, "default", value("disable")), callbackButton(t.delete, "danger", value("delete"))];
    elements.push(inlineButtons(...buttons));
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
  const name = bounded(input.name, 120);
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
  const name = bounded(input.name, 120);
  return input.action === "disable"
    ? card(header("success", fillTemplate(t.doneDisable, { name })), [note(t.doneDisableBody)])
    : card(header("success", fillTemplate(t.doneDelete, { name })), [note(t.doneDeleteBody)]);
}

export function managementDoneToast(action: "disable" | "delete", name: string, locale?: ManagementLocale): string {
  const t = strings(locale);
  return fillTemplate(action === "disable" ? t.doneDisable : t.doneDelete, { name: bounded(name, 120) });
}
