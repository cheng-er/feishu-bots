import test from "node:test";
import assert from "node:assert/strict";
import { en } from "../../shared/i18n/en.ts";
import { zhCN } from "../../shared/i18n/zh-CN.ts";
import { createJob } from "../../server/core/jobs.ts";
import { approvalChoices, newApproval, renderApprovalCard, judgeAction, markApprovalSent, markAnswering,
  applyRespond, reconcileApprovals } from "../../server/core/approval.ts";
const NOW = "2026-11-23T06:05:00.000Z";
const NONCE = "0123456789abcdef0123456789abcdef";
const RANDOM1 = "0123456789abcdef0123456789abcdef";
const RANDOM2 = "fedcba9876543210fedcba9876543210";
const plus = ms => new Date(Date.parse(NOW) + ms).toISOString();

const message = (patch = {}) => ({ messageId: "m", text: "in", mentions: [], chatId: "c1", senderType: "user",
  senderOpenId: "u1", chatType: "group", createdAt: NOW, ...patch });
const jobOf = (patch = {}) => ({ ...createJob(message(), "ag", NOW), ...patch });

const requestOf = (patch = {}) => ({ requestId: "r1", kind: "tool", name: "Bash", title: "Run a command",
  description: "rm -rf tmp", detail: null, planText: null, actions: [], questions: [], ...patch });
const questionOf = (patch = {}) => ({ header: null, question: "Which?", options: ["A", "B"], multiSelect: false, ...patch });

const choiceOf = (patch = {}) => ({ id: "allow", label: "Allow", reply: { behavior: "allow" }, ...patch });
const approvalOf = (patch = {}) => ({ id: "ap_0123456789abcdef01234567", jobId: "m", chatId: "c1", agentId: "ag",
  requestId: "r1", kind: "tool", title: "T", body: "", choices: [choiceOf()], nonce: NONCE,
  state: "open", chosen: null, note: null, messageId: "m1", attempts: 0, nextAt: NOW, createdAt: NOW, ...patch });
const bindingOf = (patch = {}) => ({ chatId: "c1", ownerOpenId: "u1", agentId: "ag", boundAt: NOW, ...patch });
const stateOf = (patch = {}) => ({ version: 1, bindings: [bindingOf()], seen: [], jobs: [], pairings: [],
  pairLocks: [], approvals: [], ...patch });
const actionOf = (patch = {}) => ({ operatorOpenId: "u1", chatId: "c1", messageId: "m1",
  value: { fb: 1, a: "ap_0123456789abcdef01234567", n: NONCE, c: "allow" }, ...patch });

const md = (content, size = "normal") => ({ tag: "markdown", text_size: size, content });
const notation = content => md(content, "notation");
const card = elements => ({ schema: "2.0", config: { update_multi: true, width_mode: "fill" }, body: { elements } });
const button = (label, type, choiceId, approval, disabled = false) => disabled
  ? { tag: "button", text: { tag: "plain_text", content: label }, type, disabled: true }
  : { tag: "button", text: { tag: "plain_text", content: label }, type,
    behaviors: [{ type: "callback", value: { fb: 1, a: approval.id, n: approval.nonce, c: choiceId } }] };
const buttonSet = (approval, specs, disabled = false) => ({ tag: "column_set", flex_mode: "flow", horizontal_spacing: "8px",
  columns: specs.map(([label, type, id]) => ({ tag: "column", width: "auto",
    elements: [button(label, type, id, approval, disabled)] })) });
// P022：审批卡标题栏随状态变色；两个选项时按钮等宽横排；允许是实心主按钮。
const head = (title, template, token, color) => ({ title: { tag: "plain_text", content: title }, template,
  icon: { tag: "standard_icon", token, color } });
const headed = (h, elements) => ({ schema: "2.0", config: { update_multi: true, width_mode: "fill" }, header: h, body: { elements } });
const bodyMd = content => ({ tag: "markdown", content });
// P022 返工 1：agent 写的正文用 plain_text
const bodyText = content => ({ tag: "div", text: { tag: "plain_text", content } });
const greyNote = content => ({ tag: "div", text: { tag: "plain_text", content, text_size: "notation", text_color: "grey" } });
const pairRow = (approval, specs, disabled = false) => ({ tag: "column_set", flex_mode: "none", horizontal_spacing: "8px",
  columns: specs.map(([label, type, id]) => ({ tag: "column", width: "weighted", weight: 1,
    elements: [{ ...button(label, type, id, approval, disabled), width: "fill" }] })) });
