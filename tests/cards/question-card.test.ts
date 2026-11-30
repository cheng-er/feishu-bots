// Unit tests for question-card rendering (zh-CN & en) and tryAnswerOpenQuestion helper.
import assert from "node:assert/strict";
import test from "node:test";
import { renderQuestionCard, renderQuestionCardOutcome, tryAnswerOpenQuestion } from "../../server/cards/question-card.ts";
import { QUESTION_SUBMIT_CHOICE_ID, type QuestionItem } from "../../server/core/question-flow.ts";
import { en } from "../../shared/i18n/en.ts";
import { zhCN } from "../../shared/i18n/zh-CN.ts";
import type { Approval } from "../../shared/state.ts";

const NOW = "2026-11-29T08:00:00.000Z";
const NONCE = "0123456789abcdef0123456789abcdef";

const approvalOf = (patch: Partial<Approval> = {}): Approval => ({
  id: "ap_0123456789abcdef01234567",
  jobId: "j1",
  chatId: "c1",
  agentId: "ag1",
  requestId: "r1",
  kind: "question",
  title: "Q",
  body: "",
  choices: [],
  nonce: NONCE,
  state: "open",
  chosen: null,
  note: null,
  messageId: "m1",
  attempts: 0,
  nextAt: NOW,
  createdAt: NOW,
  ...patch,
});

test("Q-CARD-01 renders zh-CN and en multi-step, select, multi_select, open, confirm, answering, answered, elsewhere cards", () => {
  const qs: QuestionItem[] = [
    { header: "DB", question: "Pick DB?", options: ["PG", "MySQL"], multiSelect: false },
    { header: "Region", question: "Pick region?", options: ["1", "2", "3", "4", "5", "6"], multiSelect: false },
    { header: "Features", question: "Pick features?", options: ["A", "B", "C"], multiSelect: true },
    { header: "Notes", question: "Extra notes?", options: [], multiSelect: false },
  ];

  const step0 = renderQuestionCard({ approval: approvalOf(), questions: qs, answers: [], texts: zhCN }) as any;
  assert.equal(step0.header.title.content, "有个问题想问你（第 1 题，共 4 题）");

  const step1 = renderQuestionCard({ approval: approvalOf(), questions: qs, answers: [0], texts: zhCN }) as any;
  assert.equal(step1.header.title.content, "有个问题想问你（第 2 题，共 4 题）");
  assert.equal(step1.body.elements[0].text.content, "第 1 题：PG");
  assert.equal(step1.body.elements.at(-1).tag, "select_static");
  assert.equal(step1.body.elements.at(-1).options.length, 6);

  const step2 = renderQuestionCard({ approval: approvalOf(), questions: qs, answers: [0, 3], texts: en }) as any;
  assert.equal(step2.header.title.content, "A question for you (Question 3 of 4)");
  const form = step2.body.elements.at(-1);
  assert.equal(form.tag, "form");
  assert.equal(form.elements[0].tag, "multi_select_static");
  assert.equal(form.elements[1].form_action_type, "submit");

  const step3 = renderQuestionCard({ approval: approvalOf(), questions: qs, answers: [0, 3, [0, 2]], texts: zhCN }) as any;
  assert.ok(JSON.stringify(step3).includes("直接回复一条消息作为答案"));
  assert.ok(JSON.stringify(step3).includes("重新选"));

  const confirm = renderQuestionCard({ approval: approvalOf({ note: "retry" }), questions: qs, answers: [0, 3, [0, 2], "备注"], texts: zhCN }) as any;
  assert.equal(confirm.header.title.content, "确认你的回答");
  assert.ok(JSON.stringify(confirm).includes(zhCN.approvalRetry));
  assert.ok(JSON.stringify(confirm).includes("提交"));
  assert.ok(JSON.stringify(confirm).includes("重新选"));

  // Settled answered card renders answers even without in-memory questions (post-restart)
  const answeredAp = approvalOf({
    state: "answered",
    chosen: QUESTION_SUBMIT_CHOICE_ID,
    choices: [{
      id: QUESTION_SUBMIT_CHOICE_ID,
      label: "PG / 4",
      reply: { behavior: "allow", updatedInput: { answers: { DB: "PG", Region: "4" } } },
    }],
  });
  const answeredCard = renderQuestionCard({ approval: answeredAp, questions: null, texts: zhCN }) as any;
  assert.equal(answeredCard.header.title.content, "已回答");
  assert.equal(answeredCard.header.template, "green");
  assert.ok(JSON.stringify(answeredCard).includes("第 1 题：PG"));
  assert.ok(JSON.stringify(answeredCard).includes("第 2 题：4"));
  assert.equal(JSON.stringify(answeredCard).includes("callback"), false);

  const elsewhereCard = renderQuestionCard({ approval: approvalOf({ state: "elsewhere" }), questions: qs, texts: zhCN }) as any;
  assert.equal(elsewhereCard.header.title.content, zhCN.approvalElsewhere);
  assert.equal(JSON.stringify(elsewhereCard).includes("callback"), false);

  // Q-R01: thread anchor carried in callback value
  const openWithThread = renderQuestionCard({
    approval: approvalOf(),
    questions: [{ header: "Open", question: "Open?", options: [] }],
    thread: { threadId: "omt_card_1", rootId: "m_root_1" },
    texts: zhCN,
  }) as any;
  const restartBtn = openWithThread.body.elements.find((e: any) => e.tag === "button");
  assert.equal(restartBtn.behaviors[0].value.tid, "omt_card_1");
  assert.equal(restartBtn.behaviors[0].value.rid, "m_root_1");

  // Q-R02: multi-select with comma falls back without interactive controls
  const commaCard = renderQuestionCard({
    approval: approvalOf(),
    questions: [{ header: "Cities", question: "Cities?", options: ["Portland, OR", "Seattle"], multiSelect: true }],
    texts: zhCN,
  }) as any;
  const commaJson = JSON.stringify(commaCard);
  assert.ok(commaJson.includes(zhCN.questionMultiCommaFallback));
  assert.equal(commaJson.includes("multi_select_static"), false);
  assert.equal(commaJson.includes("callback"), false);
});

