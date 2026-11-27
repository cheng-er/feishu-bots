import { within } from "./deadline.ts";

export async function readToolInjection(readConfig: () => Promise<unknown>,
  options?: { timeoutMs: number; signal: AbortSignal }): Promise<"enabled" | "disabled" | "unknown"> {
  try {
    const operation = readConfig();
    const value = await (options ? within(operation, options.timeoutMs, options.signal) : operation) as
      { mcp?: { enabled?: unknown; injectIntoAgents?: unknown } } | null;
    const mcp = value?.mcp;
    if (mcp?.enabled === false || mcp?.injectIntoAgents === false) return "disabled";
    if (mcp?.enabled === true && mcp?.injectIntoAgents === true) return "enabled";
  } catch { /* An unavailable daemon config is unknown, not a status failure. */ }
  return "unknown";
}
