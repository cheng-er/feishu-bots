import { StateStore } from "./store/state-store.ts";
import { readAppSecret } from "./store/secret-store.ts";
import { createFeishuDeps, FeishuChannel } from "./channel/feishu/feishu-channel.ts";
import { loadLark } from "./channel/feishu/runtime-loader.ts";
import { wait, within, systemClock, type TimerClock } from "./paseo/deadline.ts";
import { connectLocalDaemon } from "./paseo/daemon.ts";
import { createAgentPort, isConnectionError, type AgentPort } from "./paseo/agents.ts";
import { isBlank } from "./core/text.ts";
import * as core from "./core/index.ts";
import type { MembershipEvent, NormalizedMessage } from "./core/types.ts";
import type { Job } from "../shared/state.ts";
import { type ErrorCode, UserFacingError } from "../shared/errors.ts";
import { zhCN } from "../shared/i18n/zh-CN.ts";
import { logDiagnostic } from "./diag/log.ts";

import { generatePairCode, hashPairCode } from "./pairing/code.ts";
import { createNotices } from "./pairing/notices.ts";
import type { Outcome } from "./core/pairing.ts";

type Port = AgentPort & { connected?(): boolean; close(): Promise<void> };
type Clock = TimerClock & { now(): string };
interface Dependencies {
  home: string; root: string; connect?: (signal: AbortSignal) => Promise<Port>;
  channel?: (cred: NonNullable<Awaited<ReturnType<typeof readAppSecret>>>) => FeishuChannel;
  clock?: Clock;
}

