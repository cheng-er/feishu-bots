// Unit tests for pure question-flow logic (Q1-Q5, boundary/reverse cases, __proto__ safety).
import assert from "node:assert/strict";
import test from "node:test";
import {
  QUESTION_CARD_MAX_BYTES,
  QUESTION_OPEN_ANSWER_MAX_CHARS,
  QUESTION_SUBMIT_CHOICE_ID,
  advanceQuestionFlow,
  advanceQuestionNonce,
  buildQuestionReply,
  cardJsonByteLength,
  clipQuestionText,
  extractSubmittedAnswerLines,
  formatOpenAnswerPreview,
  hasMultiSelectCommaOption,
  isOpenAnswerTooLong,
  isReservedQuestionCommand,
  isRichQuestionRequest,
  isSimpleQuestionRequest,
  judgeQuestionAction,
  matchesGroupThread,
  matchesOpenQuestionMessage,
  parseMultiSelectIndices,
  parseSingleSelectIndex,
  planQuestionStep,
  resolveQuestionKeys,
  usesQuestionCardRequest,
  validateEncodedAnswers,
  type QuestionItem,
} from "../../server/core/question-flow.ts";
import type { Approval, PluginState } from "../../shared/state.ts";

const NOW = "2026-11-29T08:00:00.000Z";
const NONCE = "0123456789abcdef0123456789abcdef";

const reqOf = (questions: QuestionItem[]) => ({
  requestId: "r1",
  kind: "question" as const,
  name: "AskUserQuestion",
  title: null,
  description: null,
  detail: null,
  planText: null,
  actions: [],
  questions,
});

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

const stateOf = (patch: Partial<PluginState> = {}): PluginState => ({
  version: 1,
  bindings: [{ chatId: "c1", ownerOpenId: "u1", agentId: "ag1", boundAt: NOW }],
  seen: [],
  jobs: [],
  pairings: [],
  pairLocks: [],
  approvals: [approvalOf()],
  f6AppId: null,
  verifiedFeishuIdentity: null,
  feishuIdentityChallenge: null,
  groupCreations: [],
  ...patch,
});

test("Q-FLOW-01 classifies simple vs rich vs unsupported (Q5) question requests accurately", () => {
  // Simple: 1 question, single-select, 1..5 options
  assert.equal(isSimpleQuestionRequest(reqOf([{ header: "H", question: "Q?", options: ["A", "B"], multiSelect: false }])), true);
  assert.equal(isRichQuestionRequest(reqOf([{ header: "H", question: "Q?", options: ["A", "B"], multiSelect: false }])), false);
  assert.equal(isSimpleQuestionRequest(reqOf([{ header: "H", question: "Q?", options: ["1", "2", "3", "4", "5"], multiSelect: false }])), true);

  // Rich: multi-question, multiSelect, >5 options, open-text (0 options)
  assert.equal(isRichQuestionRequest(reqOf([
    { header: "H1", question: "Q1?", options: ["A"], multiSelect: false },
    { header: "H2", question: "Q2?", options: ["B"], multiSelect: false },
  ])), true);
  assert.equal(isRichQuestionRequest(reqOf([{ header: "H", question: "Q?", options: ["A", "B"], multiSelect: true }])), true);
  assert.equal(isRichQuestionRequest(reqOf([{ header: "H", question: "Q?", options: ["1", "2", "3", "4", "5", "6"], multiSelect: false }])), true);
  assert.equal(isRichQuestionRequest(reqOf([{ header: "H", question: "Q?", options: [], multiSelect: false }])), true);
  assert.equal(isRichQuestionRequest(reqOf([{ header: "H", question: "Q?", options: [], multiSelect: true }])), true);

  // Q5 unsupported: 0 questions or unresolvable duplicate keys
  assert.equal(isRichQuestionRequest(reqOf([])), false);
  assert.equal(isRichQuestionRequest(reqOf([
    { header: "Same", question: "Same?", options: ["A"], multiSelect: false },
    { header: "Same", question: "Same?", options: ["B"], multiSelect: false },
  ])), false);
  // Colliding headers with distinct questions fall back to question text cleanly
  assert.deepEqual(resolveQuestionKeys([
    { header: "Same", question: "First?", options: ["A"], multiSelect: false },
    { header: "Same", question: "Second?", options: ["B"], multiSelect: false },
  ]), ["First?", "Second?"]);
});

