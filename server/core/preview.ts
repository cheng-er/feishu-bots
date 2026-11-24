import type { TurnItem } from "./types.ts";

export const PREVIEW_MAX_BYTES = 12000;
export const PREVIEW_TAIL_BYTES = 8000;
export const CUMULATIVE_MIN_CHARS = 16;

export type PreviewAcc = { text: string; segment: Record<string, string>; newSegment: boolean };

export function newPreview(): PreviewAcc {
  return { text: "", segment: {}, newSegment: false };
}

export function addTurnItems(acc: PreviewAcc, items: TurnItem[]): PreviewAcc {
  let text = acc.text;
  let segment: Record<string, string> = { ...acc.segment };
  let newSegment = acc.newSegment;
  for (const item of items) {
    if (item.kind === "break") {
      if (text !== "") newSegment = true;
      continue;
    }
    if (item.text === "") continue;
    if (newSegment) {
      segment = {};
      newSegment = false;
      if (text.endsWith("\n\n")) {
        // Already separated.
      } else if (text.endsWith("\n")) {
        text += "\n";
      } else {
        text += "\n\n";
      }
    }
    const key = item.messageId ?? "";
    const prev = Object.hasOwn(segment, key) ? segment[key] : "";
    const delta = prev.length >= CUMULATIVE_MIN_CHARS && item.text.startsWith(prev)
      ? item.text.slice(prev.length)
      : item.text;
    Object.defineProperty(segment, key, { value: prev + delta, enumerable: true, configurable: true, writable: true });
    text += delta;
  }
  return { text, segment, newSegment };
}

function splitLines(text: string): string[] {
  const lines: string[] = [];
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === "\n") {
      lines.push(text.slice(start, index + 1));
      start = index + 1;
    }
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

function nextFence(state: string | null, line: string): string | null {
  const bare = line.replace(/\r?\n$/, "");
  const match = /^ {0,3}(`{3,}|~{3,})/.exec(bare);
  if (state === null) return match === null ? null : match[1];
  if (match === null) return state;
  const run = match[1];
  if (run[0] !== state[0] || run.length < state.length) return state;
  if (bare.slice(match[0].length).trim() !== "") return state;
  return null;
}

function fenceAtEnd(text: string): string | null {
  let run: string | null = null;
  for (const line of splitLines(text)) run = nextFence(run, line);
  return run;
}

function fenceAt(text: string, end: number): string | null {
  let run: string | null = null;
  for (const line of splitLines(text.slice(0, end))) run = nextFence(run, line);
  return run;
}

function unitLength(text: string, end: number): { start: number; bytes: number } {
  const code = text.charCodeAt(end - 1);
  if (code >= 0xdc00 && code <= 0xdfff && end >= 2) {
    const high = text.charCodeAt(end - 2);
    if (high >= 0xd800 && high <= 0xdbff) return { start: end - 2, bytes: 4 };
    return { start: end - 1, bytes: 3 };
  }
  if (code < 0x80) return { start: end - 1, bytes: 1 };
  if (code < 0x800) return { start: end - 1, bytes: 2 };
  return { start: end - 1, bytes: 3 };
}

function tailWithin(text: string, maxBytes: number): string {
  let end = text.length;
  let bytes = 0;
  while (end > 0) {
    const unit = unitLength(text, end);
    if (bytes + unit.bytes > maxBytes) break;
    bytes += unit.bytes;
    end = unit.start;
  }
  return text.slice(end);
}

function tailOf(text: string): string {
  let tail = tailWithin(text, PREVIEW_TAIL_BYTES);
  const newline = tail.indexOf("\n");
  if (newline !== -1 && tail.slice(newline + 1).trim() !== "") tail = tail.slice(newline + 1);
  return tail;
}

function assemble(text: string, tail: string): string {
  const openAtCut = fenceAt(text, text.length - tail.length);
  return "\u2026\n\n" + (openAtCut === null ? "" : openAtCut + "\n") + tail;
}

function closeFences(body: string): string {
  const open = fenceAtEnd(body);
  return open === null ? body : body + (body.endsWith("\n") ? "" : "\n") + open;
}

export function previewBody(text: string): string | null {
  if (text.trim() === "") return null;
  const originalBytes = new TextEncoder().encode(text).length;
  let tail: string | null = null;
  let body: string;
  if (originalBytes <= PREVIEW_MAX_BYTES) {
    body = closeFences(text);
  } else {
    tail = tailOf(text);
    body = closeFences(assemble(text, tail));
  }
  if (new TextEncoder().encode(body).length <= PREVIEW_MAX_BYTES) return body;
  if (originalBytes <= PREVIEW_MAX_BYTES) {
    tail = tailOf(text);
    body = closeFences(assemble(text, tail));
    if (new TextEncoder().encode(body).length <= PREVIEW_MAX_BYTES) return body;
  }
  return "\u2026\n\n" + (tail === null ? tailOf(text) : tail);
}