const OPEN_TOOL = head("Needs your approval", "orange", "approval_outlined", "orange");
const allowDeny = () => [choiceOf(), choiceOf({ id: "deny", label: "Deny", reply: { behavior: "deny", message: "Denied in Feishu" } })];

test("F5a-01 tool and other requests offer allow and deny", () => {
  const expected = [{ id: "allow", label: "Allow once", reply: { behavior: "allow" } },
    { id: "deny", label: "Deny", reply: { behavior: "deny", message: "Denied in Feishu" } }];
  assert.deepEqual(approvalChoices(requestOf({ kind: "tool" }), en), expected);
  assert.deepEqual(approvalChoices(requestOf({ kind: "other" }), en), expected);
});

test("F5a-02 plan actions become at most four choices", () => {
  const request = requestOf({ kind: "plan", actions: [
    { id: "reject", label: "Reject", behavior: "deny" },
    { id: "implement", label: "Implement", behavior: "allow" },
    { id: "implement_resume", label: "", behavior: "allow" },
    { id: "x".repeat(61), label: "Long", behavior: "allow" },
    { id: "a5", label: "Five", behavior: "allow" },
  ] });
  assert.deepEqual(approvalChoices(request, en), [
    { id: "act:reject", label: "Reject", reply: { behavior: "deny", selectedActionId: "reject" } },
    { id: "act:implement", label: "Implement", reply: { behavior: "allow", selectedActionId: "implement" } },
    { id: "act:implement_resume", label: "implement_resume", reply: { behavior: "allow", selectedActionId: "implement_resume" } },
    { id: "act:a5", label: "Five", reply: { behavior: "allow", selectedActionId: "a5" } },
  ]);
  assert.deepEqual(approvalChoices(requestOf({ kind: "plan", actions: [] }), en),
    [{ id: "allow", label: "Allow once", reply: { behavior: "allow" } },
      { id: "deny", label: "Deny", reply: { behavior: "deny", message: "Denied in Feishu" } }]);
});

test("F5a-03 single-select single question options map to answers", () => {
  const request = requestOf({ kind: "question", questions: [questionOf({ header: "Color", options: ["Red", "Blue"] })] });
  assert.deepEqual(approvalChoices(request, en), [
    { id: "opt:0", label: "Red", reply: { behavior: "allow", updatedInput: { answers: { Color: "Red" } } } },
    { id: "opt:1", label: "Blue", reply: { behavior: "allow", updatedInput: { answers: { Color: "Blue" } } } },
  ]);
  const unheaded = requestOf({ kind: "question", questions: [questionOf({ header: null, question: "Pick?", options: ["Red"] })] });
  assert.deepEqual(approvalChoices(unheaded, en), [
    { id: "opt:0", label: "Red", reply: { behavior: "allow", updatedInput: { answers: { "Pick?": "Red" } } } },
  ]);
});

test("F5a-04 unsupported question shapes have no choices", () => {
  const shapes = [
    requestOf({ kind: "question", questions: [questionOf(), questionOf()] }),
    requestOf({ kind: "question", questions: [questionOf({ multiSelect: true })] }),
    requestOf({ kind: "question", questions: [questionOf({ options: [] })] }),
    requestOf({ kind: "question", questions: [questionOf({ options: ["1", "2", "3", "4", "5", "6"] })] }),
  ];
  for (const request of shapes) assert.deepEqual(approvalChoices(request, en), []);
});

test("F5a-05 labels clip at 100 without splitting surrogate pairs", () => {
  const long = requestOf({ kind: "plan", actions: [{ id: "a", label: "x".repeat(101), behavior: "allow" }] });
  assert.deepEqual(approvalChoices(long, en).map(choice => choice.label), ["x".repeat(99) + "…"]);
  const emoji = "x".repeat(98) + "😀" + "tail";
  const request = requestOf({ kind: "question", questions: [questionOf({ options: [emoji] })] });
  const label = approvalChoices(request, en)[0].label;
  assert.equal(label, "x".repeat(98) + "…");
  assert.equal(label.endsWith("…"), true);
});

