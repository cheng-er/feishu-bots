import { errorCodes, type ErrorCode } from "../../shared/errors.ts";

const sensitiveKey = /(?:app[\s_-]*secret|token|authorization|bearer)/i;
const hidden = "[redacted]";

export function redact(text: string): string {
  return text
    .replace(/\bBearer\s+[^\s"',;]+/gi, hidden)
    .replace(/\bsk-[\w-]+/gi, hidden)
    .replace(/(?:app[\s_-]*secret|token)["']?\s*[:=]\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?:(?:Bearer|Token)\s+)?[^\s,;&}]+)/gi, hidden)
    .replace(/\bToken\s+[^\s"',;]+/gi, hidden)
    .replace(/((?:[a-z]:[\\/]+Users[\\/]+|\/(?:home|Users)\/))[^\\/\r\n]+/gi, "$1[redacted]");
}

export function logDiagnostic(code: ErrorCode, detail?: Record<string, string | number | boolean>) {
  const safeCode = errorCodes.includes(code) ? code : hidden;
  const safeDetail = Object.entries(detail ?? {}).map(([key, value]) => [
    redact(key), sensitiveKey.test(key) ? hidden : typeof value === "string" ? redact(value) : value,
  ]);
  console.warn("[feishu-bots]", safeCode, Object.fromEntries(safeDetail));
}
