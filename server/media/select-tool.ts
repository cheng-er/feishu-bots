export function selectMediaTool<T>(input: { purpose: string; background: boolean | undefined; legacy: T | undefined; roles: readonly T[] }): T | undefined {
  if (input.purpose !== "interactive") return undefined;
  if (input.legacy && input.roles.length) return undefined;
  const candidates = input.background === false && input.legacy ? [input.legacy, ...input.roles] : input.roles;
  return candidates.length === 1 ? candidates[0] : undefined;
}
