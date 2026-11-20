import { StateStore } from "./store/state-store.ts";
import { readAppSecret } from "./store/secret-store.ts";
import { createFeishuDeps, FeishuChannel } from "./channel/feishu/feishu-channel.ts";
import { loadLark } from "./channel/feishu/runtime-loader.ts";
import { connectLocalDaemon } from "./paseo/daemon.ts";
import { createAgentPort, type AgentPort } from "./paseo/agents.ts";
import { isBlank } from "./core/text.ts";
import * as core from "./core/index.ts";
import type { NormalizedMessage } from "./core/types.ts";
import type { Job } from "../shared/state.ts";
import { type ErrorCode, UserFacingError } from "../shared/errors.ts";
import { zhCN } from "../shared/i18n/zh-CN.ts";
import { logDiagnostic } from "./diag/log.ts";

export type RuntimeStatus = {
  state: "stopped" | "not_configured" | "starting" | "running" | "error";
  code: ErrorCode | null; bindings: number; pendingJobs: number;
};
type Port = AgentPort & { close(): Promise<void> };
type Clock = { now(): string; setTimeout(fn: () => void, ms: number): unknown; clearTimeout(h: unknown): void };
interface Dependencies {
  home: string; root: string; connect?: () => Promise<Port>;
  channel?: (cred: NonNullable<Awaited<ReturnType<typeof readAppSecret>>>) => FeishuChannel;
  clock?: Clock;
}

