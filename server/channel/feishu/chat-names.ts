import type { TimerClock } from "../../paseo/deadline.ts";
import type { FeishuChannel } from "./feishu-channel.ts";

export function chatNames(source: FeishuChannel, clock: TimerClock & { now(): string }) {
  const cache = new Map<string, { name: string | null; expires: number }>();
  const pending = new Map<string, Promise<void>>();
  const queue = new Map<string, () => void>();
  const stopped = new AbortController();
  let active = 0;
  function pump() {
    while (!stopped.signal.aborted && active < 3 && queue.size) {
      const [id, done] = queue.entries().next().value!;
      queue.delete(id);
      active++;
      void source.chatName(id).then(
        name => ({ name, ttl: 600_000 }),
        () => ({ name: null, ttl: 60_000 }),
      ).then(({ name, ttl }) => {
        if (!stopped.signal.aborted) cache.set(id, { name, expires: Date.parse(clock.now()) + ttl });
        pending.delete(id);
        active--;
        done();
        pump();
      });
    }
  }
  return {
    async lookup(ids: string[]) {
      const now = Date.parse(clock.now());
      for (const [id, row] of cache) if (row.expires <= now) cache.delete(id);
      for (const id of ids) {
        if (cache.has(id) || pending.has(id)) continue;
        pending.set(id, new Promise(resolve => queue.set(id, resolve)));
      }
      pump();
      const work = ids.flatMap(id => pending.get(id) ?? []);
      if (work.length) {
        let timer: unknown;
        let finish!: () => void;
        try {
          const cutoff = new Promise<void>(resolve => {
            finish = resolve;
            stopped.signal.addEventListener("abort", finish, { once: true });
            timer = clock.setTimeout(finish, 2000);
          });
          await Promise.race([Promise.all(work), cutoff]);
        } finally {
          clock.clearTimeout(timer);
          stopped.signal.removeEventListener("abort", finish);
        }
      }
      return ids.map(id => cache.get(id)?.name ?? null);
    },
    stop() {
      stopped.abort();
      for (const done of queue.values()) done();
      queue.clear();
      cache.clear();
    },
  };
}
