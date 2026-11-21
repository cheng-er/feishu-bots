import type { PaseoApi, PaseoAgent } from "@getpaseo/client";
import { within } from "./deadline.ts";
import { UserFacingError } from "../core/errors.ts";

export async function listAgents(api: PaseoApi, lifetime: AbortSignal) {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, lifetime]);
  async function collect() {
    const agents = new Map<string, PaseoAgent>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      signal.throwIfAborted();
      const result = await api.agents.list({ page: { limit: 100, cursor }, filter: { includeArchived: false },
        sort: [{ key: "updated_at", direction: "desc" }], signal });
      for (const { agent } of result.entries) if (!agent.archivedAt) agents.set(agent.id, agent);
      if (!result.pageInfo.hasMore) break;
      cursor = result.pageInfo.nextCursor ?? undefined;
      if (!cursor || cursors.has(cursor)) throw new UserFacingError("PASEO_UNAVAILABLE");
      cursors.add(cursor);
    } while (cursor);
    const sorted = [...agents.values()].sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt) || left.id.localeCompare(right.id));
    return { ok: true as const, truncated: sorted.length > 500, agents: sorted.slice(0, 500).map(agent => ({
      agentId: agent.id, title: agent.title?.slice(0, 200) || null, cwd: agent.cwd?.slice(0, 500) || null,
    })) };
  }
  try { return await within(collect(), 5000, lifetime); }
  catch { throw new UserFacingError(lifetime.aborted ? "STOPPED" : "PASEO_UNAVAILABLE"); }
  finally { controller.abort(); }
}