test("Q-FLOW-02 planQuestionStep chooses exact control per question type and confirm phase", () => {
  const qs: QuestionItem[] = [
    { header: "H1", question: "Single 2", options: ["A", "B"], multiSelect: false },
    { header: "H2", question: "Single 6", options: ["1", "2", "3", "4", "5", "6"], multiSelect: false },
    { header: "H3", question: "Multi", options: ["X", "Y"], multiSelect: true },
    { header: "H4", question: "Open", options: [], multiSelect: false },
  ];
  const s0 = planQuestionStep(qs, []);
  assert.equal(s0.phase, "question");
  assert.equal(s0.control, "buttons");
  assert.equal(s0.showSubmit, false);

  const s1 = planQuestionStep(qs, [0]);
  assert.equal(s1.phase, "question");
  assert.equal(s1.control, "select");
  assert.equal(s1.answered.length, 1);
  assert.equal(s1.answered[0].display, "A");

  const s2 = planQuestionStep(qs, [0, 5]);
  assert.equal(s2.phase, "question");
  assert.equal(s2.control, "multi_select");

  const s3 = planQuestionStep(qs, [0, 5, [0, 1]]);
  assert.equal(s3.phase, "question");
  assert.equal(s3.control, "open_text");
  assert.equal(s3.showRestart, true);

  const s4 = planQuestionStep(qs, [0, 5, [0, 1], "free text"]);
  assert.equal(s4.phase, "confirm");
  assert.equal(s4.showSubmit, true);
  assert.equal(s4.showRestart, true);
  assert.equal(s4.answered.length, 4);
});

test("Q-FLOW-03 buildQuestionReply preserves order and __proto__ own property without prototype pollution", () => {
  const qs: QuestionItem[] = [
    { header: "__proto__", question: "Q1", options: ['__proto__ "a"\nb 🚀'], multiSelect: false },
    { header: "constructor", question: "Q2", options: ["X", "Y", "Z"], multiSelect: true },
    { header: null, question: "Q3?", options: [], multiSelect: false },
  ];
  const reply = buildQuestionReply(qs, [0, [0, 2], "hello\nworld"]);
  assert.ok(reply && reply.behavior === "allow" && reply.updatedInput);
  const answers = reply.updatedInput.answers as Record<string, string>;
  assert.equal(Object.hasOwn(answers, "__proto__"), true);
  assert.equal(Object.hasOwn(answers, "constructor"), true);
  assert.deepEqual(Object.entries(answers), [
    ["__proto__", '__proto__ "a"\nb 🚀'],
    ["constructor", "X, Z"],
    ["Q3?", "hello\nworld"],
  ]);

  const ap = approvalOf({
    choices: [{ id: QUESTION_SUBMIT_CHOICE_ID, label: "ok", reply: reply as Record<string, unknown> }],
    chosen: QUESTION_SUBMIT_CHOICE_ID,
    state: "answered",
  });
  assert.deepEqual(extractSubmittedAnswerLines(ap), [
    { key: "__proto__", value: '__proto__ "a"\nb 🚀' },
    { key: "constructor", value: "X, Z" },
    { key: "Q3?", value: "hello\nworld" },
  ]);
});

