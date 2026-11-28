// P022 卡片版式积木（飞书卡片 JSON 2.0）。只拼结构，文字一律由调用方从 i18n 传入。
// 规范见设计稿「版式规范」：每种语气一套标题颜色 + 飞书标准图标；按钮横排等宽；字段用「灰色短标签 | 值」两栏。

export type Tone = "progress" | "form" | "list" | "success" | "warn" | "approval" | "error" | "ended" | "welcome";
const TONES: Record<Tone, { template: string; token: string; color: string }> = {
  progress: { template: "blue", token: "time_outlined", color: "blue" },
  form: { template: "blue", token: "robot-add_outlined", color: "blue" },
  list: { template: "blue", token: "robot_outlined", color: "blue" },
  success: { template: "green", token: "succeed_filled", color: "green" },
  warn: { template: "orange", token: "warning_filled", color: "orange" },
  approval: { template: "orange", token: "approval_outlined", color: "orange" },
  error: { template: "red", token: "error_filled", color: "red" },
  ended: { template: "grey", token: "info_filled", color: "grey" },
  welcome: { template: "wathet", token: "robot_outlined", color: "blue" },
};

export type NoticeTone = "info" | "warn" | "error" | "ok" | "muted";
const NOTICE_ICONS: Record<NoticeTone, [string, string]> = {
  info: ["info_filled", "blue"], warn: ["warning_filled", "orange"], error: ["error_filled", "red"],
  ok: ["succeed_filled", "green"], muted: ["info_filled", "grey"],
};

export const plain = (content: string) => ({ tag: "plain_text", content });
export const standardIcon = (token: string, color: string) => ({ tag: "standard_icon", token, color });

export function header(tone: Tone, title: string, options: { subtitle?: string; tags?: [string, string][]; icon?: string } = {}) {
  const style = TONES[tone];
  return {
    title: plain(title),
    ...(options.subtitle ? { subtitle: plain(options.subtitle) } : {}),
    ...(options.tags ? { text_tag_list: options.tags.map(([text, color]) => ({ tag: "text_tag", text: plain(text), color })) } : {}),
    template: style.template,
    icon: standardIcon(options.icon ?? style.token, style.color),
  };
}

export function card(head: object | null, elements: object[], config: object = { update_multi: true }) {
  return { schema: "2.0", config, ...(head ? { header: head } : {}), body: { elements } };
}

export const text = (content: string, extra: Record<string, string> = {}) =>
  ({ tag: "div", text: { tag: "plain_text", content, ...extra } });
/** 灰色小字：补充说明、有效期、错误代码。 */
export const note = (content: string) => ({ tag: "div", text: { tag: "plain_text", content, text_size: "notation", text_color: "grey" } });
export const markdown = (content: string, extra: Record<string, unknown> = {}) => ({ tag: "markdown", content, ...extra });
export const hr = () => ({ tag: "hr" });

/** 用户填写的名字放进 markdown 前转义（CommonMark 反斜杠转义，尖括号转实体）。 */
export function escapeMarkdown(value: string): string {
  return value.replace(/[\\`*_~[\]()#|!]/g, "\\$&").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** 字段行：左栏 56px 灰色短标签，右栏是值；值一律 plain_text，不当 markdown 解析。 */
export function field(label: string, value: string) {
  return {
    tag: "column_set", flex_mode: "none", horizontal_spacing: "8px", columns: [
      { tag: "column", width: "56px", vertical_align: "top", elements: [text(label, { text_color: "grey" })] },
      { tag: "column", width: "weighted", weight: 1, vertical_align: "top", elements: [text(value)] },
    ],
  };
}

/** 按钮横排、等宽、撑满；手机上也保持横排。 */
export function buttonRow(...buttons: object[]) {
  return {
    tag: "column_set", flex_mode: "none", horizontal_spacing: "8px",
    columns: buttons.map(button => ({ tag: "column", width: "weighted", weight: 1, elements: [{ ...button, width: "fill" }] })),
  };
}

/** 小号按钮靠左横排（列表行内操作、翻页）。 */
export function inlineButtons(...buttons: object[]) {
  return {
    tag: "column_set", flex_mode: "none", horizontal_spacing: "8px",
    columns: buttons.map(button => ({ tag: "column", width: "auto", elements: [{ ...button, size: "small" }] })),
  };
}

export const callbackButton = (label: string, type: string, value: object, extra: Record<string, unknown> = {}) =>
  ({ tag: "button", text: plain(label), type, behaviors: [{ type: "callback", value }], ...extra });

/** 无标题的提示卡：一段 markdown，前面一个表示语气的标准图标。 */
export function noticeCard(content: string, tone: NoticeTone) {
  const [token, color] = NOTICE_ICONS[tone];
  return card(null, [markdown(content, { icon: standardIcon(token, color) })]);
}

export const fillTemplate = (template: string, values: Record<string, string | number>) =>
  template.replace(/\{\{(\w+)\}\}/g, (match, key: string) => Object.hasOwn(values, key) ? String(values[key]) : match);