export function createRuntime(deps: Dependencies) {
  const store = new StateStore({ root: deps.root });
  const clock: Clock = deps.clock ?? { now: () => new Date().toISOString(), setTimeout,
    clearTimeout: h => clearTimeout(h as ReturnType<typeof setTimeout>) };
  let state: RuntimeStatus["state"] = "stopped";
  let code: ErrorCode | null = null;
  let loaded = false;
  let live = false;
  let accepting = false;
  const waitingAgents = new Set<string>();
  let stopping: Promise<void> | undefined;
  let startup: Promise<void> | undefined;
  let channel: FeishuChannel | undefined;
  let port: Port | undefined;
  let generation = 0;
  const timers = new Map<string, unknown>();
  const workers = new Map<string, Promise<void>>();
  const retries = new Map<string, number>();

  function status(): RuntimeStatus {
    const data = loaded ? store.get() : null;
    return { state, code, bindings: data?.bindings.length ?? 0, pendingJobs: data ? core.resumable(data).length : 0 };
  }
  function schedule(agent: string, ms = 0) {
    if (!live) { waitingAgents.add(agent); return; }
    if (workers.has(agent) || timers.has(agent)) return;
    timers.set(agent, clock.setTimeout(() => {
      timers.delete(agent);
      const token = generation;
      const work = Promise.resolve().then(() => run(agent, token));
      workers.set(agent, work);
    }, ms));
  }
  async function run(agent: string, token: number) {
    let delay = 0;
    try {
      while (live && generation === token) {
        const job = core.resumable(store.get()).filter(j => j.agentId === agent)
          .sort((a,b) => a.createdAt.localeCompare(b.createdAt))[0];
        if (!job) break;
        delay = await step(job, token);
        if (delay > 0) break;
      }
    } catch (error) {
      logDiagnostic(error instanceof UserFacingError ? error.code : "INTERNAL");
      delay = 2000;
    } finally {
      if (generation === token) {
        workers.delete(agent);
        if (live && core.resumable(store.get()).some(j => j.agentId === agent)) schedule(agent, delay);
      }
    }
  }
  async function step(job: Job, token: number): Promise<number> {
    const agent = port!;
    const update = async (next: Job) => {
      if (generation !== token) return;
      await store.update(draft => { draft.jobs[draft.jobs.findIndex(j => j.id === job.id)] = next; });
    };
    const retry = (poll: boolean) => {
      const count = retries.get(job.id) ?? 0;
      retries.set(job.id, count + 1);
      return poll ? Math.min(30000, 2000 * 2 ** count) : core.backoff(count);
    };
    if (job.reply) {
      const now = clock.now();
      if (!core.dueReplies(store.get(), now).some(j => j.id === job.id)) return Date.parse(job.reply.nextAt) - Date.parse(now);
      const cards = core.renderReply(job.reply.text);
      const i = job.reply.cardsSent;
      const result = await channel!.sendCard(job.chatId, cards[i], core.cardUuid(job.id, i));
      await update(core.applyCardResult(job, i, cards.length, result, clock.now()));
      return 0;
    }
    if (job.dispatch === "pending" || job.dispatch === "sending") {
      const snapshot = await agent.snapshot(job.agentId);
      if (generation !== token || !live) return 0;
      if (!snapshot || snapshot.archived) {
        retries.delete(job.id);
        await update(core.queueReply(core.markDispatchFailed(job), zhCN.gone, clock.now()));
        return 0;
      }
      if (job.dispatch === "pending") {
        await update(core.markSending(job, await agent.tail(job.agentId)));
        return 0;
      }
      const result = await agent.send(job.agentId, zhCN.inbound + "\n" + job.text, job.id);
      if (generation !== token) return 0;
      if (result === "uncertain") return retry(false);
      retries.delete(job.id);
      await update(core.markSent(job));
      return 0;
    }
    if (!job.after) throw new UserFacingError("STORE_CORRUPT");
    const reply = await agent.finalReply(job.agentId, job.after, job.id, 1000);
    if (generation !== token) return 0;
    if (reply.kind === "pending") return retry(true);
    retries.delete(job.id);
    const text = reply.kind === "reply" ? (isBlank(reply.text) ? zhCN.empty : reply.text)
      : reply.reason === "unmatched" ? zhCN.unmatched : zhCN.attention;
    await update(core.queueReply(job, text, clock.now()));
    return 0;
  }
  async function receive(m: NormalizedMessage, token: number, source: FeishuChannel) {
    if (!accepting || generation !== token) throw new UserFacingError("STOPPED");
    if (core.isSeen(store.get().seen, m.messageId)) return;
    const message = { ...m, text: core.stripMentions(m.text, m.mentions, source.botOpenId()) };
    let agent: string | undefined;
    await store.update(draft => {
      if (core.isSeen(draft.seen, m.messageId)) return;
      const route = core.route(message, draft.bindings);
      draft.seen = core.remember(draft.seen, m.messageId);
      if (route.kind !== "dispatch" || draft.jobs.some(j => j.id === m.messageId)) return;
      agent = route.agentId;
      if (draft.jobs.length === 200) {
        const completed = draft.jobs.findIndex(j => j.reply?.state === "sent" || j.reply?.state === "failed");
        if (completed >= 0) draft.jobs.splice(completed, 1);
      }
      draft.jobs.push(core.createJob(message, agent, clock.now()));
    });
    if (agent && token === generation) schedule(agent);
  }
  async function connect(): Promise<Port> {
    if (deps.connect) return deps.connect();
    const conn = await connectLocalDaemon(deps.home);
    return { ...createAgentPort(conn), close: conn.close };
  }
  async function startSession(token: number) {
    let failure: ErrorCode = "INTERNAL";
    try {
      await store.load();
      if (generation !== token) return;
      loaded = true;
      const cred = await readAppSecret(deps.root);
      if (generation !== token) return;
      if (!cred) { state = "not_configured"; return; }
      for (const job of core.resumable(store.get())) waitingAgents.add(job.agentId);
      failure = "PASEO_UNAVAILABLE";
      const connection = await connect();
      if (generation !== token) { await connection.close(); return; }
      port = connection;
      if (!await connection.receiptsSupported()) throw new UserFacingError(failure);
      if (generation !== token) return;
      failure = "FEISHU_UNAVAILABLE";
      const source = deps.channel ? deps.channel(cred) : new FeishuChannel(cred, createFeishuDeps(await loadLark()));
      if (generation !== token) return;
      channel = source;
      accepting = true;
      await source.start(m => receive(m, token, source));
      if (generation !== token) return;
      live = true;
      state = "running";
      for (const id of waitingAgents) schedule(id);
      waitingAgents.clear();
    } catch (error) {
      if (generation !== token) return;
      accepting = false;
      state = "error";
      code = error instanceof UserFacingError ? error.code : failure;
      logDiagnostic(code);
      const active = port;
      port = undefined;
      await active?.close();
    }
  }
  function start(): Promise<void> {
    if (stopping) return stopping.then(start);
    if (!startup) {
      loaded = false;
      state = "starting";
      code = null;
      startup = startSession(++generation);
    }
    return startup;
  }
  async function shutdown() {
    const closed = channel?.stop();
    if (!live) generation++;
    live = false;
    accepting = false;
    for (const timer of timers.values()) clock.clearTimeout(timer);
    timers.clear();
    // Allow the in-flight step to persist its result, then fence late completions.
    const active = port;
    const work = Promise.allSettled([closed, active?.close(), ...workers.values(), startup]).then(results => {
      if (results.some(result => result.status === "rejected")) logDiagnostic("INTERNAL", { operation: "stop" });
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([work, new Promise<void>(resolve => { timer = setTimeout(resolve, 1400); })]);
    } finally {
      clearTimeout(timer);
      generation++;
      workers.clear();
      retries.clear();
      waitingAgents.clear();
      channel = undefined;
      port = undefined;
      await store.drain();
      state = "stopped";
      code = null;
      startup = undefined;
    }
  }
  return { status, start, stop() {
    if (!stopping) stopping = shutdown().finally(() => { stopping = undefined; });
    return stopping;
  } };
}
