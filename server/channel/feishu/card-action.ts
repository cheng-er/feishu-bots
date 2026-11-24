import type { CardAction, CardActionResponse } from "../../core/types.ts";
import { logDiagnostic } from "../../diag/log.ts";
import { systemClock, type TimerClock } from "../../paseo/deadline.ts";

export const CARD_ACTION_BUDGET_MS = 2500;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function sanitizeResponse(raw: unknown): CardActionResponse {
  if (!isObject(raw)) return {};
  const out: CardActionResponse = {};
  if (isObject(raw.toast)) {
    const { type, content } = raw.toast;
    if ((type === "info" || type === "error") && typeof content === "string") {
      out.toast = { type, content };
    }
  }
  if (isObject(raw.card) && raw.card.type === "raw" && isObject(raw.card.data)) {
    out.card = { type: "raw", data: raw.card.data };
  }
  return out;
}

export function normalizeCardAction(raw: unknown): CardAction | null {
  if (!isObject(raw)) return null;
  const src = isObject(raw.event) && !isObject(raw.operator) ? raw.event : raw;
  const operator = isObject(src.operator) ? src.operator : null;
  const action = isObject(src.action) ? src.action : null;
  if (!operator || !action) return null;
  const operatorOpenId = nonEmptyString(operator.open_id);
  const context = isObject(src.context) ? src.context : null;
  const chatId = nonEmptyString(context?.open_chat_id ?? src.open_chat_id);
  const messageId = nonEmptyString(context?.open_message_id ?? src.open_message_id);
  if (!operatorOpenId || !chatId || !messageId) return null;
  return { operatorOpenId, chatId, messageId, value: action.value };
}

export function cardActionHandler(
  onAction: (action: CardAction) => Promise<CardActionResponse>,
  opts?: { clock?: TimerClock; budgetMs?: number },
): (raw: unknown) => Promise<object> {
  const clock = opts?.clock ?? systemClock;
  const budgetMs = opts?.budgetMs ?? CARD_ACTION_BUDGET_MS;
  return (raw: unknown): Promise<object> => {
    let action: CardAction | null;
    let pending: Promise<CardActionResponse>;
    try {
      action = normalizeCardAction(raw);
      if (!action) return Promise.resolve({});
      pending = Promise.resolve(onAction(action));
    } catch {
      logDiagnostic("INTERNAL", { operation: "feishu.cardAction" });
      return Promise.resolve({});
    }
    return new Promise<object>(resolve => {
      let settled = false;
      let timer: unknown;
      const finish = (value: object) => {
        if (settled) return;
        settled = true;
        try {
          clock.clearTimeout(timer);
        } finally {
          resolve(value);
        }
      };
      timer = clock.setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve({});
      }, budgetMs);
      pending.then(
        value => {
          try {
            finish(sanitizeResponse(value));
          } catch {
            if (!settled) logDiagnostic("INTERNAL", { operation: "feishu.cardAction" });
            finish({});
          }
        },
        () => {
          if (!settled) logDiagnostic("INTERNAL", { operation: "feishu.cardAction" });
          finish({});
        },
      );
    });
  };
}
