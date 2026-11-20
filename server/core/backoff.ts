const delays = [1000, 3000, 5000, 10000, 30000];

// attempts is the number of retries already scheduled before this result.
export function backoff(attempts: number): number {
  return delays[Math.min(Math.max(0, attempts), delays.length - 1)];
}
