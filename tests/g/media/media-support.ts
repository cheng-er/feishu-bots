import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { createFeishuDeps } from "../../../server/channel/feishu/feishu-channel.ts";
import { loadLark } from "../../../server/channel/feishu/runtime-loader.ts";
import type { HostUploadResult } from "../../../server/core/types.ts";
import type { GCapabilitiesV1 } from "../../../shared/g-common.ts";
import { FakeLarkHttp } from "../../fakes/fake-lark-http.ts";
import { FakePaseo } from "../../fakes/fake-paseo.ts";

export const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
export const TEXT = new Uint8Array(Buffer.from("plain text attachment", "utf8"));
export const imageKey = "img_fixture";
export const fileKey = "file_fixture";
export const appId = "cli_00000000000000a1";

export type ResourceFixture =
  | { kind: "bytes"; chunks: Uint8Array[]; contentType?: string; declaredSize?: number | null; hang?: boolean; breakAfter?: boolean }
  | { kind: "status"; status: number; body: unknown };

function wireUrl(wire: { url?: string }): string {
  return String(wire.url ?? "");
}

function response(body: unknown, status = 200, headers: Record<string, string> = {}, wire?: unknown) {
  return {
    data: typeof body === "string" ? body : JSON.stringify(body),
    headers,
    status,
    statusText: "",
    config: wire,
  };
}

export function mediaHttpError(body: unknown, status: number, wire: unknown = {}, headers: Record<string, string> = {}) {
  return Object.assign(Error("HTTP"), {
    config: wire,
    response: { data: body, headers, status, statusText: "", config: wire },
  });
}

function httpError(body: unknown, status: number, wire: unknown) {
  return mediaHttpError(body, status, wire);
}

function streamOf(chunks: Uint8Array[], options: { hang?: boolean; breakAfter?: boolean } = {}): Readable {
  if (options.hang) return new Readable({ read() {} });
  const buffers = chunks.map(chunk => Buffer.from(chunk));
  if (options.breakAfter) {
    let sent = false;
    return new Readable({
      read() {
        if (!sent) {
          sent = true;
          this.push(buffers[0] ?? Buffer.alloc(0));
          process.nextTick(() => this.destroy(new Error("stream_broken")));
          return;
        }
      },
    });
  }
  return Readable.from(buffers, { objectMode: false });
}

async function readWireBody(data: unknown): Promise<{ raw: Buffer; contentType?: string; boundary?: string }> {
  if (Buffer.isBuffer(data)) return { raw: data };
  if (data instanceof Uint8Array) return { raw: Buffer.from(data) };
  if (typeof data === "string") return { raw: Buffer.from(data, "utf8") };
  if (data && typeof data === "object") {
    const formLike = data as {
      getBuffer?: () => Buffer;
      getHeaders?: () => Record<string, string>;
      getBoundary?: () => string;
      on?: (event: string, callback: (...args: unknown[]) => void) => void;
    };
    if (typeof formLike.getBuffer === "function") {
      return {
        raw: formLike.getBuffer(), contentType: formLike.getHeaders?.()["content-type"], boundary: formLike.getBoundary?.(),
      };
    }
    if (data instanceof FormData) {
      const request = new Request("https://open.feishu.cn/upload", { method: "POST", body: data });
      return { raw: Buffer.from(await request.arrayBuffer()), contentType: request.headers.get("content-type") ?? undefined };
    }
    if (typeof formLike.on === "function") {
      const chunks: Buffer[] = [];
      await new Promise<void>((resolve, reject) => {
        formLike.on!("data", chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)));
        formLike.on!("end", () => resolve());
        formLike.on!("error", error => reject(error));
      });
      return { raw: Buffer.concat(chunks), contentType: formLike.getHeaders?.()["content-type"] };
    }
  }
  return { raw: Buffer.alloc(0) };
}

