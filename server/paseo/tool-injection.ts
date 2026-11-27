export async function readToolInjection(readConfig: () => Promise<unknown>): Promise<"enabled" | "disabled" | "unknown"> {
  try {
    const value = await readConfig() as { mcp?: { enabled?: unknown; injectIntoAgents?: unknown } } | null;
    const mcp = value?.mcp;
    if (mcp?.enabled === false || mcp?.injectIntoAgents === false) return "disabled";
    if (mcp?.enabled === true && mcp?.injectIntoAgents === true) return "enabled";
  } catch { /* An unavailable daemon config is unknown, not a status failure. */ }
  return "unknown";
}