test("Q-CARD-02 tryAnswerOpenQuestion short-circuits when unmatched and only applies after commitSeen succeeds", async () => {
  let committed = 0;
  let applied = 0;
  let tooLongNotified = 0;
  const msg = {
    messageId: "m1", chatId: "c1", chatType: "p2p" as const, senderOpenId: "owner", senderType: "user" as const,
    text: "hi", mentions: [], createdAt: NOW,
  };
  const unmatched = await tryAnswerOpenQuestion({
    lane: {
      matchOpenQuestion: () => null,
      applyOpenQuestionAnswer: () => { applied++; return "applied"; },
    },
    message: msg, text: "hi", botOpenId: "bot", isCurrent: () => true,
    commitSeen: async () => { committed++; return true; },
  });
  assert.equal(unmatched, false);
  assert.equal(committed, 0);
  assert.equal(applied, 0);

  const dupe = await tryAnswerOpenQuestion({
    lane: {
      matchOpenQuestion: () => ({ approvalId: "ap_1", stepIndex: 0, answer: "hi" }),
      applyOpenQuestionAnswer: () => { applied++; return "applied"; },
    },
    message: msg, text: "hi", botOpenId: "bot", isCurrent: () => true,
    commitSeen: async () => { committed++; return false; },
  });
  assert.equal(dupe, false);
  assert.equal(committed, 1);
  assert.equal(applied, 0);

  const ok = await tryAnswerOpenQuestion({
    lane: {
      matchOpenQuestion: () => ({ approvalId: "ap_1", stepIndex: 0, answer: "hi" }),
      applyOpenQuestionAnswer: () => { applied++; return "applied"; },
    },
    message: msg, text: "hi", botOpenId: "bot", isCurrent: () => true,
    commitSeen: async () => { committed++; return true; },
  });
  assert.equal(ok, true);
  assert.equal(committed, 2);
  assert.equal(applied, 1);

  const tooLong = await tryAnswerOpenQuestion({
    lane: {
      matchOpenQuestion: () => ({ approvalId: "ap_1", stepIndex: 0, answer: "a".repeat(2001) }),
      applyOpenQuestionAnswer: () => "too_long",
    },
    message: msg, text: "a".repeat(2001), botOpenId: "bot", isCurrent: () => true,
    commitSeen: async () => { committed++; return true; },
    onTooLong: () => { tooLongNotified++; },
  });
  assert.equal(tooLong, true);
  assert.equal(tooLongNotified, 1);
});