test("Q-FLOW-04 judgeQuestionAction enforces fb:2, chat/message, owner, nonce, and settled/expired states", () => {
  const state = stateOf();
  const base = { operatorOpenId: "u1", chatId: "c1", messageId: "m1" };
  assert.deepEqual(judgeQuestionAction(state, { ...base, value: { fb: 1, a: "ap_0123456789abcdef01234567", n: NONCE, c: "allow" } }), { kind: "ignore" });
  assert.deepEqual(judgeQuestionAction(state, { ...base, value: { fb: 2, a: "ap_missing", n: NONCE, op: "restart" } }), { kind: "expired" });
  assert.deepEqual(judgeQuestionAction(state, { ...base, operatorOpenId: "stranger", value: { fb: 2, a: "ap_0123456789abcdef01234567", n: NONCE, op: "restart" } }), { kind: "forbidden" });
  assert.deepEqual(judgeQuestionAction(state, { ...base, value: { fb: 2, a: "ap_0123456789abcdef01234567", n: "f".repeat(32), op: "restart" } }), { kind: "expired" });
  assert.deepEqual(judgeQuestionAction(state, { ...base, chatId: "other", value: { fb: 2, a: "ap_0123456789abcdef01234567", n: NONCE, op: "restart" } }), { kind: "expired" });

  const elsewhereState = stateOf({ approvals: [approvalOf({ state: "elsewhere" })] });
  assert.equal(judgeQuestionAction(elsewhereState, { ...base, value: { fb: 2, a: "ap_0123456789abcdef01234567", n: NONCE, op: "restart" } }).kind, "expired");

  const answeringState = stateOf({ approvals: [approvalOf({ state: "answering" })] });
  assert.equal(judgeQuestionAction(answeringState, { ...base, value: { fb: 2, a: "ap_0123456789abcdef01234567", n: NONCE, op: "submit", ans: "[]" } }).kind, "settled");
});

test("Q-FLOW-05 validates parsers, open preview clipping, commands, and thread matching boundaries", () => {
  assert.equal(parseSingleSelectIndex("0", 3), 0);
  assert.equal(parseSingleSelectIndex("3", 3), null);
  assert.equal(parseSingleSelectIndex("-1", 3), null);
  assert.equal(parseSingleSelectIndex("abc", 3), null);

  assert.deepEqual(parseMultiSelectIndices({ selected: ["2", "0", "2", "99", "x"] }, 3), [2, 0]);
  assert.deepEqual(parseMultiSelectIndices({ selected: [] }, 3), []);
  assert.deepEqual(parseMultiSelectIndices({}, 3), []);
  assert.deepEqual(parseMultiSelectIndices(Object.create(null), 3), []);

  // Surrogate-pair and 40 code-point clipping
  const emoji41 = "🚀".repeat(41);
  const preview = formatOpenAnswerPreview(emoji41, 40);
  assert.equal(Array.from(preview).length, 41);
  assert.equal(preview.endsWith("…"), true);
  assert.equal(clipQuestionText("a".repeat(99) + "🚀", 100), "a".repeat(99) + "…");

  // Reserved commands
  for (const cmd of ["停止", "设置", "状态", "新对话", "status", "settings", "new chat"]) {
    assert.equal(isReservedQuestionCommand(cmd), true, cmd);
  }
  assert.equal(isReservedQuestionCommand("用 PostgreSQL"), false);

  // Thread matching: main chat rejected, other thread rejected, matching thread/root accepted
  assert.equal(matchesGroupThread({ threadId: "t1", rootId: "r1" }, {}), false);
  assert.equal(matchesGroupThread({ threadId: "t1", rootId: "r1" }, { threadId: "t2", rootId: "r2" }), false);
  assert.equal(matchesGroupThread({ threadId: "t1", rootId: "r1" }, { threadId: "t1", rootId: "r1" }), true);
  assert.equal(matchesGroupThread({ replyToMessageId: "m_root", cardMessageId: "m_card" }, { threadId: "omt_new", rootId: "m_root" }), true);
  assert.equal(matchesGroupThread({ replyToMessageId: "m_root", cardMessageId: "m_card" }, { threadId: "omt_other", rootId: "m_other" }), false);

  // Open message matcher: rejects non-owner, missing @bot in group, commands, media
  const waiter = {
    approvalId: "ap_1", jobId: "j1", chatId: "c1", messageId: "m1", ownerOpenId: "owner", nonce: NONCE,
    stepIndex: 0, answers: [], thread: { threadId: "t1", rootId: "r1" },
  };
  const msg = {
    messageId: "m2", chatId: "c1", chatType: "group" as const, senderOpenId: "owner", senderType: "user" as const,
    text: "@_bot answer", mentions: [{ key: "@_bot", name: "Bot", openId: "bot1", mentionedType: "bot" as const }],
    createdAt: NOW, threadId: "t1", rootId: "r1",
  };
  assert.equal(matchesOpenQuestionMessage(waiter, msg, "answer", "bot1"), "answer");
  assert.equal(matchesOpenQuestionMessage(waiter, { ...msg, senderOpenId: "other" }, "answer", "bot1"), null);
  assert.equal(matchesOpenQuestionMessage(waiter, { ...msg, mentions: [] }, "answer", "bot1"), null);
  assert.equal(matchesOpenQuestionMessage(waiter, { ...msg, threadId: undefined, rootId: undefined }, "answer", "bot1"), null);
  assert.equal(matchesOpenQuestionMessage(waiter, msg, "停止", "bot1"), null);

  // Invalid encoded answers rejected
  const qs: QuestionItem[] = [{ header: "H", question: "Q", options: ["A", "B"], multiSelect: false }];
  assert.equal(validateEncodedAnswers(qs, "not-json"), null);
  assert.equal(validateEncodedAnswers(qs, [5]), null);
  assert.deepEqual(advanceQuestionFlow(qs, { op: "multi", approvalId: "a", nonce: NONCE, stepIndex: 0, formValue: {}, rawAnswers: "[]" }), { kind: "invalid" });
});

