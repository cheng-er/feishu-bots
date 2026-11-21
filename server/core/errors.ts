import type { ErrorCode } from "../../shared/errors.ts";
export type { ErrorCode } from "../../shared/errors.ts";

export class UserFacingError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message?: string) {
    super(message ?? code);
    this.name = "UserFacingError";
    this.code = code;
  }
}
