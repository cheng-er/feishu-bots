import type { BotCatalog } from '../../shared/bots.ts';
import type { Job, PluginState } from '../../shared/state.ts';
import { createHash } from 'node:crypto';
import { resumable } from '../core/jobs.ts';
import { UserFacingError } from '../core/errors.ts';
import { executeStop, type StopAgent, type StopResult } from '../commands/stop.ts';
import { systemClock } from '../paseo/deadline.ts';
import { ACTIVE_APPROVAL_STATES } from '../store/bot-catalog.ts';
import { clearPendingStop, savePendingStop, type PendingStop } from '../store/pending-stops.ts';
import type { StateStore } from '../store/state-store.ts';

type Target = NonNullable<BotCatalog['apps'][string]['target']>;
type Store = Pick<StateStore, 'get' | 'update'>;
export function roleBindingGeneration(state: PluginState, boundAt: string, chatId: string): string | null {
  const session = state.roleSessions?.find(item => item.chatId === chatId);
  if (!session) return boundAt;
  if (!session.active) return null;
  return createHash('sha256').update(JSON.stringify([boundAt, session.generation])).digest('hex').slice(0, 32);
}

export function roleInFlightTasks(state: PluginState, appId: string): string[] {
  const jobs = state.jobs.filter(job => job.appId === appId && !job.stoppedAt && !job.supersededBy &&
    (resumable({ ...state, jobs: [job] }).length > 0 || job.reply?.code === 'SEND_UNCERTAIN' ||
      (job.legacyResult !== undefined && !job.turnEnded)));
  const ids = new Set(jobs.map(job => job.id));
  for (const approval of state.approvals) if (approval.appId === appId && ACTIVE_APPROVAL_STATES.has(approval.state)) ids.add(approval.jobId);
  return [...ids].sort();
}

/** The queue is quiesced by the caller. Host cancellation is the same executeStop
 * protocol used by the user-facing stop command; intent is persisted before cancel. */
export async function stopRoleTasks(input: { root: string; appId: string; target: Target; store: Store;
  agent: StopAgent; tasks: string[]; pending?: PendingStop[]; stillCurrent(): boolean; signal?: AbortSignal }) {
  const { store, target, appId } = input;
  for (const id of input.tasks) {
    const job = store.get().jobs.find(row => row.id === id);
    if (!job || job.appId !== appId || job.agentId !== target.agentId || job.ownerOpenId !== target.ownerOpenId || !job.requestKey) {
      throw new Error('Cannot safely attribute in-flight task');
    }
    if (store.get().approvals.some(item => item.jobId === id && item.appId === appId && item.state === 'answering')) throw new Error('Approval outcome requires reconciliation');
    const generation = job.boundAt;
    if (!generation) throw new Error('In-flight task changed');
    const binding = { chatId: job.chatId, agentId: target.agentId, ownerOpenId: target.ownerOpenId, boundAt: target.boundAt };
    const current = () => {
      if (!input.stillCurrent()) return false;
      const state = store.get();
      return generation === roleBindingGeneration(state, target.boundAt, job.chatId) &&
        state.jobs.some(row => row.id === id && row.appId === appId && row.boundAt === generation && !row.stoppedAt);
    };
    const checkCurrent = () => {
      if (!current()) throw new UserFacingError('STOPPED');
    };
    if (!current()) throw new Error('In-flight task changed');
    if (job.dispatch === 'pending' && !job.sendStartedAt) {
      await store.update(draft => {
        checkCurrent();
        const row = draft.jobs.find(item => item.id === id);
        if (!row || row.dispatch !== 'pending' || row.sendStartedAt) throw new Error('In-flight task changed');
        row.stoppedAt = new Date().toISOString(); row.turnEnded = 'canceled';
      }, checkCurrent);
      continue;
    }
    if (job.reply?.code === 'SEND_UNCERTAIN' || !job.after) throw new Error('In-flight delivery requires reconciliation');
    let intent = false;
    let cancelIssued = false;
    const previousIntent = input.pending?.some(entry => entry.jobId === id);
    const prepare = async (_job: Job, turnId?: string): Promise<StopResult | null> => {
      if (!current()) return 'stopChanged';
      await savePendingStop(input.root, { jobId: id, binding, generation, turnId }, checkCurrent);
      intent = true;
      return null;
    };
    const agent: StopAgent = {
      stopSnapshot: (...args) => input.agent.stopSnapshot(...args),
      turnOf: (agentId, after, _messageId, signal) => input.agent.turnOf(agentId, after, job.requestKey!, signal),
      ...(input.agent.turnOrigin ? { turnOrigin: (agentId, after, _messageId, signal) => input.agent.turnOrigin!(agentId, after, job.requestKey!, signal) } : {}),
      cancelAgent: (...args) => {
        cancelIssued = true;
        return input.agent.cancelAgent(...args);
      },
    };
    try {
      const result = await executeStop({ binding, generation, jobs: [job], agent, clock: { ...systemClock, now: () => new Date().toISOString() }, signal: input.signal,
        stillCurrent: current, prepareCancel: prepare, onStopped: async () => {
          if (!intent) { const blocked = await prepare(job); if (blocked) return blocked; }
          await store.update(draft => {
            checkCurrent();
            const row = draft.jobs.find(item => item.id === id);
            if (!row || row.appId !== appId || row.boundAt !== job.boundAt || row.reply?.state === 'sent') throw new Error('In-flight task changed');
            row.stoppedAt = new Date().toISOString(); row.turnEnded = 'canceled';
            for (const approval of draft.approvals) if (approval.jobId === id && approval.appId === appId && ACTIVE_APPROVAL_STATES.has(approval.state)) approval.state = 'dropped';
          }, checkCurrent);
          await clearPendingStop(input.root, id);
          intent = false;
        },
      });
      if (result !== 'stopDone') throw new Error(`Stop did not complete: ${result}`);
      if (intent) throw new Error('Stop intent remains unresolved');
    } finally {
      // An older or issued intent still needs reconciliation.
      if (intent && !cancelIssued && !previousIntent) await clearPendingStop(input.root, id);
    }
  }
}