test("Q-CARD-03 unified 28 KB budget caps initial, step, confirm, retry (shrink then desktop fallback), and terminal cards", () => {
  const MAX = 28 * 1024;
  // 1) Initial oversized open-text prompt -> desktop fallback, awaitsOpenText=false
  const hugePrompt = renderQuestionCardOutcome({
    approval: approvalOf(),
    questions: [{ header: "Huge", question: "长".repeat(10000), options: [] }],
    texts: zhCN,
  });
  assert.equal(hugePrompt.isDesktopFallback, true);
  assert.equal(hugePrompt.awaitsOpenText, false);
  assert.equal(hugePrompt.overflowed, true);
  assert.ok(hugePrompt.bytes <= MAX);
  assert.ok(JSON.stringify(hugePrompt.card).includes(zhCN.approvalAnswerInPaseo));

  // 2) Step card overflow (5 buttons each carrying long answers) -> desktop fallback, overflowed=true
  const stepOverflow = renderQuestionCardOutcome({
    approval: approvalOf(),
    questions: [
      { header: "Q1", question: "Open", options: [] },
      { header: "Q2", question: "Pick", options: ["A", "B", "C", "D", "E"] },
    ],
    answers: ["🦊".repeat(2000)],
    texts: zhCN,
  });
  assert.equal(stepOverflow.isDesktopFallback, true);
  assert.equal(stepOverflow.overflowed, true);
  assert.ok(stepOverflow.bytes <= MAX);

  // 3) Retry card Step 1 (shrinks previews to fit 28 KB while preserving submit button and retry note)
  const retry5Qs = Array.from({ length: 5 }, (_, i) => ({ header: "Q" + i, question: "题目" + i, options: [] as string[], multiSelect: false }));
  const first4 = ["🦊".repeat(2000), "🦊".repeat(2000), "🦊".repeat(2000), "🦊".repeat(500)];
  const trial = renderQuestionCardOutcome({ approval: approvalOf(), questions: retry5Qs, answers: [...first4, "a".repeat(100)], texts: zhCN });
  const exact = 100 + (MAX - trial.bytes);
  const retryShrunk = renderQuestionCardOutcome({
    approval: approvalOf({ note: "retry" }),
    questions: retry5Qs,
    answers: [...first4, "a".repeat(exact)],
    texts: zhCN,
  });
  assert.equal(retryShrunk.isDesktopFallback, false);
  assert.equal(retryShrunk.overflowed, false);
  assert.ok(retryShrunk.bytes <= MAX, `shrunk retry bytes=${retryShrunk.bytes}`);
  assert.ok(JSON.stringify(retryShrunk.card).includes(zhCN.approvalRetry));
  assert.ok(JSON.stringify(retryShrunk.card).includes(zhCN.questionSubmit));

  // 4) Retry card Step 2 (even 1-char preview cannot fit -> desktop fallback with retry-too-long notice)
  const retry4Qs = Array.from({ length: 4 }, (_, i) => ({ header: "Q" + i, question: "题目" + i, options: [] as string[], multiSelect: false }));
  const prefix3 = ["a".repeat(40) + "🦊".repeat(1960), "a".repeat(40) + "🦊".repeat(1960), "a".repeat(40) + "🦊".repeat(1960)];
  const base4 = "a".repeat(40) + "🦊".repeat(850);
  const trial4 = renderQuestionCardOutcome({ approval: approvalOf(), questions: retry4Qs, answers: [...prefix3, base4], texts: zhCN });
  const extra4 = MAX - trial4.bytes;
  const retryFallback = renderQuestionCardOutcome({
    approval: approvalOf({ note: "retry" }),
    questions: retry4Qs,
    answers: [...prefix3, base4 + "b".repeat(extra4)],
    texts: zhCN,
  });
  assert.equal(retryFallback.isDesktopFallback, true);
  assert.equal(retryFallback.awaitsOpenText, false);
  assert.equal(retryFallback.overflowed, true);
  assert.ok(retryFallback.bytes <= MAX);
  assert.ok(JSON.stringify(retryFallback.card).includes(zhCN.questionRetryTooLongFallback));
  assert.equal(JSON.stringify(retryFallback.card).includes("callback"), false);

  // 5) Terminal answered card with 300 answers -> capped <= 28 KB by the same unified exit
  const manyQs = Array.from({ length: 300 }, (_, i) => ({ header: "Q" + i, question: "Q" + i, options: [] as string[], multiSelect: false }));
  const manyAnswers = Array.from({ length: 300 }, () => "🦊".repeat(40));
  const terminal = renderQuestionCardOutcome({
    approval: approvalOf({ state: "answered" }),
    questions: manyQs,
    answers: manyAnswers,
    texts: zhCN,
  });
  assert.ok(terminal.bytes <= MAX, `terminal card bytes=${terminal.bytes}`);
  assert.equal((terminal.card as any).header.title.content, zhCN.questionAnsweredTitle);
});
