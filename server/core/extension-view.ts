import {
  GCardActionValueSchema,
  GCardSectionDataSchema,
  GCardTemplateV1Schema,
  GCardViewV1Schema,
  G_CARD_CONTENT_MAX_BYTES,
  gCardContentFits,
  validateViewData,
  type GCardSectionData,
  type GCardTemplateV1,
  type GCardViewV1,
} from "../../shared/g-cards.ts";
import { escapeMarkdown } from "../../shared/card-kit.ts";

const encoder = new TextEncoder();
const arrayIndex = /^(?:0|[1-9]\d*)$/;

export type GCardRenderTarget = {
  templateId: string;
  instanceKey: string;
  viewKey: string;
  version: number;
  token: string;
};

export type RenderGCard = (
  template: GCardTemplateV1,
  view: GCardViewV1,
  sections: readonly GCardSectionData[],
  target: GCardRenderTarget | null,
) => { ok: true; card: object } | { ok: false; code: "G_INVALID_DATA" };

// Zod validates array elements and discards custom properties on the array.
function hasExtraArrayProperties(array: unknown[]): boolean {
  return Object.getOwnPropertySymbols(array).length > 0 ||
    Object.getOwnPropertyNames(array).some(key => key !== "length" &&
      (!arrayIndex.test(key) || Number(key) >= array.length));
}

function wellFormed(value: string): boolean {
  return value.isWellFormed();
}

function buttonRow(target: GCardRenderTarget, actions: GCardTemplateV1["actions"]): object {
  return {
    tag: "column_set",
    flex_mode: "none",
    horizontal_spacing: "8px",
    columns: actions.map(action => ({
      tag: "column",
      width: "auto",
      elements: [{
        tag: "button",
        text: { tag: "plain_text", content: action.label },
        type: "default",
        size: "small",
        behaviors: [{
          type: "callback",
          value: GCardActionValueSchema.parse({
            gc: 1,
            t: target.templateId,
            k: target.instanceKey,
            v: target.version,
            r: target.viewKey,
            a: action.id,
            x: target.token,
          }),
        }],
      }],
    })),
  };
}

/** Renders one declared G4 view from approved declaration and submitted data. Pure and deterministic. */
export const renderGCard: RenderGCard = (template, view, sections, target) => {
  const declaration = GCardTemplateV1Schema.safeParse(template);
  const currentView = GCardViewV1Schema.safeParse(view);
  const declaredView = declaration.success
    ? declaration.data.views.find(entry => entry.key === view.key)
    : undefined;
  if (!declaration.success || !currentView.success || declaredView === undefined ||
      JSON.stringify(declaredView) !== JSON.stringify(currentView.data)) {
    return { ok: false, code: "G_INVALID_DATA" };
  }
  if (hasExtraArrayProperties(template.views) || hasExtraArrayProperties(view.sections) ||
      hasExtraArrayProperties(sections as unknown[])) {
    return { ok: false, code: "G_INVALID_DATA" };
  }
  const parsedSections: GCardSectionData[] = [];
  for (const section of sections) {
    if (hasExtraArrayProperties(section.items)) return { ok: false, code: "G_INVALID_DATA" };
    const parsed = GCardSectionDataSchema.safeParse(section);
    if (!parsed.success || !wellFormed(parsed.data.key)) return { ok: false, code: "G_INVALID_DATA" };
    if (parsed.data.items.some(item => !wellFormed(item))) return { ok: false, code: "G_INVALID_DATA" };
    parsedSections.push(parsed.data);
  }
  if (new Set(parsedSections.map(section => section.key)).size !== parsedSections.length) {
    return { ok: false, code: "G_INVALID_DATA" };
  }
  const data = { key: currentView.data.key, sections: parsedSections };
  if (!validateViewData(currentView.data, data).ok) return { ok: false, code: "G_INVALID_DATA" };
  if (!wellFormed(currentView.data.title) || !wellFormed(declaration.data.title) ||
      declaration.data.binding === undefined ||
      !wellFormed(declaration.data.binding.agentId) ||
      !wellFormed(declaration.data.binding.chatId) ||
      !wellFormed(declaration.data.binding.boundAt)) {
    return { ok: false, code: "G_INVALID_DATA" };
  }

  const itemsByKey = new Map(parsedSections.map(({ key, items }) => [key, items]));
  // 每段：粗体标签 + 条目；条目仍是 plain_text，不解析扩展给的 markdown。
  const elements: object[] = currentView.data.sections.flatMap(({ key, label }) => {
    const lines = itemsByKey.get(key)!.map(item => "• " + item);
    return [{ tag: "markdown", content: "**" + escapeMarkdown(label) + "**" },
      { tag: "div", text: { tag: "plain_text", content: lines.join("\n") } }];
  });

  if (currentView.data.buttons) {
    if (target === null || declaration.data.actions.length === 0) {
      return { ok: false, code: "G_INVALID_DATA" };
    }
    const validTarget = GCardActionValueSchema.safeParse({
      gc: 1, t: target.templateId, k: target.instanceKey, v: target.version, r: target.viewKey,
      a: declaration.data.actions[0].id, x: target.token,
    }).success && target.templateId === declaration.data.id && target.viewKey === currentView.data.key;
    if (!validTarget) return { ok: false, code: "G_INVALID_DATA" };
    for (let index = 0; index < declaration.data.actions.length; index += 3) {
      elements.push(buttonRow(target, declaration.data.actions.slice(index, index + 3)));
    }
  }

  const card = {
    schema: "2.0",
    config: { update_multi: true, width_mode: "fill" },
    header: { title: { tag: "plain_text", content: currentView.data.title }, template: "wathet" },
    body: { elements },
  };
  return gCardContentFits(card) && encoder.encode(JSON.stringify(card)).length <= G_CARD_CONTENT_MAX_BYTES
    ? { ok: true, card }
    : { ok: false, code: "G_INVALID_DATA" };
};