function parseMultipart(raw: Buffer, contentType: string | undefined, explicitBoundary?: string) {
  const match = contentType?.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  let boundary = explicitBoundary ?? match?.[1] ?? match?.[2];
  if (!boundary) {
    const crlf = raw.indexOf("\r\n");
    const firstLine = (crlf >= 0 ? raw.subarray(0, crlf) : raw).toString("latin1");
    if (firstLine.startsWith("--")) boundary = firstLine.slice(2);
  }
  if (!boundary) throw Error("Missing multipart boundary");
  const delimiter = Buffer.from("--" + boundary);
  const crlf = Buffer.from("\r\n");
  const headerSep = Buffer.from("\r\n\r\n");
  const fields: Record<string, string> = {};
  const files: Record<string, { filename: string; bytes: Uint8Array }> = {};
  let position = raw.indexOf(delimiter);
  while (position >= 0) {
    position += delimiter.length;
    if (raw.subarray(position, position + 2).equals(Buffer.from("--"))) break;
    if (raw.subarray(position, position + 2).equals(crlf)) position += 2;
    const next = raw.indexOf(delimiter, position);
    if (next < 0) break;
    let end = next;
    if (end >= 2 && raw.subarray(end - 2, end).equals(crlf)) end -= 2;
    const part = raw.subarray(position, end);
    const separator = part.indexOf(headerSep);
    if (separator >= 0) {
      const headers = part.subarray(0, separator).toString("utf8");
      const body = part.subarray(separator + headerSep.length);
      const name = headers.match(/content-disposition:[^\r\n]*?\bname="([^"]+)"/i)?.[1];
      const filename = headers.match(/content-disposition:[^\r\n]*?\bfilename="([^"]*)"/i)?.[1];
      if (name) {
        if (filename !== undefined || /content-type:/i.test(headers)) {
          files[name] = { filename: filename ?? "", bytes: new Uint8Array(body) };
        } else {
          fields[name] = body.toString("utf8");
        }
      }
    }
    position = next;
  }
  return { fields, files };
}

export type MediaMessage = {
  chatId: string;
  msgType: "image" | "file";
  content: Record<string, unknown>;
  uuid: string;
};

export class FakeMediaLarkHttp extends FakeLarkHttp {
  readonly resources = new Map<string, ResourceFixture>();
  readonly files: { fileType: string; fileName: string; bytes: Uint8Array }[] = [];
  readonly fileResults: unknown[] = [];
  readonly mediaMessages: MediaMessage[] = [];
  readonly mediaResults: unknown[] = [];
  readonly mediaRequests: { messageId: string; fileKey: string; type: string }[] = [];

  resource(messageId: string, key: string, type: "image" | "file", fixture: ResourceFixture) {
    this.resources.set(`${messageId}\u0000${key}\u0000${type}`, fixture);
  }

  async installMedia(t: TestContext) {
    const sdk = await loadLark();
    const http = sdk.defaultHttpInstance;
    const interceptor = http.interceptors.request.use(config => {
      const previous = config.adapter;
      config.adapter = (async wire => {
        const url = wireUrl(wire as { url?: string });
        const origin = "https://open.feishu.cn";
        if (url.startsWith(origin + "/")) {
          const path = url.slice(origin.length);
          const clean = path.split("?")[0];
          const method = String((wire as { method?: string }).method ?? "GET").toUpperCase();
          if (method === "GET" && /^\/open-apis\/im\/v1\/messages\/[^/]+\/resources\/[^/]+$/.test(clean)) {
            return this.#resourceResponse(wire, path);
          }
          if (method === "POST" && clean === "/open-apis/im/v1/files") {
            return await this.#fileResponse(wire);
          }
        }
        return (previous as (value: unknown) => unknown)(wire);
      }) as typeof config.adapter;
      return config;
    });
    t.after(() => http.interceptors.request.eject(interceptor));
    const deps = await super.install(t);
    const base = this.send;
    this.send = async req => {
      const type = req.data?.msg_type;
      if (type === "image" || type === "file") {
        const message: MediaMessage = {
          chatId: String(req.data.receive_id),
          msgType: type,
          content: JSON.parse(String(req.data.content)),
          uuid: String(req.data.uuid),
        };
        this.mediaMessages.push(message);
        const queued = this.mediaResults.shift();
        if (queued instanceof Error) throw queued;
        if (queued && typeof queued === "object" && "body" in queued) return queued;
        return queued ?? { body: { code: 0, data: { message_id: `om_media_${this.mediaMessages.length}` } } };
      }
      if (base) return base(req);
      const queued = this.sendResults.shift();
      if (queued instanceof Error) throw queued;
      return queued ?? { body: { code: 0, data: { message_id: `out_${this.sent.length}` } } };
    };
    return deps;
  }

