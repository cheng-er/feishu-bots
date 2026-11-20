import { errorCodes, type ErrorCode } from "../../shared/errors.ts";

const sensitiveKey = /(?:secret|token|authorization|bearer)/i;
const assignment = /(?:app[\s_-]*secret|secret|token)(?:\\?["'])?\s*[:=]\s*/;
const plainValue = /(?:(?:Bearer|Token)\s+)?[^\s,;&}]+/;
const quotedValue = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/;
// A second JSON serialization escapes the delimiters and doubles inner backslashes.
const escapedValue = /\\"(?:[^"\\]|\\\\\\.|\\\\[^\\]|\\[^"\\])*\\"|\\'(?:[^'\\]|\\\\\\.|\\\\[^\\]|\\[^'\\])*\\'/;
const assignedCredential = new RegExp(
  assignment.source + "(?:" + [escapedValue, quotedValue, plainValue].map(re => re.source).join("|") + ")",
  "gi",
);
const hidden = "[redacted]";

export function redact(text: string): string {
  return text
    .replace(assignedCredential, hidden)
    // "provided" also has eight letters in the ordinary diagnostic "invalid token provided".
    .replace(/\b(?:Bearer|Token)\s+[A-Za-z0-9._~+/=-]{8,}(?![A-Za-z0-9._~+/=-])(?<!\binvalid token provided)/gi, hidden)
    .replace(/\b(?:sk-|ghp_|github_pat_|xox[bp]-)[\w-]+/gi, hidden)
    .replace(/(?<![A-Za-z0-9_-])[A-Za-z0-9]{32}(?![A-Za-z0-9_-])/g, hidden)
    .replace(/((?:[a-z]:[\\/]+Users[\\/]+|\/(?:home|Users)\/))[^\\/\s"'\x60:,;]+/gi, "$1[redacted]");
}

export function logDiagnostic(code: ErrorCode, detail?: Record<string, string | number | boolean>) {
  const safeCode = errorCodes.includes(code) ? code : hidden;
  const safeDetail = Object.entries(detail ?? {}).map(([key, value]) => [
    redact(key), sensitiveKey.test(key) ? hidden : typeof value === "string" ? redact(value) : value,
  ]);
  console.warn("[feishu-bots]", safeCode, Object.fromEntries(safeDetail));
}
