import { AppIdSchema, AppSecretSchema } from "../shared/contracts.ts";
import type { ErrorCode } from "../shared/errors.ts";

export const states = {
  running: ["running", "statusSuccess"], starting: ["starting", "statusWarning"],
  not_configured: ["notConfigured", "foregroundMuted"], stopped: ["needsAttention", "statusWarning"],
  error: ["needsAttention", "statusDanger"],
} as const;

export const errorKey = (code: ErrorCode) => `err${code}` as const;
export function secondsLeft(expiresAt: string, now: number) {
  return Math.max(0, Math.ceil((Date.parse(expiresAt) - now) / 1000)) || 0;
}
export function countdown(seconds: number) {
  return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
}
export const shortId = (id: string) => id.length > 12 ? id.slice(0, 7) + "…" + id.slice(-4) : id;
export const agentName = (id: string, title?: string | null) => title?.trim() || shortId(id);
export function agentOptions(rows: readonly { agentId: string; title: string | null; cwd: string | null }[]) {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const name = agentName(row.agentId, row.title);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return rows.map(row => {
    const name = agentName(row.agentId, row.title);
    const folder = row.cwd?.split(/[\\/]/).filter(Boolean).at(-1);
    return { key: row.agentId, title: counts.get(name)! > 1 ? name + " · " + (folder || shortId(row.agentId)) : name };
  });
}
export const newestFirst = <Row extends { boundAt: string }>(rows: readonly Row[]) =>
  [...rows].sort((left, right) => Date.parse(right.boundAt) - Date.parse(left.boundAt));
export function bindingTime(timestamp: string, locale: string, timeZone?: string) {
  return new Intl.DateTimeFormat(locale, {timeZone, year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit"}).format(new Date(timestamp));
}
function luminance(hex: string) {
  const linear = (offset: number) => {
    const srgb = parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(1) + 0.7152 * linear(3) + 0.0722 * linear(5);
}
export function destructiveText(colors: {statusDanger: string; accentForeground: string; surface0: string; foreground: string}) {
  const background = luminance(colors.statusDanger);
  const contrast = (color: string) => {
    const text = luminance(color);
    return (Math.max(background, text) + 0.05) / (Math.min(background, text) + 0.05);
  };
  return [colors.accentForeground, colors.surface0, colors.foreground]
    .reduce((best, color) => contrast(color) > contrast(best) ? color : best);
}
export function pairingHint(connected: boolean, configured: boolean) {
  if (connected) return null;
  return configured ? "pairWhenConnected" : "connectFirst";
}
export const canPair = (agentId: string, busy: boolean, remaining: number) => !!agentId && !busy && remaining === 0;
export function credentialInput(appId: string, secret: string, savedId?: string | null) {
  if (!AppIdSchema.safeParse(appId).success) return null;
  if (!secret) return appId === savedId ? { appId } : null;
  return AppSecretSchema.safeParse(secret).success ? { appId, appSecret: secret } : null;
}
