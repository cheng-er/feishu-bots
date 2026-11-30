import type { Approval, PluginState } from "../../shared/state.ts";
import { buttonRow, callbackButton, escapeMarkdown, fillTemplate, header, hr, markdown, note, plain, text } from "../../shared/card-kit.ts";
import {
  QUESTION_CARD_MAX_BYTES,
  QUESTION_CHOICE_LABEL_MAX,
  cardJsonByteLength,
  clipQuestionText,
  extractSubmittedAnswerLines,
  formatOpenAnswerPreview,
  hasMultiSelectCommaOption,
  judgeQuestionAction,
  planQuestionStep,
  type EncodedAnswer,
  type QuestionActionPayload,
  type QuestionItem,
  type QuestionThreadAnchor,
} from "../core/question-flow.ts";
import type { ApprovalTexts } from "../core/approval.ts";
import type { CardAction, CardActionResponse, NormalizedMessage } from "../core/types.ts";

export type QuestionCardTexts = ApprovalTexts & Record<
  | "questionProgress"
  | "questionAnsweredItem"
  | "questionConfirmTitle"
  | "questionAnsweredTitle"
  | "questionSubmit"
  | "questionRestart"
  | "questionMultiPlaceholder"
  | "questionMultiConfirm"
  | "questionSelectAtLeastOne"
  | "questionSelectPlaceholder"
  | "questionOpenHint"
  | "questionOpenAnswered"
  | "questionExpired"
  | "questionOptionFallback"
  | "questionMultiCommaFallback"
  | "questionAnswerTooLong",
  string
>;

export type OpenQuestionMatch = {
  approvalId: string;
  stepIndex: number;
  answer: string;
};

export type OpenQuestionApplyResult = "applied" | "too_long" | "missed";

export interface OpenQuestionLane {
  matchOpenQuestion(input: {
    message: NormalizedMessage;
    text: string;
    botOpenId: string | null;
    hasInlineMedia?: boolean;
    isCurrent: (approval: Approval) => boolean;
  }): OpenQuestionMatch | null;
  applyOpenQuestionAnswer(match: OpenQuestionMatch): OpenQuestionApplyResult;
}

function optionDisplayLabel(option: string, index: number, texts: QuestionCardTexts): string {
  const raw = option.replace(/\r?\n/g, " ").trim();
  const fallback = fillTemplate(texts.questionOptionFallback, { index: index + 1 });
  return clipQuestionText(raw || fallback, QUESTION_CHOICE_LABEL_MAX);
}

function threadValueFields(thread: QuestionThreadAnchor | undefined): Record<string, string> {
  if (!thread) return {};
  const out: Record<string, string> = {};
  const tid = thread.threadId?.trim();
  const rid = thread.rootId?.trim() || thread.replyToMessageId?.trim();
  if (tid) out.tid = tid;
  if (rid) out.rid = rid;
  return out;
}

function renderSummaryLines(
  approval: Approval,
  questions: readonly QuestionItem[] | null | undefined,
  answers: readonly EncodedAnswer[] | undefined,
  texts: QuestionCardTexts,
): object[] {
  if (questions && questions.length > 0 && answers && answers.length === questions.length) {
    const plan = planQuestionStep(questions, answers);
    if (plan.total === 1) {
      const item = plan.answered[0];
      return [
        markdown("**" + escapeMarkdown(item.question.question, texts.approvalTitleQuestion) + "**"),
        text(fillTemplate(texts.questionOpenAnswered, { answer: item.display })),
      ];
    }
    return plan.answered.map(item => {
      const display = item.isOpen
        ? fillTemplate(texts.questionOpenAnswered, { answer: item.display })
        : item.display;
      return text(fillTemplate(texts.questionAnsweredItem, { index: item.index + 1, answer: display }));
    });
  }
  const submitted = extractSubmittedAnswerLines(approval);
  if (submitted && submitted.length > 0) {
    if (submitted.length === 1) {
      const preview = formatOpenAnswerPreview(submitted[0].value, QUESTION_CHOICE_LABEL_MAX);
      return [
        markdown("**" + escapeMarkdown(approval.title, texts.approvalTitleQuestion) + "**"),
        text(fillTemplate(texts.questionOpenAnswered, { answer: preview })),
      ];
    }
    return submitted.map((entry, idx) =>
      text(fillTemplate(texts.questionAnsweredItem, {
        index: idx + 1,
        answer: formatOpenAnswerPreview(entry.value, QUESTION_CHOICE_LABEL_MAX),
      })),
    );
  }
  return [markdown("**" + escapeMarkdown(approval.title, texts.approvalTitleQuestion) + "**")];
}

