import type { PluginServerContext } from "@getpaseo/plugin/server";
import { preferences } from "./shared/settings.ts";
import { registerAgents, registerBotStatus, registerCredentials, registerF6, registerPairing, registerStatus } from "./server/rpc/register.ts";

import { dirname } from "node:path";
import { createRuntime } from "./server/runtime.ts";
import { createBotCoordinator } from "./server/bots/coordinator.ts";
import { dataRoot } from "./server/store/paths.ts";
import { logDiagnostic } from "./server/diag/log.ts";
import { connectLocalDaemon } from "./server/paseo/daemon.ts";
import { readToolInjection } from "./server/paseo/tool-injection.ts";
import { within } from "./server/paseo/deadline.ts";
import { createF7AgentTool } from "./server/f7/agent-tool.ts";
import { createTransferTool } from "./server/transfer/tool.ts";
import { createNoticeAgentTool } from "./server/notices/tool.ts";
import { createMediaAgentTool } from "./server/media/agent-tool.ts";
import { selectMediaTool } from "./server/media/select-tool.ts";
import { createMediaCapabilities } from "./server/media/capabilities.ts";
import { createSharedCardBudget } from "./server/extensions/budget.ts";
import { createGCardsEventConsumer } from "./server/extensions/index.ts";
import type { GEventConsumption, GEventDelivery } from "./shared/g-events.ts";

export default function contribute(server: PluginServerContext) {
  const root = dataRoot();
  const startupCheck = new AbortController();
  void (async () => {
    const connection = await connectLocalDaemon(dirname(dirname(root)), { signal: startupCheck.signal });
    try {
      const state = await readToolInjection(async () => (await within(connection.api.config.get(), 8000, startupCheck.signal)).config);
      if (!startupCheck.signal.aborted && state === "disabled") logDiagnostic("INTERNAL", { operation: "mcp.injectionDisabled" });
    } finally { await connection.close(); }
  })().catch(() => { /* Config remains unknown until a status read succeeds. */ });
  const mediaCapabilities = createMediaCapabilities(root);
  void mediaCapabilities.load().catch(() => logDiagnostic("INTERNAL", { operation: "media.capabilities" }));
  const budget = createSharedCardBudget();
  let runtime: ReturnType<typeof createRuntime>;
  const cardConsumer = createGCardsEventConsumer(() => ({
    consume: (_delivery: GEventDelivery, _signal: AbortSignal): Promise<GEventConsumption> =>
      runtime.gCards.consume(_delivery),
  }));
  const bots = createBotCoordinator({
    root, preferences: server.registerSettings(preferences), home: dirname(dirname(root)),
    // 11-25 user decision: status cards show status only; the reply body is posted once as its own message.
    streaming: false, approvals: true, mediaCapabilities, cardBudget: budget, eventConsumers: [cardConsumer],
    managementAvailable: () => bots.managementAvailable(),
  }, createRuntime);
  runtime = bots.legacy;
  const unregisterAgents = registerAgents(server);
  const unregister = registerStatus(server, runtime.status);
  const unregisterPairing = registerPairing(server, runtime.pairing);
  const unregisterCredentials = registerCredentials(server, runtime.credentials);
  const unregisterF6 = registerF6(server, runtime.f6, appId => bots.f6For(appId));
  const unregisterBotStatus = registerBotStatus(server, {
    list: async () => (await bots.management()).listLocal(),
    disable: async (appId, generation, taskGeneration) => {
      if (!taskGeneration) throw new Error("Task confirmation is required");
      await (await bots.management()).disableLocal(appId, generation, taskGeneration);
    },
  });
  const f7 = createF7AgentTool(root, runtime.readF7Session, runtime.locale, budget);
  const transfer = createTransferTool({ root, ...runtime.transfer });
  const g6 = createNoticeAgentTool(runtime.notices, runtime.locale);
  const media = createMediaAgentTool(root, mediaCapabilities, runtime.readMediaSession, runtime.locale, () => new Date().toISOString());
  let unregisterTools: (() => void) | undefined;
  try {
    unregisterTools = server.addHook("agent.open.before", async ({ request }, { signal }) => {
      if (signal.aborted || request.purpose !== "interactive") return;
      const tools = [...request.tools];
      const cardTool = selectMediaTool({ purpose: request.purpose, background: request.background,
        legacy: f7.approved(request.agentId) ? f7.tool : undefined, roles: bots.f7ToolsFor(request.agentId) });
      if (cardTool) tools.push(cardTool);
      if (request.background === false) {
        const transferTool = transfer.current(request.agentId);
        if (transferTool) tools.push(transferTool);
      }
      const noticeTool = selectMediaTool({ purpose: request.purpose, background: request.background,
        legacy: g6.approved(request.agentId) ? g6.tool : undefined, roles: bots.noticeToolsFor(request.agentId) });
      if (noticeTool) tools.push(noticeTool);
      const approvedMedia = selectMediaTool({ purpose: request.purpose, background: request.background,
        legacy: media.approved(request.agentId) ? media.tool : undefined, roles: bots.mediaToolsFor(request.agentId) });
      if (approvedMedia) tools.push(approvedMedia);
      return tools.length === request.tools.length ? undefined : { ...request, tools };
    });
  } catch {
    f7.stop();
    transfer.stop();
    void media.stop().catch(() => {});
    logDiagnostic("INTERNAL", { operation: "f7.register" });
  }
  void bots.start().catch(() => logDiagnostic("INTERNAL"));
  return () => {
    startupCheck.abort();
    f7.stop();
    transfer.stop();
    const stoppingMedia = media.stop().catch(() => logDiagnostic("INTERNAL", { operation: "media.stop" }));
    try {
      unregisterTools?.();
    } catch {
      logDiagnostic("INTERNAL", { operation: "f7.unregister" });
    }
    unregisterAgents();
    unregister();
    unregisterPairing();
    unregisterCredentials();
    unregisterF6();
    unregisterBotStatus();
    return Promise.all([stoppingMedia, bots.dispose()]).then(() => {});
  };
}