  async #resourceResponse(wire: unknown, path: string) {
    const clean = path.split("?")[0];
    const url = new URL("https://open.feishu.cn" + path);
    const segments = clean.split("/");
    const messageId = decodeURIComponent(segments[5]);
    const key = decodeURIComponent(segments[7]);
    const params = (wire as { params?: Record<string, unknown> }).params ?? {};
    const type = String(params.type ?? url.searchParams.get("type") ?? "file");
    this.mediaRequests.push({ messageId, fileKey: key, type });
    const fixture = this.resources.get(`${messageId}\u0000${key}\u0000${type}`);
    if (!fixture) throw httpError({ code: 234003, msg: "resource not found" }, 404, wire);
    if (fixture.kind === "status") throw httpError(fixture.body, fixture.status, wire);
    const stream = streamOf(fixture.chunks, { hang: fixture.hang, breakAfter: fixture.breakAfter });
    const headers: Record<string, string> = { "content-type": fixture.contentType ?? (type === "image" ? "image/png" : "application/octet-stream") };
    const size = fixture.declaredSize === undefined
      ? fixture.chunks.reduce((total, chunk) => total + chunk.byteLength, 0)
      : fixture.declaredSize;
    if (size !== null) headers["content-length"] = String(size);
    return {
      data: stream,
      headers,
      status: 200,
      statusText: "",
      config: wire,
    };
  }

  async #fileResponse(wire: { data?: unknown; headers?: Record<string, unknown> }) {
    const { raw, contentType, boundary } = await readWireBody(wire.data);
    const headerType = String(wire.headers?.["Content-Type"] ?? wire.headers?.["content-type"] ?? "");
    const multipart = parseMultipart(raw, contentType ?? headerType, boundary);
    const file = multipart.files.file;
    this.files.push({
      fileType: multipart.fields.file_type ?? "",
      fileName: multipart.fields.file_name ?? "",
      bytes: file?.bytes ?? new Uint8Array(0),
    });
    const queued = this.fileResults.shift();
    if (queued instanceof Error) throw queued;
    const spec = queued && typeof queued === "object" && "body" in queued
      ? queued as { body: unknown; status?: number; headers?: Record<string, string> }
      : { body: queued ?? { code: 0, data: { file_key: `file_${this.files.length}` } } };
    return response(spec.body, spec.status ?? 200, spec.headers ?? {}, wire);
  }
}

export class MediaPaseo extends FakePaseo {
  cwd: string;
  readonly uploads: { fileName: string; mimeType: string; size: number; bytes: Uint8Array; requestId?: string }[] = [];
  readonly uploadResults: (HostUploadResult | Error)[] = [];
  readonly mediaSends: { id: string; text: string; key: string; attachments: { type?: string; id: string; size: number }[] }[] = [];
  readonly apiSends: { id: string; text: string; attachments: { type?: string; id: string; size: number }[] }[] = [];
  readonly agentCwds = new Map<string, string>();
  uploadGate?: Promise<void>;

