import type { Locale } from "../../shared/settings.ts";
import type { CardAction, CardActionResponse } from "../core/types.ts";
import { logDiagnostic } from "../diag/log.ts";
import { messages } from "../i18n.ts";
import { managementEn } from "../../shared/i18n/en.ts";
import { managementZhCN } from "../../shared/i18n/zh-CN.ts";
import { createBotSettingsController, type BotSettingsInspectResult, type BotSettingsSession } from "../commands/settings.ts";
import type { BotSettingsDaemonPort } from "../paseo/daemon.ts";
import {
  managementDoneToast,
  managementListCard,
  managementLoadingCard,
  managementResultCard,
  type ManagementDisplay,
  type ManagementInlineConfirm,
  type ManagementRow,
} from "./management-cards.ts";
import { patchIfSlow } from "./management-dashboard.ts";
import type { ManagementContext, ManagementService } from "./management.ts";

type ListResult = {
  rows: ManagementRow[];
  previousToken?: string;
  nextToken?: string;
  totalPendingApprovals?: number;
  listRevision?: string;
  offset?: number;
};

type Service = Pick<ManagementService, "prepare" | "bindConfirmation" | "confirm" | "cancel" | "enable"> & {
  list(
    context: ManagementContext,
    tokenOrOptions?: string | { offset?: number; listRevision?: string },
  ): Promise<ListResult>;
  revisions?(context: Pick<ManagementContext, "managerAppId" | "ownerOpenId">): Record<string, string | undefined>;
  inspectConfirmation?(
    context: ManagementContext,
    token: string,
  ): Promise<{ action: "disable" | "delete"; appId: string; name: string } | null>;
};

type Identity = { appId: string; openId: string; verifiedAt: string } | null;

export type ManagementSettingsPort = Omit<BotSettingsDaemonPort, "readCatalog"> & {
  inspect(appId: string, generation: string): Promise<BotSettingsInspectResult | null>;
  validateTarget(session: Pick<BotSettingsSession, "appId" | "agentId" | "generation">): boolean;
};

type Ports = {
  appId: string;
  locale: Locale;
  identity(): Identity;
  service: Service;
  send(owner: string, card: object): Promise<{ messageId: string; chatId: string }>;
  update(messageId: string, card: object): Promise<void>;
  /** 模型目录和目录预设，只用于显示；失败时列表退回原始值。 */
  display?(): Promise<ManagementDisplay>;
  settings?: ManagementSettingsPort;
  now?: () => number;
  cardActionBudgetMs?: number;
};

const MANAGEMENT_CARD_ACTIONS = new Set([
  "refresh",
  "page",
  "enable",
  "more",
  "disable",
  "delete",
  "settings",
  "confirm",
  "cancel",
  "bot_settings",
]);

/** Stateless predicate identifying management card callbacks across plugin restarts (G2). */
export function isManagementCardAction(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const action = (value as Record<string, unknown>).action;
  return typeof action === "string" && MANAGEMENT_CARD_ACTIONS.has(action);
}

function sameRevisions(
  expected: Record<string, string | undefined> | undefined,
  actual: Record<string, string | undefined> | undefined,
): boolean {
  if (!expected || !actual) return true;
  const keys = new Set([...Object.keys(expected), ...Object.keys(actual)]);
  for (const key of keys) {
    if (expected[key] !== actual[key]) return false;
  }
  return true;
}

function rowRevisions(rows: readonly ManagementRow[]): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = Object.create(null);
  for (const row of rows) out[row.appId] = row.managementRevision;
  return out;
}

