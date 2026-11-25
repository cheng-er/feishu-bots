import type { CardView } from "../../shared/state.ts";
import type { CardkitResult } from "./types.ts";
import type { StatusCardTexts } from "./status-card.ts";
import { renderStatusLine } from "./status-card.ts";

export const SEQUENCE_MAX = 2147483647;
export const BODY_GAP_MS = 1000;
export const STREAM_RATE_LIMIT_MIN_MS = 5000;
export const STREAM_MAX_UNKNOWN = 3;
export const SEQUENCE_BUMP = 1000;
export const STREAM_OFF_MS = 3_600_000;

const ACTIVE_KINDS = new Set<CardView["kind"]>(["thinking", "tool", "writing", "waiting"]);

export type StreamMemory = {
  mode: "unknown" | "off" | "on";
  hasBody: boolean;
  body: string | null;
  bodyAt: string | null;
  mutedUntil: string | null;
  broken: boolean;
  unknowns: number;
  seq: number;
  bump: number;
};

export type StreamOp =
  | { kind: "none" }
  | { kind: "wait"; at: string }
  | { kind: "settings_off" }
  | { kind: "settings_on" }
  | { kind: "put"; body: string | null }
  | { kind: "content"; element: "st" | "body"; content: string };

function timestamp(iso: string): number {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) throw new Error("INVALID_TIME");
  return time;
}

function plus(iso: string, ms: number): string {
  return new Date(timestamp(iso) + ms).toISOString();
}

export function cardSequence(createdAt: string, now: string, last: number, bump: number): number | null {
  const created = timestamp(createdAt);
  const current = timestamp(now);
  const candidate = Math.max(last + 1, Math.floor(current - created) + bump + 1, 1);
  return candidate > SEQUENCE_MAX ? null : candidate;
}

export function newStreamMemory(fresh: boolean): StreamMemory {
  return { mode: fresh ? "off" : "unknown", hasBody: false, body: null, bodyAt: null,
    mutedUntil: null, broken: false, unknowns: 0, seq: 0, bump: 0 };
}

export function nextBodyOp(mem: StreamMemory, input: { body: string | null; view: CardView; now: string }): StreamOp {
  if (mem.broken) return { kind: "none" };
  if (!ACTIVE_KINDS.has(input.view.kind)) return { kind: "none" };
  if (input.body === null) return { kind: "none" };
  if (mem.hasBody && mem.body === input.body) return { kind: "none" };
  if (mem.mutedUntil !== null && timestamp(input.now) < timestamp(mem.mutedUntil)) {
    return { kind: "wait", at: mem.mutedUntil };
  }
  if (mem.bodyAt !== null && timestamp(input.now) < timestamp(mem.bodyAt) + BODY_GAP_MS) {
    return { kind: "wait", at: plus(mem.bodyAt, BODY_GAP_MS) };
  }
  if (mem.mode === "unknown") return { kind: "settings_off" };
  if (!mem.hasBody) {
    return mem.mode === "off" ? { kind: "put", body: input.body } : { kind: "settings_off" };
  }
  if (mem.mode === "off") return { kind: "settings_on" };
  return { kind: "content", element: "body", content: input.body };
}

export function statusOpFor(mem: StreamMemory, view: CardView, texts: StatusCardTexts, keepPreview = false): StreamOp {
  if (ACTIVE_KINDS.has(view.kind) && mem.mode === "on" && !mem.broken) {
    return { kind: "content", element: "st", content: renderStatusLine(view, texts) };
  }
  if (mem.mode !== "off") return { kind: "settings_off" };
  if (view.kind === "done") return { kind: "put", body: null };
  if (view.kind === "failed" && !keepPreview) return { kind: "put", body: null };
  return { kind: "put", body: mem.hasBody ? mem.body : null };
}

export function applyStreamOp(mem: StreamMemory, op: StreamOp, result: CardkitResult,
  input: { now: string; seq: number }): StreamMemory {
  if (op.kind === "none" || op.kind === "wait") throw new Error("ILLEGAL_OP");
  const now = timestamp(input.now);
  const next: StreamMemory = { ...mem, seq: Math.max(mem.seq, input.seq) };
  if (result.kind === "ok") {
    next.unknowns = 0;
    if (op.kind === "settings_off") {
      next.mode = "off";
    } else if (op.kind === "settings_on") {
      next.mode = "on";
    } else if (op.kind === "put") {
      next.hasBody = op.body !== null;
      next.body = op.body;
      if (op.body !== null) next.bodyAt = input.now;
    } else if (op.element === "body") {
      next.body = op.content;
      next.bodyAt = input.now;
    }
    return next;
  }
  if (result.kind === "rate_limited") {
    const raw = result.retryAfterMs ?? 0;
    const hint = Number.isFinite(raw) || raw === Infinity ? raw : 0;
    next.mutedUntil = new Date(now + Math.min(3_600_000, Math.max(hint, STREAM_RATE_LIMIT_MIN_MS))).toISOString();
    return next;
  }
  if (result.kind === "rejected") {
    if (result.code === "FEISHU_300317") {
      next.bump = mem.bump + SEQUENCE_BUMP;
      return next;
    }
    if ((result.code === "FEISHU_300309" || result.code === "FEISHU_200850") && op.kind === "content") {
      next.mode = "off";
      return next;
    }
    next.broken = true;
    if (op.kind === "settings_off") next.mode = "off";
    return next;
  }
  next.unknowns = mem.unknowns + 1;
  if (next.unknowns >= STREAM_MAX_UNKNOWN) {
    next.broken = true;
    if (op.kind === "settings_off") next.mode = "off";
  }
  return next;
}