export function createRuntime(deps: Dependencies) {
  let store = new StateStore({ root: deps.root });
  const clock: Clock = deps.clock ?? { ...systemClock, now: () => new Date().toISOString() };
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
  let session = new AbortController();
  let lastConnectDiagnostic = -Infinity;
  function reportConnectionFailure() {
    const now = Date.parse(clock.now());
    if (now - lastConnectDiagnostic >= 300_000) {
      logDiagnostic("PASEO_UNAVAILABLE");
      lastConnectDiagnostic = now;
    }
  }
  const replyFailures = new Map<string, number>();
  const timers = new Map<string, unknown>();
  const workers = new Map<string, Promise<void>>();
  const retries = new Map<string, number>();

  function status(): RuntimeStatus {
    const data = loaded ? store.get() : null;
    const currentCode = state === "running" && port?.connected
      ? (port.connected() ? null : "PASEO_UNAVAILABLE") : code;
    return { state, code: currentCode, bindings: data?.bindings.length ?? 0, pendingJobs: data ? core.resumable(data).length : 0 };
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
      if (live && token === generation) {
        if (isConnectionError(error)) {
          code = "PASEO_UNAVAILABLE";
          reportConnectionFailure();
        } else logDiagnostic(error instanceof UserFacingError ? error.code : "INTERNAL");
      }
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
    const signal = session.signal;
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
      const snapshot = await agent.snapshot(job.agentId, signal);
      if (generation !== token || !live) return 0;
      code = null;
      if (!snapshot || snapshot.archived) {
        retries.delete(job.id);
        await update(core.queueReply(core.markDispatchFailed(job), zhCN.gone, clock.now()));
        return 0;
      }
      if (job.dispatch === "pending") {
        await update(core.markSending(job, await agent.tail(job.agentId, signal)));
        return 0;
      }
      const result = await agent.send(job.agentId, zhCN.inbound + "\n" + job.text, job.id, signal);
      if (generation !== token) return 0;
      if (result === "uncertain") return retry(false);
      retries.delete(job.id);
      await update(core.markSent(job));
      return 0;
    }
    if (!job.after) throw new UserFacingError("STORE_CORRUPT");
    if (agent.connected?.() === false) return retry(false);
    let reply: Awaited<ReturnType<AgentPort["finalReply"]>>;
    try {
      reply = await agent.finalReply(job.agentId, job.after, job.id, 1000, signal);
    } catch (error) {
      if (!live || generation !== token) return 0;
      if (agent.connected?.() === false || isConnectionError(error)) {
        code = "PASEO_UNAVAILABLE";
        return retry(false);
      }
      let unavailable = false;
      try {
        const snapshot = await agent.snapshot(job.agentId, signal);
        unavailable = !snapshot || snapshot.archived;
      } catch (error) {
        if (!live || generation !== token) return 0;
        if (agent.connected?.() === false || isConnectionError(error)) return retry(false);
      }
      if (!live || generation !== token) return 0;
      const failures = (replyFailures.get(job.id) ?? 0) + 1;
      if (!unavailable && failures < 10) {
        replyFailures.set(job.id, failures);
        return core.backoff(failures - 1);
      }
      await update(core.queueReply(job, unavailable ? zhCN.unavailable : zhCN.replyFailed, clock.now()));
      replyFailures.delete(job.id);
      retries.delete(job.id);
      return 0;
    }
    if (generation !== token) return 0;
    code = null;
    replyFailures.delete(job.id);
    if (reply.kind === "pending") return retry(true);
    retries.delete(job.id);
    const text = reply.kind === "reply" ? (isBlank(reply.text) ? zhCN.empty : reply.text)
      : reply.reason === "unmatched" ? zhCN.unmatched
      : reply.reason === "interrupted" ? zhCN.interrupted : zhCN.attention;
    await update(core.queueReply(job, text, clock.now()));
    return 0;
  }
  async function receive(m: NormalizedMessage, token: number, source: FeishuChannel) {
    if (!accepting || generation !== token) throw new UserFacingError("STOPPED");
    if (core.isSeen(store.get().seen, m.messageId)) return;
    const message = { ...m, text: core.stripMentions(m.text, m.mentions, source.botOpenId()) };
    const candidate = core.pairCandidate(message.text);
    const candidateHash = candidate === null ? null : hashPairCode(candidate);
    const wantsHint = core.wantsUnboundHint(message, source.botOpenId());
    let agent: string | undefined;
    let outcome: Outcome | undefined;
    let hint = false;
    await store.update(draft => {
      if (core.isSeen(draft.seen, m.messageId)) return;
      draft.seen = core.remember(draft.seen, m.messageId);
      const result = core.attemptPairing(draft, {
        chatId: message.chatId, senderOpenId: message.senderOpenId, senderType: message.senderType, candidateHash,
      }, clock.now());
      Object.assign(draft, result.state);
      outcome = result.outcome;
      if (outcome.kind !== "pass") {
        hint = wantsHint && !draft.bindings.some(b => b.chatId === message.chatId);
        return;
      }
      const route = core.route(message, draft.bindings);
      hint = wantsHint && route.kind === "ignore" && route.reason === "UNBOUND_CHAT";
      if (route.kind !== "dispatch" || draft.jobs.some(j => j.id === m.messageId)) return;
      // A locked owner passes P9 even for a live code. Keep that credential out of job text.
      if (candidateHash && draft.pairings.some(pair => pair.codeHash === candidateHash)) return;
      agent = route.agentId;
      if (draft.jobs.length === 200) {
        const completed = draft.jobs.findIndex(j => j.reply?.state === "sent" || j.reply?.state === "failed");
        if (completed >= 0) draft.jobs.splice(completed, 1);
      }
      draft.jobs.push(core.createJob(message, agent, clock.now()));
    });
    if (agent && token === generation) schedule(agent);
    if (outcome) announce(outcome, hint, message, token);
  }
  let notices: ReturnType<typeof createNotices> | undefined;
  function whenLive(token: number, action: (active: NonNullable<typeof notices>) => void) {
    const deliver = () => {
      if (live && generation === token && notices) action(notices);
    };
    // The socket can deliver an event before start() resolves.
    if (accepting && !live && generation === token) void startup?.then(deliver);
    else deliver();
  }
  function announce(outcome: Outcome, hint: boolean, message: NormalizedMessage, token: number) {
    const { chatId, messageId } = message;
    const key = "notice:" + messageId;
    whenLive(token, active => {
      if (outcome.kind === "paired") {
        active.notify(chatId, zhCN.pairSuccess, key);
        if (outcome.previous && outcome.previous.chatId !== chatId) {
          active.notify(outcome.previous.chatId, zhCN.pairMoved, key + ":moved");
        }
      } else if (outcome.kind === "pass") {
        if (hint) active.hint(chatId, "hint:" + messageId);
      } else {
        switch (outcome.reason) {
          case "CHAT_TAKEN": active.notify(chatId, zhCN.chatTaken, key); break;
          case "BINDING_LIMIT": active.notify(chatId, zhCN.bindingLimit, key); break;
          case "INVALID": if (hint) active.notify(chatId, zhCN.pairInvalid, key); break;
          case "LOCKED_NOW": if (hint) active.notify(chatId, zhCN.pairLocked, key); break;
          case "LOCKED": break;
        }
      }
    });
  }
  async function membership(event: MembershipEvent, token: number) {
    if (!accepting || generation !== token) throw new UserFacingError("STOPPED");
    const key = "event:" + event.eventId;
    if (key.length > 128) {
      logDiagnostic("FEISHU_REJECTED", { reason: "event_shape" });
      return;
    }
    let hint = false;
    await store.update(draft => {
      if (core.isSeen(draft.seen, key)) return;
      draft.seen = core.remember(draft.seen, key);
      if (event.kind === "bot_removed") Object.assign(draft, core.removeBinding(draft, event.chatId).state);
      else hint = !draft.bindings.some(binding => binding.chatId === event.chatId);
    });
    if (hint) whenLive(token, active => active.hint(event.chatId, "hint:" + key));
  }
  function requireLoaded() {
    if (!loaded || stopping || state === "stopped") throw new UserFacingError("STOPPED");
  }
  const pairing = {
    async create(agentId: string) {
      if (stopping) throw new UserFacingError("STOPPED");
      if (state !== "running" || !port) {
        throw new UserFacingError(state === "not_configured" ? "NOT_CONFIGURED" : code ?? "STOPPED");
      }
      if (port.connected?.() === false) throw new UserFacingError("PASEO_UNAVAILABLE");
      const signal = session.signal;
      const token = generation;
      let snapshot;
      try {
        snapshot = await port.snapshot(agentId, signal);
      } catch (error) {
        if (!live || generation !== token) throw new UserFacingError("STOPPED");
        if (isConnectionError(error)) throw new UserFacingError("PASEO_UNAVAILABLE");
        throw error;
      }
      if (!live || generation !== token) throw new UserFacingError("STOPPED");
      if (!snapshot || snapshot.archived) throw new UserFacingError("AGENT_GONE");
      let raw = "";
      const saved = await store.update(draft => {
        const now = clock.now();
        for (let attempt = 0; attempt < 5; attempt++) {
          raw = generatePairCode();
          try {
            Object.assign(draft, core.addPairing(draft, { agentId, codeHash: hashPairCode(raw) }, now));
            return;
          } catch (error) {
            if (!(error instanceof Error && error.message === "DUPLICATE_CODE")) throw error;
          }
        }
        throw new UserFacingError("INTERNAL");
      });
      return { pairCode: core.formatPairCode(raw), expiresAt: saved.pairings.find(p => p.agentId === agentId)!.expiresAt };
    },
    async cancel(agentId: string) {
      requireLoaded();
      let removed = false;
      await store.update(draft => {
        const result = core.cancelPairing(draft, agentId, clock.now());
        Object.assign(draft, result.state);
        removed = result.removed;
      });
      return { removed };
    },
    list() {
      requireLoaded();
      const data = store.get();
      return { bindings: data.bindings, pairings: core.pairingsView(data, clock.now()) };
    },
    async remove(chatId: string) {
      requireLoaded();
      let removed = false;
      await store.update(draft => {
        const result = core.removeBinding(draft, chatId);
        Object.assign(draft, result.state);
        removed = result.removed !== null;
      });
      return { removed };
    },
  };
  async function connect(signal: AbortSignal): Promise<Port> {
    if (deps.connect) return deps.connect(signal);
    const conn = await connectLocalDaemon(deps.home, { signal });
    return { ...createAgentPort(conn, { clock }), connected: conn.connected, close: conn.close };
  }
  async function connectWithRetry(signal: AbortSignal): Promise<Port> {
    let delay = 5000;
    for (;;) {
      signal.throwIfAborted();
      try {
        return await connect(signal);
      } catch {
        signal.throwIfAborted();
        code = "PASEO_UNAVAILABLE";
        reportConnectionFailure();
        await wait(delay, signal, clock);
        delay = Math.min(60_000, delay * 2);
      }
    }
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
      const connection = await connectWithRetry(session.signal);
      if (generation !== token) { await connection.close(); return; }
      port = connection;
      if (!await connection.receiptsSupported()) throw new UserFacingError(failure);
      if (generation !== token) return;
      failure = "FEISHU_UNAVAILABLE";
      const source = deps.channel ? deps.channel(cred) : new FeishuChannel(cred, createFeishuDeps(await loadLark()));
      if (generation !== token) return;
      channel = source;
      accepting = true;
      notices = createNotices(source, clock, () => live && token === generation);
      await source.start(m => receive(m, token, source), event => membership(event, token));
      if (generation !== token) return;
      live = true;
      state = "running";
      code = null;
      for (const id of waitingAgents) schedule(id);
      waitingAgents.clear();
    } catch (error) {
      if (generation !== token) return;
      accepting = false;
      code = error instanceof UserFacingError ? error.code : failure;
      if (code === "PASEO_UNAVAILABLE") reportConnectionFailure();
      else logDiagnostic(code);
      const active = port;
      port = undefined;
      try { await active?.close(); } catch {
        if (generation === token) logDiagnostic("INTERNAL", { operation: "port.close" });
      } finally {
        if (generation === token) state = "error";
      }
    }
  }
  function start(): Promise<void> {
    if (stopping) return stopping.then(start);
    if (!startup || state === "error") {
      if (session.signal.aborted) store = new StateStore({ root: deps.root });
      session = new AbortController();
      loaded = false;
      state = "starting";
      code = null;
      startup = startSession(++generation);
    }
    return startup;
  }
  async function shutdown() {
    // Leave headroom for timer resolution and synchronous cleanup under the host deadline.
    const deadline = performance.now() + 1700;
    async function settle(operation: Promise<unknown>, name: string, limit = Infinity) {
      try {
        await within(operation, Math.max(0, Math.min(limit, deadline - performance.now())));
      } catch {
        logDiagnostic("INTERNAL", { operation: name });
      }
    }
    const closed = channel?.stop();
    if (!live) {
      generation++;
      session.abort();
    }
    live = false;
    accepting = false;
    const pendingNotices = notices?.stop();
    notices = undefined;
    for (const timer of timers.values()) clock.clearTimeout(timer);
    timers.clear();
    await settle(Promise.resolve(closed), "channel.stop");
    await settle(Promise.all([...workers.values(), pendingNotices, startup]), "inflight", 1000);
    generation++;
    session.abort();
    await settle(Promise.resolve(port?.close()), "port.close");
    // Keep a short part of the total budget for revoking any rename still in flight.
    await settle(store.drain(), "store.drain", Math.max(0, deadline - performance.now() - 100));
    await settle(store.close(), "store.close");
    workers.clear();
    retries.clear();
    replyFailures.clear();
    waitingAgents.clear();
    channel = undefined;
    port = undefined;
    startup = undefined;
    state = "stopped";
    code = null;
  }
  return { status, pairing, start, stop() {
    if (!stopping) stopping = shutdown().finally(() => { stopping = undefined; });
    return stopping;
  } };
}

export type RuntimeStatus = {
  state: "stopped" | "not_configured" | "starting" | "running" | "error";
  code: ErrorCode | null; bindings: number; pendingJobs: number;
};