test("Q-FLOW-06 rework 1 guards: thread anchor parsing, comma multi-select fallback, length/byte limits, nonce advance", () => {
  // Q-R01: thread anchor parsed from fb:2 callback value
  const verdict = judgeQuestionAction(stateOf(), {
    operatorOpenId: "u1", chatId: "c1", messageId: "m1",
    value: { fb: 2, a: "ap_0123456789abcdef01234567", n: NONCE, op: "restart", tid: "omt_1", rid: "m_root_1" },
  });
  assert.equal(verdict.kind, "proceed");
  assert.deepEqual(verdict.payload.thread, { threadId: "omt_1", rootId: "m_root_1" });

  // Q-R02: half-width & full-width comma multi-select detected and blocked from reply building
  const halfComma: QuestionItem[] = [{ header: "Loc", question: "Loc?", options: ["Portland, OR", "Seattle"], multiSelect: true }];
  const fullComma: QuestionItem[] = [{ header: "Loc", question: "Loc?", options: ["北京，上海", "深圳"], multiSelect: true }];
  const singleComma: QuestionItem[] = [{ header: "Loc", question: "Loc?", options: ["Portland, OR", "Seattle"], multiSelect: false }];
  assert.equal(hasMultiSelectCommaOption(halfComma), true);
  assert.equal(hasMultiSelectCommaOption(fullComma), true);
  assert.equal(hasMultiSelectCommaOption(singleComma), false);
  assert.equal(isRichQuestionRequest(reqOf(halfComma)), false);
  assert.equal(usesQuestionCardRequest(reqOf(halfComma)), true);
  assert.equal(buildQuestionReply(halfComma, [[0, 1]]), null);
  assert.deepEqual(
    advanceQuestionFlow(halfComma, { op: "multi", approvalId: "a", nonce: NONCE, stepIndex: 0, formValue: { selected: ["0"] }, rawAnswers: "[]" }),
    { kind: "invalid" },
  );

  // Q-R03: 2000-char open-text boundary & 28 KB UTF-8 card byte measurement
  assert.equal(QUESTION_OPEN_ANSWER_MAX_CHARS, 2000);
  assert.equal(QUESTION_CARD_MAX_BYTES, 28 * 1024);
  assert.equal(isOpenAnswerTooLong("🦊".repeat(2000)), false);
  assert.equal(isOpenAnswerTooLong("🦊".repeat(2001)), true);
  assert.equal(isOpenAnswerTooLong("a".repeat(2000)), false);
  assert.equal(isOpenAnswerTooLong("a".repeat(2001)), true);
  assert.equal(cardJsonByteLength({ s: "🦊" }), Buffer.byteLength(JSON.stringify({ s: "🦊" }), "utf8"));

  // Q-R04: deterministic 32-hex nonce advance wraps cleanly and stays valid
  const next1 = advanceQuestionNonce(NONCE);
  assert.match(next1, /^[0-9a-f]{32}$/);
  assert.notEqual(next1, NONCE);
  assert.equal(advanceQuestionNonce("f".repeat(32)), "0".repeat(32));
});