  constructor(clock: ConstructorParameters<typeof FakePaseo>[0], cwd: string) {
    super(clock);
    this.cwd = cwd;
    const ref = this.api.agents.ref;
    (this.api.agents as { ref: (id: string) => unknown }).ref = (id: string) => {
      const handle = ref(id) as {
        refresh: () => Promise<unknown>;
        send: (text: string, options?: { attachments?: { type?: string; id: string; size: number }[] }) => Promise<void>;
      };
      const refresh = handle.refresh;
      handle.refresh = async () => {
        const result = (await refresh()) as { agent: { cwd?: string } } | null;
        if (result) result.agent.cwd = this.agentCwds.get(id) ?? this.cwd;
        return result;
      };
      const sendMessage = handle.send.bind(handle);
      handle.send = async (text, options) => {
        this.apiSends.push({ id, text, attachments: options?.attachments ?? [] });
        return sendMessage(text, options);
      };
      return handle;
    };
    const send = this.send;
    this.send = async (id, text, key, signal, attachments) => {
      this.mediaSends.push({
        id, text, key,
        attachments: (attachments ?? []).map(file => ({
          type: (file as { type?: string }).type ?? "uploaded_file", id: file.id, size: file.size,
        })),
      });
      return send(id, text, key, signal);
    };
  }

  agentInfo = async (id: string): Promise<{ archived: boolean; cwd: string | null } | null> => {
    return { archived: this.archivedAgents.has(id) || this.archived, cwd: this.agentCwds.get(id) ?? this.cwd };
  };

  submitted = async (id: string, after: { seq: number }, key: string): Promise<"found" | "absent" | "unknown"> => {
    const entries = (this.history.get(id) ?? []) as { seqStart: number; item: { type: string; messageId?: string; clientMessageId?: string } }[];
    return entries.some(entry => entry.seqStart > after.seq && entry.item.type === "user_message" &&
      (entry.item.messageId === key || entry.item.clientMessageId === key)) ? "found" : "absent";
  };

  uploadFile = async (input: { fileName: string; mimeType: string; bytes: Uint8Array; requestId?: string }): Promise<HostUploadResult> => {    this.uploads.push({ ...input, size: input.bytes.byteLength });
    if (this.uploadGate) await this.uploadGate;
    const queued = this.uploadResults.shift();
    if (queued instanceof Error) throw queued;
    if (queued) return queued;
    return {
      kind: "uploaded",
      file: {
        id: `uf_${this.uploads.length}`,
        fileName: input.fileName,
        mimeType: input.mimeType,
        size: input.bytes.byteLength,
        path: `/host/uploads/${input.fileName}`,
      },
    };
  };
}

export function declaration(agentId: string, chatId: string, boundAt: string): GCapabilitiesV1 {
  return {
    version: 1,
    appId,
    bindings: [{ bindingId: "question", agentId, chatId, boundAt }],
    roleSlots: [],
    capabilities: [
      { bindingId: "question", capability: "receive_media" },
      { bindingId: "question", capability: "send_file" },
    ],
    routes: [],
    producers: [],
  };
}

export async function installDeclaration(root: string, value: GCapabilitiesV1 | string) {
  await mkdir(join(root, "extensions"), { recursive: true });
  await writeFile(join(root, "extensions", "capabilities.v1.json"), typeof value === "string" ? value : JSON.stringify(value), "utf8");
}

export async function listMediaFiles(root: string): Promise<{ path: string; size: number }[]> {
  const media = join(root, "media");
  const out: { path: string; size: number }[] = [];
  for (const directory of await readdir(media, { withFileTypes: true }).catch(() => [])) {
    if (!directory.isDirectory()) continue;
    for (const name of await readdir(join(media, directory.name))) {
      const path = join(media, directory.name, name);
      const info = await stat(path).catch(() => null);
      if (info?.isFile()) out.push({ path, size: info.size });
    }
  }
  return out;
}

export async function tempHome(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "feishu-g1-"));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const root = join(home, "plugin-data", "feishu-bots");
  return { home, root };
}

export function assertPngInbound(sends: { attachments: { type?: string; size: number }[] }[], size: number) {
  assert.equal(sends.length >= 1, true);
  const attachments = sends.at(-1)!.attachments;
  assert.equal(attachments.length, 1);
  assert.equal(attachments[0].type, "uploaded_file");
  assert.equal(attachments[0].size, size);
}

export { createFeishuDeps };
