import { managementEn } from "../../shared/i18n/en.ts";
import { managementZhCN } from "../../shared/i18n/zh-CN.ts";

export type ManagementLocale = "en" | "zh-CN";
export type ManagementStatus = "online" | "disabled" | "error" | "repair";
export type ManagementRow = { appId: string; name: string; status: ManagementStatus; profile: string; cwd: string; generation: string };
const plain = (content: string) => ({ tag: "plain_text", content });
const bounded = (value: string, limit: number) => [...value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ")].slice(0, limit).join("");
const strings = (locale?: ManagementLocale) => locale === "en" ? managementEn : managementZhCN;
const button = (label: string, value: Record<string, string>) => ({ tag: "button", text: plain(label), type: "default", behaviors: [{ type: "callback", value }] });

// The service supplies only authorized, bounded rows and server-issued page tokens.
export function managementListCard(rows: readonly ManagementRow[], options: { locale?: ManagementLocale; previousToken?: string; nextToken?: string } = {}) {
  const t = strings(options.locale);
  const elements: object[] = [];
  if (!rows.length) elements.push({ tag: "div", text: plain(t.empty) });
  for (const row of rows) {
    const actions = row.status === "disabled" ? ["enable", "delete"] as const : row.status === "repair" ? ["delete"] as const : ["disable", "delete"] as const;
    elements.push({ tag: "column_set", flex_mode: "flow", horizontal_spacing: "8px", columns: [
      { tag: "column", width: "weighted", weight: 1, elements: [{ tag: "div", text: plain(`${bounded(row.name, 120)}\n${t[row.status]} · ${bounded(row.profile, 100)}\n${bounded(row.cwd, 300)}`) }] },
      ...actions.map(action => ({ tag: "column", width: "auto", elements: [button(t[action], { action, appId: row.appId, generation: row.generation })] })),
    ] });
  }
  if (options.previousToken) elements.push(button(t.previous, { action: "page", token: options.previousToken }));
  if (options.nextToken) elements.push(button(t.next, { action: "page", token: options.nextToken }));
  return { schema: "2.0" as const, header: { title: plain(t.title), template: "blue" }, body: { elements } };
}

export function managementConfirmCard(input: { action: "disable" | "delete"; token: string; name: string; locale?: ManagementLocale; inFlightCount?: number }) {
  const t = strings(input.locale);
  const impact = input.inFlightCount && input.inFlightCount > 0
    ? (input.locale === "en" ? `There are ${input.inFlightCount} tasks in progress; disabling will stop them first.` : `还有 ${input.inFlightCount} 个任务在进行，停用会先停止这些任务`)
    : "";
  return { schema: "2.0" as const, header: { title: plain(t.confirmation), template: "orange" }, body: { elements: [
    { tag: "div", text: plain(`${t[input.action]}：${bounded(input.name, 120)}\n${input.action === "delete" ? t.deleteImpact : t.disableImpact}${impact ? `\n${impact}` : ""}`) },
    button(t.confirm, { action: "confirm", token: input.token }), button(t.cancel, { action: "cancel", token: input.token }),
  ] } };
}
