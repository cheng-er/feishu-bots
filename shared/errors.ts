export const errorCodes = ["INTERNAL", "STOPPED"] as const;
export type ErrorCode = (typeof errorCodes)[number];