function renderDesktopFallback(approval: Approval, title: string, notice: string, texts: QuestionCardTexts): object {
  return {
    schema: "2.0",
    config: { update_multi: true, width_mode: "fill" },
    header: header("approval", texts.approvalTitleQuestion),
    body: {
      elements: [
        markdown("**" + escapeMarkdown(title, texts.approvalTitleQuestion) + "**"),
        note(notice),
      ],
    },
  };
}

export function renderQuestionCard(input: {
  approval: Approval;
  questions?: readonly QuestionItem[] | null;
  answers?: readonly EncodedAnswer[];
  thread?: QuestionThreadAnchor;
  texts: QuestionCardTexts;
}): object {
  const { approval, questions, answers = [], thread, texts } = input;
  const wrap = (head: object, elements: object[]) => ({
    schema: "2.0",
    config: { update_multi: true, width_mode: "fill" },
    header: head,
    body: { elements },
  });

  if (approval.state === "answering") {
    return wrap(
      header("progress", texts.approvalAnswering, { icon: "loading_outlined" }),
      renderSummaryLines(approval, questions, answers, texts),
    );
  }
  if (approval.state === "answered") {
    return wrap(
      header("success", texts.questionAnsweredTitle),
      renderSummaryLines(approval, questions, answers, texts),
    );
  }
  if (approval.state === "elsewhere") {
    return wrap(
      header("ended", texts.approvalElsewhere),
      [markdown("**" + escapeMarkdown(approval.title, texts.approvalTitleQuestion) + "**")],
    );
  }
  if (approval.state === "failed" || approval.state === "dropped") {
    return wrap(
      header("ended", texts.approvalTitleQuestion),
      [
        markdown("**" + escapeMarkdown(approval.title, texts.approvalTitleQuestion) + "**"),
        note(texts.approvalAnswerInPaseo),
      ],
    );
  }

  if (!questions || questions.length === 0) {
    return renderDesktopFallback(approval, approval.title, texts.approvalAnswerInPaseo, texts);
  }
  if (hasMultiSelectCommaOption(questions)) {
    return renderDesktopFallback(
      approval,
      approval.title || questions[0].question,
      texts.questionMultiCommaFallback,
      texts,
    );
  }

  const plan = planQuestionStep(questions, answers);
  const encodedAns = JSON.stringify(answers);
  const threadFields = threadValueFields(thread);
  const restartValue = { fb: 2, a: approval.id, n: approval.nonce, op: "restart", ...threadFields };

  if (plan.phase === "confirm") {
    const elements = renderSummaryLines(approval, questions, answers, texts);
    if (approval.note === "retry") {
      elements.push({
        tag: "markdown",
        text_size: "notation",
        icon: { tag: "standard_icon", token: "warning_filled", color: "orange" },
        content: texts.approvalRetry,
      });
    }
    elements.push(
      buttonRow(
        callbackButton(texts.questionSubmit, "primary_filled", {
          fb: 2,
          a: approval.id,
          n: approval.nonce,
          op: "submit",
          ans: encodedAns,
          ...threadFields,
        }),
        callbackButton(texts.questionRestart, "default", restartValue),
      ),
    );
    return wrap(header("approval", texts.questionConfirmTitle), elements);
  }

  const title = plan.total > 1
    ? texts.approvalTitleQuestion + fillTemplate(texts.questionProgress, { current: plan.stepIndex + 1, total: plan.total })
    : texts.approvalTitleQuestion;

  const elements: object[] = [];
  if (plan.answered.length > 0) {
    for (const item of plan.answered) {
      const display = item.isOpen
        ? fillTemplate(texts.questionOpenAnswered, { answer: item.display })
        : item.display;
      elements.push(note(fillTemplate(texts.questionAnsweredItem, { index: item.index + 1, answer: display })));
    }
    elements.push(hr());
  }

  elements.push(markdown("**" + escapeMarkdown(plan.current.question, texts.approvalTitleQuestion) + "**"));

  if (plan.control === "buttons") {
    elements.push(note(texts.approvalQuestionHint));
    plan.current.options.forEach((opt, optionIndex) => {
      elements.push(
        callbackButton(
          optionDisplayLabel(opt, optionIndex, texts),
          "default",
          {
            fb: 2,
            a: approval.id,
            n: approval.nonce,
            op: "pick",
            i: plan.stepIndex,
            o: optionIndex,
            ans: encodedAns,
            ...threadFields,
          },
          { width: "fill" },
        ),
      );
    });
  } else if (plan.control === "select") {
    elements.push({
      tag: "select_static",
      width: "fill",
      placeholder: plain(texts.questionSelectPlaceholder),
      options: plan.current.options.map((opt, optionIndex) => ({
        text: plain(optionDisplayLabel(opt, optionIndex, texts)),
        value: String(optionIndex),
      })),
      behaviors: [{
        type: "callback",
        value: {
          fb: 2,
          a: approval.id,
          n: approval.nonce,
          op: "select",
          i: plan.stepIndex,
          ans: encodedAns,
          ...threadFields,
        },
      }],
    });
  } else if (plan.control === "multi_select") {
    elements.push({
      tag: "form",
      name: `q_form_${plan.stepIndex}`,
      elements: [
        {
          tag: "multi_select_static",
          name: "selected",
          width: "fill",
          placeholder: plain(texts.questionMultiPlaceholder),
          options: plan.current.options.map((opt, optionIndex) => ({
            text: plain(optionDisplayLabel(opt, optionIndex, texts)),
            value: String(optionIndex),
          })),
        },
        callbackButton(
          texts.questionMultiConfirm,
          "primary_filled",
          {
            fb: 2,
            a: approval.id,
            n: approval.nonce,
            op: "multi",
            i: plan.stepIndex,
            ans: encodedAns,
            ...threadFields,
          },
          { name: "confirm", width: "fill", form_action_type: "submit" },
        ),
      ],
    });
  } else {
    elements.push(note(texts.questionOpenHint));
    elements.push(callbackButton(texts.questionRestart, "default", restartValue, { width: "fill" }));
  }

  const card = wrap(header("approval", title), elements);
  if (answers.length === 0 && cardJsonByteLength(card) > QUESTION_CARD_MAX_BYTES) {
    return renderDesktopFallback(approval, approval.title, texts.approvalAnswerInPaseo, texts);
  }
  return card;
}

