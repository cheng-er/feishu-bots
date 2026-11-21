export const errorCodes = [
  "INTERNAL",
  "STOPPED",
  "STORE_CORRUPT",
  "NOT_CONFIGURED",
  "FEISHU_AUTH",
  "FEISHU_RATE_LIMIT",
  "FEISHU_REJECTED",
  "FEISHU_UNAVAILABLE",
  "PASEO_UNAVAILABLE",
  "AGENT_GONE",
  "SEND_UNCERTAIN",
  "PAIRING_LIMIT",
  "SECRET_REQUIRED",
] as const;

export type ErrorCode = (typeof errorCodes)[number];

export class UserFacingError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message?: string) {
    super(message ?? code);
    this.name = "UserFacingError";
    this.code = code;
  }
}
