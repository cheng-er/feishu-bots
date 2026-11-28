import {
  CardTemplateV1Schema,
  F7_CARD_MAX_BYTES,
  F7SendInputSchema,
  validateSendAgainstTemplate,
} from "../../shared/f7-cards.ts";
import type { RenderExtensionCard } from "./types.ts";
import { escapeMarkdown } from "../../shared/card-kit.ts";

const encoder = new TextEncoder();
const arrayIndex = /^(?:0|[1-9]\d*)$/;

// Zod validates array elements and discards custom properties on the array.
function hasExtraArrayProperties(array: unknown[]): boolean {
  return Object.getOwnPropertySymbols(array).length > 0 ||
    Object.getOwnPropertyNames(array).some(key => key !== "length" &&
      (!arrayIndex.test(key) || Number(key) >= array.length));
}

export const renderExtensionCard: RenderExtensionCard = (template, input) => {
  const declaration = CardTemplateV1Schema.safeParse(template);
  const payload = F7SendInputSchema.safeParse(input);
  if (!declaration.success || !payload.success ||
      hasExtraArrayProperties(template.sections) || hasExtraArrayProperties(input.sections) ||
      input.sections.some(section => hasExtraArrayProperties(section.items))) {
    return { ok: false, code: "F7_INVALID_DATA" };
  }
  const matching = validateSendAgainstTemplate(declaration.data, payload.data);
  if (!matching.ok) return matching;
  if (!declaration.data.title.isWellFormed() ||
      Object.values(declaration.data.binding).some(value => !value.isWellFormed()) ||
      declaration.data.sections.some(({ label }) => !label.isWellFormed()) ||
      payload.data.sections.some(({ items }) => items.some(item => !item.isWellFormed()))) {
    return { ok: false, code: "F7_INVALID_DATA" };
  }

  const itemsByKey = new Map(payload.data.sections.map(({ key, items }) => [key, items]));
  // 每段：粗体标签 + 条目；条目仍是 plain_text，不解析扩展给的 markdown。
  const elements = declaration.data.sections.flatMap(({ key, label }) => {
    const lines = itemsByKey.get(key)!.map(item => "• " + item);
    return [{ tag: "markdown", content: "**" + escapeMarkdown(label) + "**" },
      { tag: "div", text: { tag: "plain_text", content: lines.join("\n") } }];
  });
  const card = {
    schema: "2.0",
    header: { title: { tag: "plain_text", content: declaration.data.title }, template: "wathet" },
    body: { elements },
  };
  return encoder.encode(JSON.stringify(card)).length <= F7_CARD_MAX_BYTES
    ? { ok: true, card }
    : { ok: false, code: "F7_INVALID_DATA" };
};
