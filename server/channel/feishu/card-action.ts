import type { CardAction, CardActionResponse } from "../../core/types.ts";
import { cardActionProcessing } from "../../../shared/i18n/zh-CN.ts";
import { logDiagnostic } from "../../diag/log.ts";
import { systemClock, type TimerClock } from "../../paseo/deadline.ts";

export const CARD_ACTION_BUDGET_MS = 2500;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function logInternal() {
  try {
    logDiagnostic("INTERNAL", { operation: "feishu.cardAction" });
  } catch {
    // Ignore diagnostic output failures so callbacks never reject.
  }
}

function sanitizeResponse(raw: unknown): CardActionResponse {
  if (!isObject(raw)) return {};
  const out: CardActionResponse = {};
  const toast = raw.toast;
  if (isObject(toast)) {
    const type = toast.type;
    if (type === "info" || type === "error") {
      const content = toast.content;
      if (typeof content === "string") {
        out.toast = { type, content };
      }
    }
  }
  const card = raw.card;
  if (isObject(card)) {
    const type = card.type;
    if (type === "raw") {
      const data = card.data;
      if (isObject(data)) {
        out.card = { type: "raw", data };
      }
    }
  }
  return out;
}

const deliveryIds = new WeakMap<object, string>();

/** Stable host delivery identity; kept out of the plain object so legacy shapes stay identical. */
export function cardDeliveryId(action: CardAction): string | null {
  return deliveryIds.get(action) ?? null;
}

export function normalizeCardAction(raw: unknown): CardAction | null {
  if (!isObject(raw)) return null;
  const rawEvent = raw.event;
  const rawOperator = raw.operator;
  const useEvent = isObject(rawEvent) && !isObject(rawOperator);
  const src = useEvent ? rawEvent : raw;
  const operator = useEvent ? src.operator : rawOperator;
  if (!isObject(operator)) return null;
  const action = src.action;
  if (!isObject(action)) return null;
  const operatorOpenId = nonEmptyString(operator.open_id);
  const rawContext = src.context;
  const context = isObject(rawContext) ? rawContext : null;
  const chatId = nonEmptyString(context?.open_chat_id ?? src.open_chat_id);
  const messageId = nonEmptyString(context?.open_message_id ?? src.open_message_id);
  if (!operatorOpenId || !chatId || !messageId) return null;
  const header = isObject(raw.header) ? raw.header : null;
  const deliveryId = nonEmptyString(header?.event_id) ?? nonEmptyString(raw.event_id);
  const normalized: CardAction = { operatorOpenId, chatId, messageId, value: action.value };
  if (Object.hasOwn(action, "form_value")) normalized.formValue = action.form_value;
  if (typeof action.option === "string") normalized.option = action.option;
  if (deliveryId !== null) deliveryIds.set(normalized, deliveryId);
  return normalized;
}

export function cardActionHandler(
  onAction: (action: CardAction) => Promise<CardActionResponse>,
  opts?: { clock?: TimerClock; budgetMs?: number },
): (raw: unknown) => Promise<object> {
  const clock = opts?.clock ?? systemClock;
  const budgetMs = opts?.budgetMs ?? CARD_ACTION_BUDGET_MS;
  const inFlight = new Map<string, Promise<object>>();
  const finishedAfterBudget = new Map<string, Promise<object>>();
  return (raw: unknown): Promise<object> => {
    let action: CardAction | null;
    try {
      action = normalizeCardAction(raw);
    } catch {
      logInternal();
      return Promise.resolve({});
    }
    if (!action) return Promise.resolve({});
    const deliveryId = cardDeliveryId(action);
    const key = deliveryId === null ? null : JSON.stringify([deliveryId, action.operatorOpenId, action.chatId, action.messageId]);
    const existing = key === null ? undefined : inFlight.get(key) ?? finishedAfterBudget.get(key);
    if (existing) return existing;
    const ack = Promise.withResolvers<object>();
    if (key !== null) inFlight.set(key, ack.promise);
    let timedOut = false;
    const complete = () => {
      if (key === null) return;
      inFlight.delete(key);
      if (!timedOut) return;
      finishedAfterBudget.set(key, ack.promise);
      if (finishedAfterBudget.size > 500) finishedAfterBudget.delete(finishedAfterBudget.keys().next().value!);
    };
    let settled = false;
    let hasTimer = false;
    let timer: unknown;
    const clearTimer = () => {
      if (!hasTimer) return;
      hasTimer = false;
      try {
        clock.clearTimeout(timer);
      } catch {
        // Ignore clock cleanup failures.
      }
    };
    const finish = (value: object) => {
      if (settled) return;
      settled = true;
      clearTimer();
      ack.resolve(value);
    };
    try {
      timer = clock.setTimeout(() => {
        if (settled) return;
        timedOut = true;
        settled = true;
        hasTimer = false;
        ack.resolve({ toast: { type: "info", content: cardActionProcessing } });
      }, budgetMs);
      hasTimer = !settled;
    } catch {
      // Treat setTimeout failure as no timer and still await onAction.
    }
    let pending: Promise<CardActionResponse>;
    try {
      pending = Promise.resolve(onAction(action));
    } catch {
      logInternal();
      finish({});
      complete();
      return ack.promise;
    }
    pending.then(
      value => {
        try {
          if (!settled) finish(sanitizeResponse(value));
        } catch {
          if (!settled) logInternal();
          finish({});
        } finally {
          complete();
        }
      },
      () => {
        complete();
        logInternal();
        finish({});
      },
    );
    return ack.promise;
  };
}
