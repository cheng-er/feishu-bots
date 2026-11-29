import type { ErrorCode } from "../../../shared/errors.ts";
import type { Binding, Job, Reply } from "../../../shared/state.ts";
import { UserFacingError } from "../../core/errors.ts";
import { cardHasCollapsiblePanel, replyCards, type ReplyRenderTexts } from "../../core/render.ts";
import type { SendResult } from "../../core/types.ts";
import { logDiagnostic } from "../../diag/log.ts";
import type { messages } from "../../i18n.ts";
import type { FeishuChannel } from "./feishu-channel.ts";

const loggedFailures = new Set<string>();
let codeFoldingDisabled = false;

export function resetReplyFollowUpStateForTest(): void {
  loggedFailures.clear();
  codeFoldingDisabled = false;
}

export function isReplyCodeFoldingEnabled(): boolean {
  return !codeFoldingDisabled;
}

export function shouldFallbackCodeFold(foldEnabled: boolean, card: object, result: SendResult): boolean {
  return foldEnabled && result.kind === "rejected" && result.code.startsWith("FEISHU_") && cardHasCollapsiblePanel(card);
}

export function tripReplyCodeFoldFallback(
  text: string,
  outcome: Reply["outcome"] | undefined,
  texts: ReplyRenderTexts,
): object[] {
  if (!codeFoldingDisabled) {
    codeFoldingDisabled = true;
    logDiagnostic("FEISHU_REJECTED", { operation: "reply.codeFoldFallback" });
  }
  return replyCards(text, outcome, { texts, foldCode: false });
}

export function replyFollowUpTexts(t: ReturnType<typeof messages>): [string, string, string] {
  return [t.replyFollowUpContinue, t.replyFollowUpSummarize, t.replyFollowUpDetail];
}

export function welcomeFollowUpTexts(t: ReturnType<typeof messages>): [string, string, string] {
  return [t.m3WelcomeFollowUpBrowse, t.m3WelcomeFollowUpHelp, t.m3WelcomeFollowUpSettings];
}

export function pushWelcomeFollowUps(input: {
  channel: FeishuChannel | undefined;
  appId: string | undefined;
  messageId: string;
  contents: readonly string[];
  signal: AbortSignal;
  stillCurrent: () => boolean;
}): void {
  if (!input.channel || !input.appId || !input.messageId || !input.contents.length || input.signal.aborted) {
    return;
  }
  const channel = input.channel;
  const appId = input.appId;
  const { messageId, contents, signal, stillCurrent } = input;
  void (async () => {
    try {
      if (signal.aborted || !stillCurrent()) return;
      await channel.pushFollowUp(messageId, contents, signal);
    } catch (error) {
      if (signal.aborted || !stillCurrent()) return;
      logFollowUpFailureOnce(appId, error);
    }
  })();
}

export function isReplyFollowUpBindingCurrent(
  job: Job,
  channelAppId: string | undefined,
  bindings: readonly Binding[],
): boolean {
  if (job.appId !== undefined && job.appId !== channelAppId) return false;
  const binding = bindings.find(entry => entry.chatId === job.chatId);
  return binding !== undefined && binding.agentId === job.agentId &&
    (job.ownerOpenId === undefined || binding.ownerOpenId === job.ownerOpenId) &&
    (job.boundAt == null || binding.boundAt === job.boundAt);
}

function logFollowUpFailureOnce(appId: string, error: unknown) {
  const code: ErrorCode = error instanceof UserFacingError ? error.code : "FEISHU_UNAVAILABLE";
  if (code === "STOPPED") return;
  const key = `${appId}:${code}`;
  if (loggedFailures.has(key)) return;
  loggedFailures.add(key);
  logDiagnostic(code, { operation: "reply.followUp", appId });
}

export function createReplyFollowUpTracker() {
  const livePrivateJobs = new Set<string>();
  const controllers = new Set<AbortController>();

  return {
    rememberPrivate(jobId: string) {
      livePrivateJobs.add(jobId);
    },
    forget(jobId: string) {
      livePrivateJobs.delete(jobId);
    },
    abortInFlight() {
      for (const controller of controllers) controller.abort();
      controllers.clear();
    },
    reset() {
      for (const controller of controllers) controller.abort();
      controllers.clear();
      livePrivateJobs.clear();
    },
    onReplySettled(input: {
      previousState: "pending" | "sent" | "failed";
      settled: Job;
      latest: Job | undefined;
      result: SendResult;
      channel: FeishuChannel | undefined;
      appId: string | undefined;
      contents: () => readonly string[];
      signal: AbortSignal;
      canPush: (latest: Job) => boolean;
      stillCurrent: (latest: Job) => boolean;
    }) {
      const state = input.settled.reply?.state;
      if (state !== "sent" && state !== "failed") return;
      const wasLivePrivate = livePrivateJobs.delete(input.settled.id);
      if (
        !wasLivePrivate ||
        input.previousState !== "pending" ||
        state !== "sent" ||
        input.result.kind !== "sent" ||
        !input.channel ||
        !input.appId ||
        input.signal.aborted
      ) {
        return;
      }
      const latest = input.latest;
      if (!latest || latest.reply?.state !== "sent" || latest.reply.outcome !== "reply" || !input.canPush(latest)) {
        return;
      }
      const controller = new AbortController();
      controllers.add(controller);
      const effectiveSignal = AbortSignal.any([input.signal, controller.signal]);
      const channel = input.channel;
      const appId = input.appId;
      const messageId = input.result.messageId;
      const contents = input.contents();
      void (async () => {
        try {
          if (effectiveSignal.aborted || !input.stillCurrent(latest)) return;
          await channel.pushFollowUp(messageId, contents, effectiveSignal);
        } catch (error) {
          if (effectiveSignal.aborted || !input.stillCurrent(latest)) return;
          logFollowUpFailureOnce(appId, error);
        } finally {
          controllers.delete(controller);
        }
      })();
    },
  };
}
