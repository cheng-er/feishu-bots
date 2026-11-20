import { errorCodes } from "../../shared/errors.ts";

export function logDiagnostic(code: unknown) {
  const safe = errorCodes.find(known => known === code);
  console.warn("[feishu-bots]", safe ?? "[redacted]");
}