export function createManagementHandler(ports: Ports) {
  const t = ports.locale === "en" ? managementEn : managementZhCN;
  const now = ports.now ?? Date.now;
  // Deduplicate concurrent double-clicks on confirm/enable (L-ONE-OPERATION).
  const inFlightConfirms = new Map<string, Promise<CardActionResponse>>();
  const settledTokens = new Set<string>();
  const inFlightEnables = new Map<string, Promise<CardActionResponse>>();
  // Per-card monotonic operation sequence number (G-R04): incremented on every authorized click;
  // late slow results with an older sequence number must never PATCH over newer card state.
  const cardSeq = new Map<string, number>();
  const nextCardSeq = (messageId: string, incomingSeq?: number): number => {
    const prev = cardSeq.get(messageId) ?? 0;
    const base = typeof incomingSeq === "number" && Number.isInteger(incomingSeq) && incomingSeq >= 0
      ? Math.max(prev, incomingSeq)
      : prev;
    const next = base + 1;
    if (!cardSeq.has(messageId)) {
      while (cardSeq.size >= 1000) cardSeq.delete(cardSeq.keys().next().value!);
    }
    cardSeq.set(messageId, next);
    return next;
  };
  // Fallback metadata only for mock services that omit inspectConfirmation (real ManagementService reads management.v1.json).
  const preparedMeta = new Map<string, { action: "disable" | "delete"; appId: string; name: string }>();
  const rememberPrepared = (token: string, meta: { action: "disable" | "delete"; appId: string; name: string }) => {
    while (preparedMeta.size >= 500) preparedMeta.delete(preparedMeta.keys().next().value!);
    preparedMeta.set(token, meta);
  };
  const markSettled = (token: string) => {
    while (settledTokens.size >= 500) settledTokens.delete(settledTokens.values().next().value!);
    settledTokens.add(token);
    preparedMeta.delete(token);
  };

  // 打开菜单时读一次显示用的模型目录；按钮回调里只用缓存，不在 3 秒的回调时限里等守护进程。
  let display: ManagementDisplay | undefined;
  const loadDisplay = async () => {
    if (!ports.display) return;
    try { display = await ports.display(); } catch { logDiagnostic("INTERNAL", { operation: "bot.managementDisplay" }); }
  };

  const renderListCard = (
    page: ListResult,
    meta: { chatId: string; verifiedAt: string; seq?: number; confirming?: ManagementInlineConfirm },
  ) =>
    managementListCard(page.rows, {
      ...page,
      locale: ports.locale,
      display,
      chatId: meta.chatId,
      verifiedAt: meta.verifiedAt,
      ...(meta.seq !== undefined ? { seq: meta.seq } : {}),
      ...(meta.confirming ? { confirming: meta.confirming } : {}),
    });

  const denied = (): CardActionResponse => ({ toast: { type: "error", content: t.unavailable } });
  const expired = (): CardActionResponse => ({ toast: { type: "error", content: t.expired } });

  const identityValid = (owner: string, verifiedAt?: string) => {
    const identity = ports.identity();
    return !!identity && identity.appId === ports.appId && identity.openId === owner && !!identity.verifiedAt &&
      (verifiedAt === undefined || identity.verifiedAt === verifiedAt);
  };

  const context = (ownerOpenId: string, chatId: string, messageId: string, verifiedAt: string): ManagementContext =>
    ({ managerAppId: ports.appId, ownerOpenId, chatId, messageId, privateChat: true, verifiedAt });

  const readRevisions = (ctx: Pick<ManagementContext, "managerAppId" | "ownerOpenId">) =>
    ports.service.revisions ? ports.service.revisions(ctx) : undefined;

  async function findRowAndPage(ctx: ManagementContext, appId: string): Promise<{ row: ManagementRow; page: ListResult } | null> {
    let page = await ports.service.list(ctx);
    let row = page.rows.find(item => item.appId === appId);
    while (!row && page.nextToken) {
      page = await ports.service.list(ctx, page.nextToken);
      row = page.rows.find(item => item.appId === appId);
    }
    return row ? { row, page } : null;
  }

  function versionMatches(row: ManagementRow, value: Record<string, unknown>): boolean {
    if (typeof value.managementRevision === "string") {
      if (row.managementRevision !== value.managementRevision) return false;
    }
    return row.generation === value.generation;
  }

  const settingsController = ports.settings ? createBotSettingsController({
    locale: () => ports.locale,
    now: ports.now,
    isAuthorized: (owner, verifiedAt) => identityValid(owner, verifiedAt),
    deniedToast: () => t.unavailable,
    validateTarget: session => ports.settings!.validateTarget(session),
    applyPort: ports.settings,
    onUpdated: async session => {
      if (!session.listMessageId || !session.verifiedAt) return;
      try {
        const seq = nextCardSeq(session.listMessageId);
        const page = await ports.service.list(context(session.ownerOpenId, session.chatId, session.listMessageId, session.verifiedAt));
        if (!identityValid(session.ownerOpenId, session.verifiedAt)) return;
        await ports.update(session.listMessageId, renderListCard(page, { chatId: session.chatId, verifiedAt: session.verifiedAt, seq }));
      } catch {
        logDiagnostic("INTERNAL", { operation: "bot.managementRefresh" });
      }
    },
  }) : undefined;

  async function menu(event: { eventKey: string; operatorOpenId: string }) {
    if (event.eventKey !== "list_bots" || !identityValid(event.operatorOpenId)) return;
    const verifiedAt = ports.identity()!.verifiedAt;
    const delivery = await ports.send(event.operatorOpenId, managementLoadingCard(ports.locale));
    if (!delivery.messageId || !delivery.chatId || !identityValid(event.operatorOpenId, verifiedAt)) throw new Error("List delivery unavailable");
    const seq = nextCardSeq(delivery.messageId);
    const ctx = context(event.operatorOpenId, delivery.chatId, delivery.messageId, verifiedAt);
    const [page] = await Promise.all([ports.service.list(ctx), loadDisplay()]);
    if (!identityValid(event.operatorOpenId, verifiedAt)) throw new Error("Identity changed");
    await ports.update(delivery.messageId, renderListCard(page, { chatId: delivery.chatId, verifiedAt, seq }));
  }

  async function action(input: CardAction): Promise<CardActionResponse> {
    if (settingsController?.isBotSettingsAction(input.value)) {
      try {
        return await settingsController.handleAction(input) ?? denied();
      } catch {
        logDiagnostic("INTERNAL", { operation: "bot.managementSettings" });
        return denied();
      }
    }
    if (!isManagementCardAction(input.value)) return denied();
    const value = input.value as Record<string, unknown>;
    const currentIdentity = ports.identity();
    if (!currentIdentity || currentIdentity.appId !== ports.appId || currentIdentity.openId !== input.operatorOpenId || !currentIdentity.verifiedAt) {
      return denied();
    }
    if (typeof value.chatId === "string" && value.chatId !== input.chatId) return denied();
    if (typeof value.verifiedAt === "string" && value.verifiedAt !== currentIdentity.verifiedAt) return denied();

    const verifiedAt = currentIdentity.verifiedAt;
    const owner = input.operatorOpenId;
    const ctx = context(owner, input.chatId, input.messageId, verifiedAt);
    const startedAt = now();
    const initialRevisions = readRevisions(ctx);
    const incomingSeq = typeof value.seq === "number" && Number.isInteger(value.seq) && value.seq >= 0 ? value.seq : undefined;

    const finalize = (
      response: CardActionResponse,
      expectedRevisions: Record<string, string | undefined> | undefined = initialRevisions,
      opSeq?: number,
    ) =>
      patchIfSlow({
        startedAt,
        now,
        budgetMs: ports.cardActionBudgetMs,
        messageId: input.messageId,
        response,
        canPatch: () => {
          if (!identityValid(owner, verifiedAt)) return false;
          if (opSeq !== undefined && cardSeq.get(input.messageId) !== opSeq) return false;
          const live = readRevisions(ctx);
          return sameRevisions(expectedRevisions, live);
        },
        update: ports.update,
        onError: () => logDiagnostic("INTERNAL", { operation: "bot.managementSlowPatch" }),
      });

    try {
      // G1: Refresh button (updates card in place with latest statuses)
      if (value.action === "refresh") {
        const opSeq = nextCardSeq(input.messageId, incomingSeq);
        const offset = typeof value.offset === "number" && Number.isInteger(value.offset) && value.offset >= 0 ? value.offset : 0;
        const page = offset > 0
          ? await ports.service.list(ctx, { offset })
          : await ports.service.list(ctx);
        if (!identityValid(owner, verifiedAt)) return denied();
        const data = renderListCard(page, { chatId: input.chatId, verifiedAt, seq: opSeq });
        return await finalize({ card: { type: "raw", data } }, initialRevisions, opSeq);
      }

      // G2: Pagination (supports both opaque token and stateless offset+listRevision across restarts)
      if (value.action === "page") {
        const token = typeof value.token === "string" ? value.token : undefined;
        const offset = typeof value.offset === "number" && Number.isInteger(value.offset) && value.offset >= 0 ? value.offset : undefined;
        const listRevision = typeof value.listRevision === "string" ? value.listRevision : undefined;
        if (!token && offset === undefined) return denied();
        const opSeq = nextCardSeq(input.messageId, incomingSeq);
        let page: ListResult;
        try {
          page = token ? await ports.service.list(ctx, token) : await ports.service.list(ctx, { offset, listRevision });
        } catch {
          if (token && offset !== undefined && listRevision !== undefined) {
            try {
              page = await ports.service.list(ctx, { offset, listRevision });
            } catch {
              return expired();
            }
          } else {
            return expired();
          }
        }
        if (!identityValid(owner, verifiedAt)) return denied();
        const data = renderListCard(page, { chatId: input.chatId, verifiedAt, seq: opSeq });
        return await finalize({ card: { type: "raw", data } }, initialRevisions, opSeq);
      }

      // G3 + L-PUBLISHED-FORMAT: Confirm or cancel (inline on list card OR legacy separate confirmation card)
      if ((value.action === "confirm" || value.action === "cancel") && typeof value.token === "string" && value.token) {
        const token = value.token;
        const isInline = typeof value.appId === "string" && value.appId.length > 0;
        const opKind = value.op === "disable" || value.op === "delete" ? value.op : undefined;

        if (value.action === "cancel") {
          const opSeq = nextCardSeq(input.messageId, incomingSeq);
          if (isInline) {
            if (typeof value.generation !== "string" || !value.generation) return denied();
            const found = await findRowAndPage(ctx, value.appId as string);
            if (!identityValid(owner, verifiedAt)) return denied();
            if (!found || !versionMatches(found.row, value)) return expired();
            await ports.service.cancel(ctx, token);
            preparedMeta.delete(token);
            if (!identityValid(owner, verifiedAt)) return denied();
            const offset = typeof value.offset === "number" && Number.isInteger(value.offset) && value.offset >= 0 ? value.offset : 0;
            const refreshed = offset > 0 ? await ports.service.list(ctx, { offset }) : await ports.service.list(ctx);
            if (!identityValid(owner, verifiedAt)) return denied();
            const data = renderListCard(refreshed, { chatId: input.chatId, verifiedAt, seq: opSeq });
            return await finalize({ card: { type: "raw", data }, toast: { type: "info", content: t.doneCancel } }, initialRevisions, opSeq);
          }
          // Legacy separate confirmation card
          await ports.service.cancel(ctx, token);
          preparedMeta.delete(token);
          if (!identityValid(owner, verifiedAt)) return denied();
          return await finalize(
            {
              card: { type: "raw", data: managementResultCard({ action: "cancel", name: "", locale: ports.locale }) },
              toast: { type: "info", content: t.doneCancel },
            },
            initialRevisions,
            opSeq,
          );
        }

        // action === "confirm" (L-ONE-OPERATION: coalesce rapid duplicate clicks per token before bumping seq)
        const existingRun = inFlightConfirms.get(token);
        if (existingRun) return await existingRun;
        if (settledTokens.has(token)) return expired();

        const opSeq = nextCardSeq(input.messageId, incomingSeq);
        const runConfirm = (async (): Promise<CardActionResponse> => {
          let confirmedName = "";
          let legacyAction: "disable" | "delete" | undefined = opKind;
          if (isInline) {
            if (typeof value.generation !== "string" || !value.generation) return denied();
            const found = await findRowAndPage(ctx, value.appId as string);
            if (!identityValid(owner, verifiedAt)) return denied();
            if (!found || !versionMatches(found.row, value)) return expired();
            confirmedName = found.row.name;
          } else if (!legacyAction) {
            // G-R05: legacy confirmation card (e.g. 9913bce6) omits op/appId — read persisted record before confirm().
            const record = ports.service.inspectConfirmation
              ? await ports.service.inspectConfirmation(ctx, token)
              : (preparedMeta.get(token) ?? null);
            if (!identityValid(owner, verifiedAt)) return denied();
            if (!record) return expired();
            legacyAction = record.action;
            confirmedName = record.name;
          }
          await ports.service.confirm(ctx, token);
          markSettled(token);
          if (!identityValid(owner, verifiedAt)) return denied();
          if (isInline) {
            const doneToast = opKind ? managementDoneToast(opKind, confirmedName, ports.locale) : t.done;
            const offset = typeof value.offset === "number" && Number.isInteger(value.offset) && value.offset >= 0 ? value.offset : 0;
            try {
              const refreshed = offset > 0 ? await ports.service.list(ctx, { offset }) : await ports.service.list(ctx);
              if (!identityValid(owner, verifiedAt)) return denied();
              const postRevisions = readRevisions(ctx) ?? rowRevisions(refreshed.rows);
              const data = renderListCard(refreshed, { chatId: input.chatId, verifiedAt, seq: opSeq });
              return await finalize({ card: { type: "raw", data }, toast: { type: "info", content: doneToast } }, postRevisions, opSeq);
            } catch {
              logDiagnostic("INTERNAL", { operation: "bot.managementRefresh" });
              return { toast: { type: "info", content: t.doneRefresh } };
            }
          }
          // Legacy separate confirmation card: echo exact original action & bot name
          const postRevisions = readRevisions(ctx);
          const doneAction = legacyAction!;
          const doneToast = managementDoneToast(doneAction, confirmedName, ports.locale);
          return await finalize(
            {
              card: { type: "raw", data: managementResultCard({ action: doneAction, name: confirmedName, locale: ports.locale }) },
              toast: { type: "info", content: doneToast },
            },
            postRevisions,
            opSeq,
          );
        })();
        inFlightConfirms.set(token, runConfirm);
        try {
          return await runConfirm;
        } finally {
          if (inFlightConfirms.get(token) === runConfirm) inFlightConfirms.delete(token);
        }
      }

      // Bot-specific row actions
      if (typeof value.appId !== "string" || !value.appId || typeof value.generation !== "string" || !value.generation) {
        return denied();
      }
      const appId = value.appId;
      const generation = value.generation;

      if (value.action === "enable") {
        const enableKey = `${appId}:${generation}`;
        const existingEnable = inFlightEnables.get(enableKey);
        if (existingEnable) return await existingEnable;
        const opSeq = nextCardSeq(input.messageId, incomingSeq);
        const runEnable = (async (): Promise<CardActionResponse> => {
          const found = await findRowAndPage(ctx, appId);
          if (!identityValid(owner, verifiedAt)) return denied();
          if (!found || !versionMatches(found.row, value)) return expired();
          await ports.service.enable(ctx, appId, generation);
          try {
            const offset = typeof value.offset === "number" && Number.isInteger(value.offset) && value.offset >= 0 ? value.offset : 0;
            const page = offset > 0 ? await ports.service.list(ctx, { offset }) : await ports.service.list(ctx);
            if (!identityValid(owner, verifiedAt)) return denied();
            const postRevisions = readRevisions(ctx) ?? rowRevisions(page.rows);
            const data = renderListCard(page, { chatId: input.chatId, verifiedAt, seq: opSeq });
            return await finalize({ card: { type: "raw", data }, toast: { type: "info", content: t.enabled } }, postRevisions, opSeq);
          } catch {
            logDiagnostic("INTERNAL", { operation: "bot.managementRefresh" });
            return { toast: { type: "info", content: t.enabledRefresh } };
          }
        })();
        inFlightEnables.set(enableKey, runEnable);
        try {
          return await runEnable;
        } finally {
          if (inFlightEnables.get(enableKey) === runEnable) inFlightEnables.delete(enableKey);
        }
      }

      const selected = value.action === "more" ? input.option : value.action;
      if (selected === "settings") {
        if (!ports.settings || !settingsController) return denied();
        const found = await findRowAndPage(ctx, appId);
        if (!identityValid(owner, verifiedAt)) return denied();
        if (!found || !versionMatches(found.row, value)) return expired();
        if (found.row.status !== "online" || found.row.dashboardStatus === "session_closed") return denied();
        const inspected = await ports.settings.inspect(appId, generation);
        if (!inspected || !identityValid(owner, verifiedAt)) return denied();
        const sent = await ports.send(owner, settingsController.buildCard(inspected));
        if (!identityValid(owner, verifiedAt) || sent.chatId !== input.chatId || !sent.messageId) throw new Error("Settings delivery unavailable");
        settingsController.remember(sent.messageId, {
          appId: inspected.appId,
          agentId: inspected.agentId,
          name: inspected.name,
          ownerOpenId: owner,
          chatId: input.chatId,
          verifiedAt,
          generation: inspected.generation,
          provider: inspected.provider,
          current: inspected.current,
          listMessageId: input.messageId,
        });
        return { toast: { type: "info", content: messages(ports.locale).botSettingsOpened } };
      }

      if (selected !== "disable" && selected !== "delete") return denied();

      // G3: Enter in-place confirmation on the list card (no separate confirmation card sent)
      const opSeq = nextCardSeq(input.messageId, incomingSeq);
      const found = await findRowAndPage(ctx, appId);
      if (!identityValid(owner, verifiedAt)) return denied();
      if (!found || !versionMatches(found.row, value)) return expired();
      const prepared = await ports.service.prepare(ctx, selected, appId, generation);
      if (!identityValid(owner, verifiedAt)) return denied();
      await ports.service.bindConfirmation(ctx, prepared.token, input.messageId);
      if (!identityValid(owner, verifiedAt)) return denied();
      rememberPrepared(prepared.token, { action: selected, appId, name: found.row.name });
      const data = renderListCard(found.page, {
        chatId: input.chatId,
        verifiedAt,
        seq: opSeq,
        confirming: {
          appId,
          action: selected,
          token: prepared.token,
          inFlightCount: prepared.inFlightCount,
        },
      });
      return await finalize({ card: { type: "raw", data } }, initialRevisions, opSeq);
    } catch {
      logDiagnostic("INTERNAL", { operation: "bot.managementAction" });
      return denied();
    }
  }

  return {
    menu,
    action,
    owns: (id: string, value?: unknown) => isManagementCardAction(value) || settingsController?.owns(id) === true,
  };
}
