export class FakeClock {
  private time = Date.UTC(2026, 0, 1);
  private next = 0;
  private tasks = new Map<number, { at: number; fn: () => void }>();
  now = () => new Date(this.time).toISOString();
  setTimeout = (fn: () => void, ms: number) => {
    const handle = ++this.next;
    this.tasks.set(handle, { at: this.time + ms, fn });
    return handle;
  };
  clearTimeout = (handle: unknown) => { this.tasks.delete(handle as number); };
  get pending() { return this.tasks.size; }
  hasTimerAt(at: number) {
    for (const task of this.tasks.values()) {
      if (task.at === at) return true;
    }
    return false;
  }
  advance(ms: number) {
    const end = this.time + ms;
    while (true) {
      const first = [...this.tasks].sort((a, b) => a[1].at - b[1].at)[0];
      if (!first || first[1].at > end) break;
      this.time = first[1].at;
      this.tasks.delete(first[0]);
      first[1].fn();
    }
    this.time = end;
  }
}