test("F5a-06 newApproval builds the record from injected randomness", () => {
  const calls = [RANDOM1, RANDOM2];
  const created = newApproval(jobOf(), requestOf(), en, NOW, () => calls.shift());
  assert.deepEqual(created, {
    id: "ap_0123456789abcdef01234567",
    jobId: "m",
    chatId: "c1",
    agentId: "ag",
    requestId: "r1",
    kind: "tool",
    title: "Run a command",
    body: "rm -rf tmp",
    choices: [{ ...choiceOf(), label: "Allow once" }, choiceOf({ id: "deny", label: "Deny", reply: { behavior: "deny", message: "Denied in Feishu" } })],
    nonce: RANDOM2,
    state: "sending",
    chosen: null,
    note: null,
    messageId: null,
    attempts: 0,
    nextAt: NOW,
    createdAt: NOW,
  });
  assert.throws(() => newApproval(jobOf(), requestOf(), en, NOW, () => "XYZ"), /INVALID_RANDOM/);
});

test("F5a-07 titles and bodies follow the request kind", () => {
  const tool = newApproval(jobOf(), requestOf({ title: null, name: "Bash", description: "rm -rf tmp" }), en, NOW,
    () => RANDOM1);
  assert.equal(tool.title, "Bash");
  assert.equal(tool.body, "rm -rf tmp");

  const plan = newApproval(jobOf(), requestOf({ kind: "plan", title: null, name: "", planText: "p".repeat(2000) }), en, NOW,
    () => RANDOM1);
  assert.equal(plan.title, "Follow this plan?");
  assert.equal(plan.body, "p".repeat(1499) + "…");
  assert.equal(plan.body.length, 1500);

  const single = newApproval(jobOf(), requestOf({ kind: "question", title: null,
    questions: [questionOf({ question: "Which?", options: ["A", "B"] })] }), en, NOW, () => RANDOM1);
  assert.equal(single.title, "Which?");
  assert.equal(single.body, "");

  const two = newApproval(jobOf(), requestOf({ kind: "question", title: null, questions: [
    questionOf({ question: "Pick one", options: ["A"] }),
    questionOf({ question: "Why", options: ["B", "C"] }),
  ] }), en, NOW, () => RANDOM1);
  assert.equal(two.title, "Pick one");
  assert.equal(two.body, "Pick one\n- A\n\nWhy\n- B\n- C");
});

test("F5a-08 open card renders title, body and buttons", () => {
  const approval = approvalOf({ title: "Approve this", body: "rm -rf tmp", choices: allowDeny() });
  assert.deepEqual(renderApprovalCard(approval, en), headed(OPEN_TOOL, [
    bodyMd("**Approve this** <text_tag color='orange'>Medium risk</text_tag>"),
    bodyText("rm -rf tmp"),
    pairRow(approval, [["Allow", "primary_filled", "allow"], ["Deny", "danger", "deny"]]),
  ]));
  const retry = approvalOf({ title: "Approve this", body: "rm -rf tmp", choices: allowDeny(), note: "retry" });
  assert.deepEqual(renderApprovalCard(retry, en), headed(OPEN_TOOL, [
    bodyMd("**Approve this** <text_tag color='orange'>Medium risk</text_tag>"),
    bodyText("rm -rf tmp"),
    pairRow(retry, [["Allow", "primary_filled", "allow"], ["Deny", "danger", "deny"]]),
    { tag: "markdown", text_size: "notation", icon: { tag: "standard_icon", token: "warning_filled", color: "orange" },
      content: "Didn’t go through. Tap again or handle it in Paseo" },
  ]));
  const three = approvalOf({ choices: [choiceOf({ id: "opt:0", label: "A", reply: {} }), choiceOf({ id: "opt:1", label: "B", reply: {} }),
    choiceOf({ id: "opt:2", label: "C", reply: {} })], kind: "question" });
  assert.deepEqual(renderApprovalCard(three, en), headed(head("A question for you", "orange", "approval_outlined", "orange"), [
    bodyMd("**T**"),
    greyNote("Tap an option to answer"),
    { ...button("A", "default", "opt:0", three), width: "fill" },
    { ...button("B", "default", "opt:1", three), width: "fill" },
    { ...button("C", "default", "opt:2", three), width: "fill" },
  ]));
});

