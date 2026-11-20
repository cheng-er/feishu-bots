export function isSeen(seen: string[], id: string): boolean {
  return seen.includes(id);
}

export function remember(seen: string[], id: string, cap = 1000): string[] {
  if (id === "") return seen.slice();
  const ids = isSeen(seen, id) ? seen : [...seen, id];
  return ids.slice(Math.max(0, ids.length - cap));
}
