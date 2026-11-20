export class WriteChain {
  private tail: Promise<void> = Promise.resolve();

  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.tail.then(task);
    // The caller owns the result. The queue only waits for settlement.
    this.tail = result.then(() => {}, () => {});
    return result;
  }

  async drain(): Promise<void> {
    let pending: Promise<void>;
    do {
      pending = this.tail;
      await pending;
    } while (pending !== this.tail);
  }
}
