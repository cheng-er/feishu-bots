const delays = [1000, 3000, 5000, 10000, 30000];

// attempts is the number of retries already scheduled before this result.
export function backoff(attempts: number): number {
  const index = attempts > 0 ? Math.floor(attempts) : 0;
  return delays[Math.min(index, delays.length - 1)];
}
