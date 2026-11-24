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
    const prev = segment[key] ?? "";
    const delta = prev.length >= CUMULATIVE_MIN_CHARS && item.text.startsWith(prev)
      ? item.text.slice(prev.length)
      : item.text;
    segment[key] = prev + delta;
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

function tailWithin(text: string, maxBytes: number): string {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= maxBytes) return text;
  let start = bytes.length - maxBytes;
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start += 1;
  return new TextDecoder().decode(bytes.slice(start));
}

export function previewBody(text: string): string | null {
  if (text.trim() === "") return null;
  let body: string;
  if (new TextEncoder().encode(text).length <= PREVIEW_MAX_BYTES) {
    body = text;
  } else {
    let tail = tailWithin(text, PREVIEW_TAIL_BYTES);
    const newline = tail.indexOf("\n");
    if (newline !== -1 && tail.slice(newline + 1).trim() !== "") tail = tail.slice(newline + 1);
    const openAtCut = fenceAt(text, text.length - tail.length);
    body = "\u2026\n\n" + (openAtCut === null ? "" : openAtCut + "\n") + tail;
  }
  const open = fenceAtEnd(body);
  if (open !== null) body += (body.endsWith("\n") ? "" : "\n") + open;
  return body;
}
