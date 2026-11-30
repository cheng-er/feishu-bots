import { antigravityOpenQuestionLabels } from "../../shared/i18n/zh-CN.ts";

export const QUESTION_FALLBACK_GRACE_MS = 3000;

export type RunningQuestion = { callId: string; input: unknown; text: string };
export type QuestionObservation = RunningQuestion | "unsupported" | "permission" | null;
export type QuestionGrace = { callId: string; deadline: number };

export function questionGrace(previous: QuestionGrace | null, callId: string, now: number): QuestionGrace {
  return previous?.callId === callId ? previous : { callId, deadline: now + QUESTION_FALLBACK_GRACE_MS };
}

export type QuestionFallbackTexts = Record<
  "questionFallbackIntro" | "questionFallbackNoText" | "questionFallbackNoDetails" |
  "questionFallbackPrivate" | "questionFallbackGroup" | "questionFallbackRecommended" | "questionFallbackMultiple" |
  "cardQuestionFallback" | "cardQuestionFallbackPrivate" | "cardQuestionFallbackGroup", string>;

type Question = { question: string; options: string[]; multiple: boolean };

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

function inputQuestions(input: unknown): Question[] {
  const questions = record(input)?.questions;
  if (!Array.isArray(questions)) return [];
  return questions.flatMap(value => {
    const item = record(value);
    if (typeof item?.question !== "string" || !item.question.trim()) return [];
    const options = Array.isArray(item.options) ? item.options.flatMap(option => {
      const label = typeof option === "string" ? option : record(option)?.label;
      return typeof label === "string" && label.trim() ? [label] : [];
    }) : [];
    return [{ question: item.question, options, multiple: item.multiSelect === true || item.allowMultiple === true }];
  });
}

function textQuestions(text: string): Question[] {
  const groups = text.trim().split(/\r?\n[ \t]*\r?\n/);
  const questions = groups.map(group => {
    const lines = group.split(/\r?\n/);
    const optionStart = lines.findIndex(line => /^- \[\d+\] /.test(line));
    if (optionStart < 0) return { question: group, options: [], multiple: false };
    const options: string[] = [];
    for (const line of lines.slice(optionStart)) {
      const match = /^- \[\d+\] (.*)$/.exec(line);
      if (match) options.push(match[1]);
      else options[options.length - 1] += "\n" + line;
    }
    const labels = options.map(option => option.replace(/^\(Recommended\) /, ""));
    // The open-question workaround observed in Paseo 0.18 prints these two labels.
    const open = labels.length === antigravityOpenQuestionLabels.length &&
      labels.every((label, index) => label === antigravityOpenQuestionLabels[index]);
    return { question: lines.slice(0, optionStart).join("\n"), options: open ? [] : options, multiple: false };
  });
  return questions.every(item => item.question.trim()) ? questions : [{ question: text.trim(), options: [], multiple: false }];
}

function literalMarkdown(value: string): string {
  // Keep line breaks and spacing while escaping Feishu Markdown metacharacters.
  return value.replace(/[&<>[\]()*_~`#\\!|]/g, char => "&#" + char.codePointAt(0) + ";");
}

export function formatQuestionFallback(input: unknown, text: string, group: boolean, texts: QuestionFallbackTexts): string {
  const hint = group ? texts.questionFallbackGroup : texts.questionFallbackPrivate;
  let questions = inputQuestions(input);
  if (!questions.length && text.trim()) questions = textQuestions(text);
  if (!questions.length) return group ? texts.questionFallbackNoDetails + "\n" + hint : texts.questionFallbackNoText;

  const lines = questions.map(({ question, options, multiple }, index) => {
    const labels = options.flatMap(option => {
      const label = option.replace(/^\(Recommended\) /, "");
      if (/^other(?:\s*\([^)]*\)|[.…]*)$/i.test(label.trim())) return [];
      return [literalMarkdown(label) + (label === option ? "" : texts.questionFallbackRecommended)];
    });
    const title = multiple ? question.replace(/[:：]$/, "") + texts.questionFallbackMultiple : question;
    const choices = labels.length ? (/[:：]$/.test(title) ? "" : "：") + labels.join("／") : "";
    return (index + 1) + ". " + literalMarkdown(title) + choices;
  });
  // A blank line ends the numbered list; otherwise Feishu Markdown folds the hint into the last item.
  return [texts.questionFallbackIntro, ...lines].join("\n") + "\n\n" + hint;
}
