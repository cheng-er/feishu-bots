import * as core from "../core/index.ts";
import type { FeishuChannel } from "../channel/feishu/feishu-channel.ts";
import { logDiagnostic } from "../diag/log.ts";
import { wait, type TimerClock } from "../paseo/deadline.ts";
import { messages } from "../i18n.ts";
import type { NoticeTone } from "../../shared/card-kit.ts";

export const MEDIA_DENIED_INTERVAL_MS = 60_000;

export function createNotices(source: Pick<FeishuChannel, "sendCard">, clock: TimerClock & { now(): string }, live: () => boolean, texts: () => ReturnType<typeof messages> = messages) {
  const session = new AbortController();
  const hints = new Map<string, number>();
  const mediaDenials = new Map<string, number>();
  const inflight = new Set<Promise<void>>();

  async function send(chatId: string, text: string, key: string, current: (() => boolean) | undefined, tone: NoticeTone) {
    const card = core.noticeCard(text, tone);
    const uuid = core.cardUuid(key, 0);
    for (let attempt = 0; attempt < 3 && live(); attempt++) {
      if (current && !current()) return;
      const result = await source.sendCard(chatId, card, uuid, current ? { beforePost: current } : undefined);
      if (!live() || result.kind === "sent") return;
      if (result.kind === "rejected") {
        logDiagnostic("FEISHU_REJECTED", { operation: "notice" });
        return;
      }
      const limited = result.kind === "rate_limited";
      if (attempt === 2) {
        logDiagnostic(limited ? "FEISHU_RATE_LIMIT" : "SEND_UNCERTAIN", { operation: "notice" });
        return;
      }
      const delay = core.backoff(attempt);
      await wait(limited ? Math.min(10_000, result.retryAfterMs ?? delay) : delay, session.signal, clock);
    }
  }
  // tone 决定提示卡前面的图标：info 蓝色信息、ok 绿色完成、warn 橙色提醒。
  function notify(chatId: string, text: string, key: string, current?: () => boolean, tone: NoticeTone = "info") {
    const task = send(chatId, text, key, current, tone).catch(() => {
      if (live()) logDiagnostic("INTERNAL", { operation: "notice" });
    });
    inflight.add(task);
    void task.then(() => inflight.delete(task));
  }
  function hint(chatId: string, key: string, chatType: "group" | "p2p" = "group") {
    const now = Date.parse(clock.now());
    if (now - (hints.get(chatId) ?? -Infinity) < core.HINT_INTERVAL_MS) return;
    hints.set(chatId, now);
    if (hints.size > 500) hints.delete(hints.keys().next().value!);
    const strings = texts();
    notify(chatId, chatType === "p2p" ? strings.unboundPrivateHint : strings.unboundHint, key);
  }
  function mediaDenied(chatId: string, key: string, current?: () => boolean) {
    const now = Date.parse(clock.now());
    if (now - (mediaDenials.get(chatId) ?? -Infinity) < MEDIA_DENIED_INTERVAL_MS) return;
    mediaDenials.set(chatId, now);
    if (mediaDenials.size > 500) mediaDenials.delete(mediaDenials.keys().next().value!);
    notify(chatId, texts().mediaDisabled, key, current, "warn");
  }
  return { notify, hint, mediaDenied, stop() {
    session.abort();
    hints.clear();
    mediaDenials.clear();
    return Promise.all(inflight);
  } };
}
