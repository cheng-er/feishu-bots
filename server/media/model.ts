// G1: platform limits, filename hygiene and image sniffing for inbound and
// outbound attachments. Pure data; the adapters do the I/O.

export const MEDIA_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
export const MEDIA_FILE_MAX_BYTES = 30 * 1024 * 1024;
export const MEDIA_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const MEDIA_DOWNLOAD_TIMEOUT_MS = 30_000;

export type MediaKind = "image" | "file";

export function mediaLimit(kind: MediaKind): number {
  return kind === "image" ? MEDIA_IMAGE_MAX_BYTES : MEDIA_FILE_MAX_BYTES;
}

const imageExtensions: Record<string, { ext: string; mime: string; matches: (bytes: Uint8Array) => boolean }> = {
  png: { ext: "png", mime: "image/png", matches: bytes => startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
  jpg: { ext: "jpg", mime: "image/jpeg", matches: bytes => startsWith(bytes, [0xff, 0xd8, 0xff]) },
  jpeg: { ext: "jpg", mime: "image/jpeg", matches: bytes => startsWith(bytes, [0xff, 0xd8, 0xff]) },
  gif: { ext: "gif", mime: "image/gif", matches: bytes => ascii(bytes, 0, 6) === "GIF87a" || ascii(bytes, 0, 6) === "GIF89a" },
  webp: {
    ext: "webp", mime: "image/webp",
    matches: bytes => ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP",
  },
  bmp: { ext: "bmp", mime: "image/bmp", matches: bytes => startsWith(bytes, [0x42, 0x4d]) },
  ico: { ext: "ico", mime: "image/x-icon", matches: bytes => startsWith(bytes, [0x00, 0x00, 0x01, 0x00]) },
  tif: { ext: "tif", mime: "image/tiff", matches: bytes => startsWith(bytes, [0x49, 0x49, 0x2a, 0x00]) || startsWith(bytes, [0x4d, 0x4d, 0x00, 0x2a]) },
  tiff: { ext: "tif", mime: "image/tiff", matches: bytes => startsWith(bytes, [0x49, 0x49, 0x2a, 0x00]) || startsWith(bytes, [0x4d, 0x4d, 0x00, 0x2a]) },
};

const mimeByExtension: Record<string, string> = {
  txt: "text/plain", md: "text/markdown", csv: "text/csv", json: "application/json", xml: "application/xml",
  pdf: "application/pdf", zip: "application/zip", gz: "application/gzip", tar: "application/x-tar",
  doc: "application/msword", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint", pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  mp3: "audio/mpeg", wav: "audio/wav", m4a: "audio/mp4", mp4: "video/mp4", mov: "video/quicktime",
};

function startsWith(bytes: Uint8Array, signature: number[]): boolean {
  if (bytes.length < signature.length) return false;
  return signature.every((value, index) => bytes[index] === value);
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  let text = "";
  for (let index = 0; index < length; index++) {
    const value = bytes[offset + index];
    if (value === undefined || value < 0x20 || value > 0x7e) return "";
    text += String.fromCharCode(value);
  }
  return text;
}

export function fileExtension(name: string | null): string {
  if (!name) return "";
  const base = name.replace(/\\/g, "/").split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot < 1 || dot === base.length - 1) return "";
  const extension = base.slice(dot + 1).toLowerCase();
  return /^[a-z0-9]{1,10}$/.test(extension) ? extension : "";
}

export function mediaKindForName(name: string): MediaKind {
  return imageExtensions[fileExtension(name)] ? "image" : "file";
}

export function mimeTypeForName(name: string): string {
  const extension = fileExtension(name);
  return imageExtensions[extension]?.mime ?? mimeByExtension[extension] ?? "application/octet-stream";
}

// Returns the canonical extension when the bytes are a supported image, else null.
export function sniffImageExtension(bytes: Uint8Array): string | null {
  for (const entry of Object.values(imageExtensions)) {
    if (entry.matches(bytes)) return entry.ext;
  }
  return null;
}

// The declared extension must agree with the sniffed image family.
export function imageBytesMatchName(name: string, bytes: Uint8Array): { ok: true; extension: string; mimeType: string } | { ok: false } {
  const extension = fileExtension(name);
  const declared = imageExtensions[extension];
  if (!declared || !declared.matches(bytes)) return { ok: false };
  return { ok: true, extension: declared.ext, mimeType: declared.mime };
}

// Inbound images have no trusted name; only the content decides the type.
export function inspectInboundImage(bytes: Uint8Array): { extension: string; mimeType: string } | null {
  const extension = sniffImageExtension(bytes);
  if (!extension) return null;
  const entry = Object.values(imageExtensions).find(value => value.ext === extension);
  return entry ? { extension: entry.ext, mimeType: entry.mime } : null;
}

export function safeUploadName(name: string | null, extension: string): string {
  const base = (name ?? "").replace(/\\/g, "/").split("/").pop() ?? "";
  const cleaned = base.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").replace(/^\.+/, "").trim();
  const stem = cleaned.includes(".") ? cleaned.slice(0, cleaned.lastIndexOf(".")) : cleaned;
  const safeStem = stem.replace(/[<>:"|?*]/g, "_").replace(/[. ]+$/g, "").slice(0, 200) || "attachment";
  return `${safeStem}.${extension}`;
}

const reservedNames = /^(?:CON|PRN|AUX|NUL|CLOCK\$|CONIN\$|CONOUT\$|COM[1-9]|LPT[1-9])$/;
const superscriptDigits: Record<string, string> = { "\u00b9": "1", "\u00b2": "2", "\u00b3": "3" };

function deviceBaseName(segment: string): string {
  const dot = segment.indexOf(".");
  const stem = (dot >= 0 ? segment.slice(0, dot) : segment).replace(/[ .]+$/g, "").toUpperCase();
  return stem.replace(/[\u00b9\u00b2\u00b3]/g, value => superscriptDigits[value] ?? value);
}

// G1: only relative paths with ordinary segments are accepted. ADS, device
// paths, Windows aliases and lone surrogates are refused before any filesystem call.
export function validateRelativePath(path: string): { ok: true; normalized: string } | { ok: false } {
  if (typeof path !== "string" || path.length === 0) return { ok: false };
  if (!path.isWellFormed()) return { ok: false };
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(path)) return { ok: false };
  if (/^[\\/]/.test(path) || /^[a-zA-Z]:/.test(path)) return { ok: false };
  if (path.startsWith("\\\\") || path.startsWith("//")) return { ok: false };
  const segments = path.split(/[\\/]/);
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") return { ok: false };
    if (segment.includes(":")) return { ok: false };
    if (/[. ]$/.test(segment)) return { ok: false };
    if (reservedNames.test(deviceBaseName(segment))) return { ok: false };
  }
  return { ok: true, normalized: segments.join("/") };
}