test("F5a-09 cards render every settled state", () => {
  const titleWithRisk = bodyMd("**T** <text_tag color='orange'>Medium risk</text_tag>");
  const answering = approvalOf({ title: "T", body: "", choices: allowDeny(), state: "answering", chosen: "allow" });
  const answeringCard = renderApprovalCard(answering, en);
  assert.deepEqual(answeringCard, headed(head("Submitting…", "blue", "loading_outlined", "blue"), [
    titleWithRisk,
    pairRow(answering, [["Allow", "primary_filled", "allow"], ["Deny", "danger", "deny"]], true),
  ]));
  for (const column of answeringCard.body.elements[1].columns) {
    assert.equal(column.elements[0].disabled, true);
    assert.equal("behaviors" in column.elements[0], false);
  }
  const denied = renderApprovalCard(approvalOf({ state: "answered", chosen: "deny" }), en);
  assert.deepEqual(denied, headed(head("Denied", "grey", "reject_filled", "grey"), [titleWithRisk]));
  const allowed = renderApprovalCard(approvalOf({ state: "answered", chosen: "allow" }), en);
  assert.deepEqual(allowed, headed(head("Allowed", "green", "succeed_filled", "green"), [titleWithRisk]));
  const picked = renderApprovalCard(approvalOf({ state: "answered", chosen: "opt:1",
    choices: [choiceOf({ id: "opt:0", label: "Red", reply: {} }), choiceOf({ id: "opt:1", label: "Blue", reply: {} })] }), en);
  assert.deepEqual(picked, headed(head("Chose: Blue", "green", "succeed_filled", "green"), [titleWithRisk]));
  const blank = renderApprovalCard(approvalOf({ state: "answered", chosen: null }), en);
  assert.deepEqual(blank, headed(head("Chose: ", "green", "succeed_filled", "green"), [titleWithRisk]));
  assert.deepEqual(renderApprovalCard(approvalOf({ state: "elsewhere" }), en),
    headed(head("Handled elsewhere", "grey", "info_filled", "grey"), [titleWithRisk]));
  assert.deepEqual(renderApprovalCard(approvalOf({ state: "dropped" }), en),
    headed(head("Needs your approval", "grey", "info_filled", "grey"), [titleWithRisk, greyNote("Handle this in Paseo on your computer")]));
  const open = approvalOf({ choices: [] });
  assert.deepEqual(renderApprovalCard(open, en), headed(OPEN_TOOL, [titleWithRisk, greyNote("Handle this in Paseo on your computer")]));
});

test("F5a-10 judgeAction follows the checks in order", () => {
  const approval = approvalOf({ choices: allowDeny() });
  const state = stateOf({ approvals: [approval] });

  assert.deepEqual(judgeAction(state, actionOf()), { kind: "accept", approval, choice: approval.choices[0] });
  assert.deepEqual(judgeAction(state, actionOf({ value: "x" })), { kind: "ignore" });
  assert.deepEqual(judgeAction(state, actionOf({ value: { fb: 2, a: approval.id, n: NONCE, c: "allow" } })), { kind: "ignore" });

  assert.deepEqual(judgeAction(state, actionOf({ value: { fb: 1, a: "ap_none", n: NONCE, c: "allow" } })), { kind: "stale" });
  assert.deepEqual(judgeAction(state, actionOf({ messageId: "m2" })), { kind: "stale" });
  const unnumbered = approvalOf({ messageId: null });
  assert.deepEqual(judgeAction(stateOf({ approvals: [unnumbered] }), actionOf({ messageId: "m1" })), { kind: "stale" });
  assert.deepEqual(judgeAction(state, actionOf({ chatId: "c2" })), { kind: "stale" });
  assert.deepEqual(judgeAction(state, actionOf({ operatorOpenId: "u2", value: { fb: 1, a: approval.id, n: "f".repeat(32), c: "allow" } })),
    { kind: "forbidden" });
  assert.deepEqual(judgeAction(stateOf({ approvals: [approval], bindings: [] }), actionOf()), { kind: "forbidden" });
  assert.deepEqual(judgeAction(state, actionOf({ value: { fb: 1, a: approval.id, n: "f".repeat(32), c: "allow" } })),
    { kind: "stale" });
  const answered = approvalOf({ state: "answered", chosen: "allow" });
  assert.deepEqual(judgeAction(stateOf({ approvals: [answered] }), actionOf()), { kind: "settled", approval: answered });
  assert.deepEqual(judgeAction(state, actionOf({ value: { fb: 1, a: approval.id, n: NONCE, c: "missing" } })),
    { kind: "stale" });
});

