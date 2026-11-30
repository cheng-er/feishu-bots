import type { CardActionResponse } from "../core/types.ts";
import type { ManagementStatus } from "./management-cards.ts";

/** P026-G1: fixed dashboard status categories for "My bots". */
export type DashboardStatus =
  | "waiting"
  | "busy"
  | "error"
  | "session_closed"
  | "idle"
  | "disabled";

/**
 * Sorting tiers (G1):
 * waiting -> busy -> (error, session_closed) -> idle -> disabled.
 * Within the same tier, sort by bot display name (then appId as deterministic tie-breaker).
 */
export const DASHBOARD_STATUS_TIER: Record<DashboardStatus, number> = {
  waiting: 0,
  busy: 1,
  error: 2,
  session_closed: 2,
  idle: 3,
  disabled: 4,
};

export type BotDashboardInput = {
  appId: string;
  name: string;
  enabled: boolean;
  connectionStatus: ManagementStatus;
  pendingApprovals: number;
  inFlightTasks: number;
  sessionClosed: boolean;
};

export type BotDashboardSummary = {
  appId: string;
  name: string;
  status: DashboardStatus;
  pendingApprovals: number;
  inFlightTasks: number;
  sessionClosed: boolean;
};

/** Classify one bot into one of the six G1 dashboard statuses. */
export function classifyBotDashboardStatus(input: {
  enabled: boolean;
  connectionStatus: ManagementStatus;
  pendingApprovals: number;
  inFlightTasks: number;
  sessionClosed: boolean;
}): DashboardStatus {
  if (!input.enabled) return "disabled";
  if (input.sessionClosed) return "session_closed";
  if (input.connectionStatus === "error" || input.connectionStatus === "repair") return "error";
  if (input.pendingApprovals > 0) return "waiting";
  if (input.inFlightTasks > 0) return "busy";
  return "idle";
}

/** Resolve the dashboard status for a ManagementRow (including legacy rows without dashboardStatus). */
export function resolveDashboardStatus(row: {
  status: ManagementStatus;
  dashboardStatus?: DashboardStatus;
  pendingApprovals?: number;
}): DashboardStatus {
  if (row.dashboardStatus) return row.dashboardStatus;
  if (row.status === "disabled") return "disabled";
  if (row.status === "error" || row.status === "repair") return "error";
  if (row.pendingApprovals && row.pendingApprovals > 0) return "waiting";
  return "idle";
}

/** Sort rows by G1 priority tier, then by name, then by appId. */
export function sortDashboardRows<
  T extends {
    appId: string;
    name: string;
    status: ManagementStatus;
    dashboardStatus?: DashboardStatus;
    pendingApprovals?: number;
  },
>(rows: readonly T[]): T[] {
  return [...rows].sort((a, b) => {
    const tierDiff =
      DASHBOARD_STATUS_TIER[resolveDashboardStatus(a)] -
      DASHBOARD_STATUS_TIER[resolveDashboardStatus(b)];
    if (tierDiff !== 0) return tierDiff;
    const nameDiff = a.name.localeCompare(b.name, "zh-CN");
    if (nameDiff !== 0) return nameDiff;
    return a.appId.localeCompare(b.appId);
  });
}

/** Read-only summary of all bots' dashboard states, sorted by G1 priority with total pending approvals. */
export function summarizeBotStatuses(entries: readonly BotDashboardInput[]): {
  rows: BotDashboardSummary[];
  totalPendingApprovals: number;
} {
  const summaries: BotDashboardSummary[] = entries.map(entry => {
    const pendingApprovals = Math.max(0, Math.floor(entry.pendingApprovals));
    const inFlightTasks = Math.max(0, Math.floor(entry.inFlightTasks));
    const status = classifyBotDashboardStatus({
      enabled: entry.enabled,
      connectionStatus: entry.connectionStatus,
      pendingApprovals,
      inFlightTasks,
      sessionClosed: entry.sessionClosed,
    });
    return {
      appId: entry.appId,
      name: entry.name,
      status,
      pendingApprovals: status === "waiting" ? pendingApprovals : 0,
      inFlightTasks,
      sessionClosed: entry.sessionClosed,
    };
  });
  summaries.sort((a, b) => {
    const tierDiff = DASHBOARD_STATUS_TIER[a.status] - DASHBOARD_STATUS_TIER[b.status];
    if (tierDiff !== 0) return tierDiff;
    const nameDiff = a.name.localeCompare(b.name, "zh-CN");
    if (nameDiff !== 0) return nameDiff;
    return a.appId.localeCompare(b.appId);
  });
  const totalPendingApprovals = summaries.reduce(
    (sum, item) => sum + (item.status === "waiting" ? item.pendingApprovals : 0),
    0,
  );
  return { rows: summaries, totalPendingApprovals };
}

/** Callback budget matching card-action.ts CARD_ACTION_BUDGET_MS (2.5s). */
export const MANAGER_CARD_BUDGET_MS = 2500;

/**
 * P026-G6: when a manager card callback finishes after the 2.5s Feishu ack budget,
 * CardActionResponse.card has already been dropped by cardActionHandler.
 * Re-check staleness (e.g. managementRevision / form state) and PATCH the original card.
 */
export async function patchIfSlow<T extends CardActionResponse>(input: {
  startedAt: number;
  now: () => number;
  budgetMs?: number;
  messageId: string;
  response: T;
  canPatch: () => boolean | Promise<boolean>;
  update?: (messageId: string, card: object) => Promise<void>;
  onError?: () => void;
}): Promise<T> {
  const budget = input.budgetMs ?? MANAGER_CARD_BUDGET_MS;
  if (
    input.response.card?.type === "raw" &&
    input.update &&
    input.now() - input.startedAt >= budget
  ) {
    try {
      if (await input.canPatch()) {
        await input.update(input.messageId, input.response.card.data);
      }
    } catch {
      input.onError?.();
    }
  }
  return input.response;
}
