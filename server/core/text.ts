export function isBlank(text: string): boolean {
  return !/[^\s\u200B-\u200D\u2060\uFEFF]/u.test(text);
}

export function stripLeadingDivider(text: string): string {
  return text.replace(/^(?:[ \t]*\r?\n)*(?:[ \t]*(?:-{3,}|\*{3,}|_{3,})[ \t]*(?:\r?\n|$)(?:[ \t]*\r?\n)*)+/, "");
}