test("F5a-11 markApprovalSent applies sent, rate limit and failure rules", () => {
  const sending = approvalOf({ state: "sending", messageId: null });
  assert.deepEqual(markApprovalSent(sending, { kind: "sent", messageId: "m9" }, NOW),
    { ...sending, state: "open", messageId: "m9", attempts: 0, nextAt: NOW });

  const retrying = approvalOf({ state: "sending", messageId: null, attempts: 2 });
  assert.equal(markApprovalSent(retrying, { kind: "sent", messageId: "m9" }, NOW).attempts, 0);
  assert.equal(markApprovalSent(retrying, { kind: "rate_limited", retryAfterMs: null }, NOW).attempts, 2);

  for (const [hint, wait] of [[1000, 5000], [8000, 8000], [null, 5000], [NaN, 5000], [Infinity, 3600000]]) {
    const next = markApprovalSent(sending, { kind: "rate_limited", retryAfterMs: hint }, NOW);
    assert.equal(next.state, "sending");
    assert.equal(next.attempts, 0);
    assert.equal(next.nextAt, plus(wait));
  }

  const first = markApprovalSent(sending, { kind: "unknown" }, NOW);
  assert.equal(first.state, "sending");
  assert.equal(first.attempts, 1);
  assert.equal(first.nextAt, plus(1000));
  const second = markApprovalSent(first, { kind: "unknown" }, NOW);
  assert.equal(second.state, "sending");
  assert.equal(second.attempts, 2);
  assert.equal(second.nextAt, plus(3000));
  const third = markApprovalSent(second, { kind: "unknown" }, NOW);
  assert.equal(third.state, "dropped");

  const open = approvalOf();
  assert.equal(markApprovalSent(open, { kind: "unknown" }, NOW), open);
});

test("F5a-12 markAnswering only accepts a choice while open", () => {
  const open = approvalOf({ note: "retry", attempts: 2, choices: allowDeny() });
  assert.deepEqual(markAnswering(open, "deny"),
    { ...open, state: "answering", chosen: "deny", note: null, attempts: 0 });
  assert.equal(markAnswering(open, "missing"), open);
  const answered = approvalOf({ state: "answered", chosen: "allow" });
  assert.equal(markAnswering(answered, "allow"), answered);
});

test("F5a-13 applyRespond maps results and retries uncertain submits", () => {
  const answering = approvalOf({ state: "answering", chosen: "allow", attempts: 0 });
  assert.deepEqual(applyRespond(answering, { kind: "resolved" }, NOW), { ...answering, state: "answered" });
  assert.deepEqual(applyRespond(answering, { kind: "gone" }, NOW), { ...answering, state: "elsewhere" });
  assert.deepEqual(applyRespond(answering, { kind: "invalid" }, NOW),
    { ...answering, state: "open", chosen: null, note: "retry", attempts: 0 });
  const retrying = approvalOf({ state: "answering", chosen: "allow", attempts: 2 });
  const retriedInvalid = applyRespond(retrying, { kind: "invalid" }, NOW);
  assert.equal(retriedInvalid.state, "open");
  assert.equal(retriedInvalid.attempts, 0);
  assert.equal(applyRespond(answering, { kind: "busy" }, NOW), answering);

  const first = applyRespond(answering, { kind: "uncertain" }, NOW);
  assert.equal(first.state, "answering");
  assert.equal(first.attempts, 1);
  assert.equal(first.nextAt, plus(1000));
  const second = applyRespond(first, { kind: "uncertain" }, NOW);
  assert.equal(second.state, "answering");
  assert.equal(second.attempts, 2);
  assert.equal(second.nextAt, plus(3000));
  const third = applyRespond(second, { kind: "uncertain" }, NOW);
  assert.equal(third.state, "open");
  assert.equal(third.note, "retry");
  assert.equal(third.chosen, null);
  assert.equal(third.attempts, 0);

  const open = approvalOf();
  assert.equal(applyRespond(open, { kind: "resolved" }, NOW), open);
});

test("F5a-14 reconcileApprovals closes records that are no longer pending", () => {
  const list = [
    approvalOf({ id: "ap_1", requestId: "r1", state: "sending", messageId: null }),
    approvalOf({ id: "ap_2", requestId: "r2", state: "open" }),
    approvalOf({ id: "ap_3", requestId: "r3", state: "answering", chosen: "allow" }),
    approvalOf({ id: "ap_4", requestId: "r4", state: "answered", chosen: "allow" }),
    approvalOf({ id: "ap_5", requestId: "r5", state: "elsewhere" }),
    approvalOf({ id: "ap_6", requestId: "r6", state: "open", agentId: "other", messageId: "m6",
      attempts: 2, nextAt: plus(5000), note: null }),
  ];
  const before = structuredClone(list);
  const expected = [
    { ...before[0], state: "elsewhere" },
    { ...before[1], state: "elsewhere" },
    { ...before[2], state: "answered" },
    { ...before[3] },
    { ...before[4] },
    { ...before[5] },
  ];
  const closed = reconcileApprovals(list, "ag", []);
  assert.deepEqual(closed.map(approval => approval.state),
    ["elsewhere", "elsewhere", "answered", "answered", "elsewhere", "open"]);
  assert.deepEqual(closed, expected);
  assert.deepEqual(list, before);
  closed.forEach((approval, index) => assert.deepEqual(approval, expected[index]));
  assert.equal(closed[5].note, null);
  assert.equal(closed[5].attempts, 2);
  assert.equal(closed[5].nextAt, plus(5000));
  assert.notEqual(closed, list);

  const retained = reconcileApprovals(list, "ag", before.map(approval => approval.requestId));
  assert.deepEqual(retained, before);
  assert.deepEqual(list, before);
  assert.notEqual(retained, list);
});