export interface QuestionActionLane {
  handleQuestionAction(
    approvalId: string,
    payload: QuestionActionPayload,
    isStillCurrent: () => boolean,
  ): Promise<CardActionResponse>;
  renderCard(approval: Approval): object;
  clearOpenWaiter(approvalId: string): void;
}

export async function dispatchQuestionCardAction(input: {
  state: PluginState;
  action: CardAction;
  lane: QuestionActionLane | undefined;
  texts: QuestionCardTexts;
  isCurrent: (approval: Approval) => boolean;
}): Promise<CardActionResponse | null> {
  const verdict = judgeQuestionAction(input.state, input.action);
  if (verdict.kind === "ignore") return null;
  if (!input.lane) return { toast: { type: "error", content: input.texts.questionExpired } };
  if (verdict.kind === "forbidden") return { toast: { type: "error", content: input.texts.approvalForbidden } };
  if (verdict.kind === "expired") {
    if (verdict.approval && verdict.approval.state === "elsewhere") {
      return {
        toast: { type: "error", content: input.texts.questionExpired },
        card: { type: "raw", data: input.lane.renderCard(verdict.approval) },
      };
    }
    return { toast: { type: "error", content: input.texts.questionExpired } };
  }
  if (verdict.kind === "settled") {
    return { card: { type: "raw", data: input.lane.renderCard(verdict.approval) } };
  }
  if (!input.isCurrent(verdict.approval)) {
    input.lane.clearOpenWaiter(verdict.approval.id);
    return { toast: { type: "error", content: input.texts.questionExpired } };
  }
  return input.lane.handleQuestionAction(verdict.approval.id, verdict.payload, () => input.isCurrent(verdict.approval));
}

/**
 * Step 2 of inbound message routing: checks whether an incoming text message answers a waiting
 * open-text question in this chat (owner-only; in group chats requires @bot and matching card thread).
 * Returns true if the message was consumed as an answer or rejected as too long (caller must not create a job or queue it).
 */
export async function tryAnswerOpenQuestion(input: {
  lane: OpenQuestionLane | undefined;
  message: NormalizedMessage;
  text: string;
  botOpenId: string | null;
  hasInlineMedia?: boolean;
  isCurrent: (approval: Approval) => boolean;
  commitSeen: () => Promise<boolean>;
  onTooLong?: () => void;
}): Promise<boolean> {
  if (!input.lane) return false;
  const match = input.lane.matchOpenQuestion({
    message: input.message,
    text: input.text,
    botOpenId: input.botOpenId,
    hasInlineMedia: input.hasInlineMedia,
    isCurrent: input.isCurrent,
  });
  if (!match) return false;
  const committed = await input.commitSeen();
  if (!committed) return false;
  const result = input.lane.applyOpenQuestionAnswer(match);
  if (result === "too_long") {
    input.onTooLong?.();
    return true;
  }
  return result === "applied";
}