test("F5a-15 no function mutates its inputs", () => {
  const job = jobOf();
  const request = requestOf({ kind: "question", questions: [questionOf()] });
  const approval = approvalOf({ choices: allowDeny() });
  const state = stateOf({ approvals: [approval] });
  const action = actionOf();
  const list = [approval, approvalOf({ id: "ap_2", requestId: "r2", state: "answering", chosen: "allow" })];

  const untouched = (fn, ...args) => {
    const before = args.map(value => (typeof value === "function" ? null : structuredClone(value)));
    fn(...args);
    args.forEach((value, index) => {
      if (typeof value !== "function") assert.deepEqual(value, before[index]);
    });
  };

  untouched(approvalChoices, request, en);
  untouched(newApproval, job, request, en, NOW, () => RANDOM1);
  untouched(renderApprovalCard, approval, en);
  untouched(judgeAction, state, action);
  untouched(markApprovalSent, approvalOf({ state: "sending" }), { kind: "unknown" }, NOW);
  untouched(markAnswering, approval, "allow");
  untouched(applyRespond, approvalOf({ state: "answering", chosen: "allow" }), { kind: "uncertain" }, NOW);
  untouched(reconcileApprovals, list, "ag", []);
});

test("F5a-16 approval texts match the table in both languages", () => {
  const table = [
    ["approvalAllow", "Allow once", "允许一次"],
    ["approvalDeny", "Deny", "拒绝"],
    ["approvalAllowed", "Allowed", "已允许"],
    ["approvalDenied", "Denied", "已拒绝"],
    ["approvalChosen", "Chose: ", "已选择："],
    ["approvalAnswering", "Submitting…", "正在提交…"],
    ["approvalElsewhere", "Handled elsewhere", "已在其他地方处理"],
    ["approvalAnswerInPaseo", "Handle this in Paseo on your computer", "请到电脑上的 Paseo 里处理"],
    ["approvalRetry", "Didn’t go through. Tap again or handle it in Paseo", "没提交成功，请再点一次，或到 Paseo 里处理"],
    ["approvalForbidden", "You can’t act on this card", "你没有权限操作这张卡片"],
    ["approvalStale", "This card is no longer active", "这张卡片已失效"],
    ["approvalTitleTool", "Needs your approval", "需要你确认"],
    ["approvalTitlePlan", "Review the plan", "请确认计划"],
    ["approvalTitleQuestion", "A question for you", "有个问题想问你"],
  ];
  assert.equal(table.length, 14);
  for (const [key, english, chinese] of table) {
    assert.equal(en[key], english);
    assert.equal(zhCN[key], chinese);
  }
});

test("F5a-17 question body drops the title line only for one titled question", () => {
  const titled = newApproval(jobOf(), requestOf({ kind: "question", title: null, description: "D",
    questions: [questionOf({ question: "Only?", options: [] })] }), en, NOW, () => RANDOM1);
  assert.equal(titled.title, "Only?");
  assert.equal(titled.body, "D");

  const two = newApproval(jobOf(), requestOf({ kind: "question", title: null, questions: [
    questionOf({ question: "Pick", options: ["A"] }),
    questionOf({ question: "Why", options: [] }),
  ] }), en, NOW, () => RANDOM1);
  assert.equal(two.body, "Pick\n- A\n\nWhy");

  const none = newApproval(jobOf(), requestOf({ kind: "question", title: null, name: "", description: "D",
    questions: [] }), en, NOW, () => RANDOM1);
  assert.deepEqual(none.choices, []);
  assert.equal(none.title, "A question for you");
  assert.equal(none.body, "");
});
