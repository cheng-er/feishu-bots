import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { createFeishuDeps } from "../../server/channel/feishu/feishu-channel.ts";
import { loadLark } from "../../server/channel/feishu/runtime-loader.ts";
import { FakeLark, type CardkitOp } from "./fake-lark.ts";

export type MultipartData = { fields: Record<string, string>; files: Record<string, { filename: string; bytes: Uint8Array }> };
export type WireRequest = {
  method?: string;
  path: string;
  data: Record<string, string>;
  rawBody?: Buffer;
  multipart?: MultipartData;
  signal: AbortSignal;
  params?: Record<string, unknown>;
  body?: unknown;
  timeout?: number;
};
export type FakeHttpResponse = { body: unknown; status?: number; headers?: Record<string, string> };

function toResponse(entry: unknown): FakeHttpResponse {
  if (entry instanceof Error) throw entry;
  if (typeof entry === "object" && entry !== null && "body" in entry) return entry as FakeHttpResponse;
  return { body: entry };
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
      on?: (event: string, cb: (...args: unknown[]) => void) => void;
    };
    if (typeof formLike.getBuffer === "function") {
      return {
        raw: formLike.getBuffer(),
        contentType: formLike.getHeaders?.()["content-type"],
        boundary: formLike.getBoundary?.(),
      };
    }
    if (data instanceof FormData) {
      const req = new Request("https://open.feishu.cn/upload", { method: "POST", body: data });
      return { raw: Buffer.from(await req.arrayBuffer()), contentType: req.headers.get("content-type") ?? undefined };
    }
    if (typeof formLike.on === "function") {
      const chunks: Buffer[] = [];
      await new Promise<void>((resolve, reject) => {
        formLike.on!("data", chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)));
        formLike.on!("end", () => resolve());
        formLike.on!("error", err => reject(err));
      });
      return { raw: Buffer.concat(chunks), contentType: formLike.getHeaders?.()["content-type"] };
    }
  }
  return { raw: Buffer.alloc(0) };
}

function parseMultipart(raw: Buffer, contentType: string | undefined, explicitBoundary?: string): MultipartData {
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

  let pos = raw.indexOf(delimiter);
  while (pos >= 0) {
    pos += delimiter.length;
    if (raw.subarray(pos, pos + 2).equals(Buffer.from("--"))) break;
    if (raw.subarray(pos, pos + 2).equals(crlf)) pos += 2;
    const next = raw.indexOf(delimiter, pos);
    if (next < 0) break;
    let partEnd = next;
    if (partEnd >= 2 && raw.subarray(partEnd - 2, partEnd).equals(crlf)) partEnd -= 2;
    const part = raw.subarray(pos, partEnd);
    const sep = part.indexOf(headerSep);
    if (sep >= 0) {
      const headersText = part.subarray(0, sep).toString("utf8");
      const bodyBytes = part.subarray(sep + headerSep.length);
      const nameMatch = headersText.match(/content-disposition:[^\r\n]*?\bname="([^"]+)"/i);
      const fileMatch = headersText.match(/content-disposition:[^\r\n]*?\bfilename="([^"]*)"/i);
      const fieldName = nameMatch?.[1];
      if (fieldName) {
        if (fileMatch || /content-type:/i.test(headersText)) {
          files[fieldName] = { filename: fileMatch?.[1] ?? "", bytes: new Uint8Array(bodyBytes) };
        } else {
          fields[fieldName] = bodyBytes.toString("utf8");
        }
      }
    }
    pos = next;
  }
  return { fields, files };
}

function cardkitRoute(method: string, path: string): { op: CardkitOp; cardId: string | null; elementId: string | null } | null {
  const clean = path.split("?")[0];
  if (method === "POST" && clean === "/open-apis/cardkit/v1/cards") {
    return { op: "create", cardId: null, elementId: null };
  }
  const prefix = "/open-apis/cardkit/v1/cards/";
  if (!clean.startsWith(prefix)) return null;
  const segments = clean.slice(prefix.length).split("/");
  if (method === "PUT" && segments.length === 1 && segments[0]) {
    return { op: "update", cardId: segments[0], elementId: null };
  }
  if (method === "PATCH" && segments.length === 2 && segments[0] && segments[1] === "settings") {
    return { op: "settings", cardId: segments[0], elementId: null };
  }
  if (method === "PUT" && segments.length === 4 && segments[0] && segments[1] === "elements" && segments[2] && segments[3] === "content") {
    return { op: "content", cardId: segments[0], elementId: segments[2] };
  }
  return null;
}

export class FakeLarkHttp extends FakeLark {
  readonly requests: WireRequest[] = [];
  readonly clients: object[] = [];
  readonly #messageChats = new Map<string, string>();
  token: (req: WireRequest) => FakeHttpResponse | Promise<FakeHttpResponse> =
    () => ({ body: { code: 0, tenant_access_token: "fake-token", expire: 7200 } });
  info: () => FakeHttpResponse | Promise<FakeHttpResponse> = () => ({ body: { code: 0, bot: { open_id: "bot", app_name: "Test bot" } } });
  chat: (req: WireRequest) => FakeHttpResponse | Promise<FakeHttpResponse> = req => ({ body: { code: 0, data: { name: req.path.split("/").pop() } } });
  send?: (req: WireRequest) => FakeHttpResponse | Promise<FakeHttpResponse>;
  reply?: (req: WireRequest, messageId: string) => FakeHttpResponse | Promise<FakeHttpResponse>;
  pushFollowUp?: (req: WireRequest, messageId: string) => FakeHttpResponse | Promise<FakeHttpResponse>;
  patch?: (req: WireRequest, messageId: string) => FakeHttpResponse | Promise<FakeHttpResponse>;
  upload?: (req: WireRequest, multipart: MultipartData) => FakeHttpResponse | Promise<FakeHttpResponse>;
  cardkit?: (req: WireRequest, op: CardkitOp, ids: { cardId: string | null; elementId: string | null }) => FakeHttpResponse | Promise<FakeHttpResponse>;
  createChat?: (req: WireRequest) => FakeHttpResponse | Promise<FakeHttpResponse>;
  chatMembers?: (req: WireRequest, chatId: string) => FakeHttpResponse | Promise<FakeHttpResponse>;

  override async invoke(rawEvent: Parameters<FakeLark["invoke"]>[0]): Promise<unknown> {
    const msg = (rawEvent as { event?: { message?: { message_id?: unknown; chat_id?: unknown } } })?.event?.message;
    if (typeof msg?.message_id === "string" && typeof msg?.chat_id === "string") {
      this.#messageChats.set(msg.message_id, msg.chat_id);
    }
    return super.invoke(rawEvent);
  }

  async install(t: TestContext, timeoutMs?: number, options?: { synchronous?: boolean }) {
    const sdk = await loadLark();
    const http = sdk.defaultHttpInstance;
    // Install below Axios serialization and above the network. The SDK's own
    // response interceptor, token manager and generated methods all run.
    const interceptor = http.interceptors.request.use(config => {
      config.adapter = async wire => {
        const origin = "https://open.feishu.cn";
        if (!wire.url?.startsWith(origin + "/")) throw Error("Unexpected SDK origin");
        const path = wire.url.slice(origin.length);
        const cleanPath = path.split("?")[0];
        const method = (wire.method ?? "GET").toUpperCase();
        const signal = wire.signal as AbortSignal;
        const cardkit = cardkitRoute(method, path);
        const parsedUrl = new URL(wire.url);
        const mergedParams: Record<string, unknown> = {};
        for (const [k, v] of parsedUrl.searchParams.entries()) mergedParams[k] = v;
        if (wire.params && typeof wire.params === "object") {
          for (const [k, v] of Object.entries(wire.params as Record<string, unknown>)) {
            if (v !== undefined) mergedParams[k] = v;
          }
        }
        const timeout = typeof wire.timeout === "number" ? wire.timeout : undefined;
        if (!path.endsWith("/tenant_access_token/internal")) {
          assert.equal(wire.headers.Authorization, "Bearer fake-token");
        }

        const isUpload = method === "POST" && path === "/open-apis/im/v1/images";
        let req: WireRequest;
        if (isUpload) {
          const { raw, contentType, boundary } = await readWireBody(wire.data);
          const headerType = String(wire.headers?.["Content-Type"] ?? wire.headers?.["content-type"] ?? "");
          const multipart = parseMultipart(raw, contentType ?? headerType, boundary);
          req = { method, path, data: multipart.fields, rawBody: raw, multipart, signal, params: mergedParams, timeout };
        } else {
          const text = typeof wire.data === "string" ? wire.data : "";
          const parsedBody = text ? JSON.parse(text) : {};
          req = { method, path, data: parsedBody, body: parsedBody, signal, params: mergedParams, timeout };
        }
        this.requests.push(req);

        let result: FakeHttpResponse;
        if (cardkit) {
          this.cardkitCalls.push({ op: cardkit.op, cardId: cardkit.cardId, elementId: cardkit.elementId, body: req.data });
          if (this.cardkit) {
            result = await this.cardkit(req, cardkit.op, { cardId: cardkit.cardId, elementId: cardkit.elementId });
          } else if (this.cardkitResults.length) {
            result = toResponse(this.cardkitResults.shift());
          } else if (cardkit.op === "create") {
            const created = this.cardkitCalls.filter(call => call.op === "create").length;
            result = { body: { code: 0, data: { card_id: `card_${created}` } } };
          } else {
            result = { body: { code: 0, data: {} } };
          }
        } else if (path.endsWith("/tenant_access_token/internal")) {
          result = await this.token(req);
        } else if (path.endsWith("/bot/v3/info")) {
          result = await this.info();
        } else if (method === "POST" && cleanPath === "/open-apis/im/v1/chats") {
          this.createdChats.push({
            params: mergedParams,
            data: (req.body ?? {}) as Record<string, unknown>,
          });
          result = this.createChat
            ? await this.createChat(req)
            : this.createChatResults.length
            ? toResponse(this.createChatResults.shift())
            : { body: { code: 0, data: { chat_id: `oc_created_${this.createdChats.length}`, external: false } } };
        } else if (method === "GET" && /^\/open-apis\/im\/v1\/chats\/[^/]+\/members$/.test(cleanPath)) {
          const chatId = decodeURIComponent(cleanPath.slice("/open-apis/im/v1/chats/".length, -"/members".length));
          this.memberLookups.push({ chatId, params: mergedParams });
          result = this.chatMembers
            ? await this.chatMembers(req, chatId)
            : this.memberResults.length
            ? toResponse(this.memberResults.shift())
            : { body: { code: 0, data: { items: [], has_more: false } } };
        } else if (path.includes("/im/v1/chats/")) {
          result = await this.chat(req);
        } else if (isUpload) {
          const imageFile = req.multipart?.files.image;
          this.uploaded.push({
            imageType: req.multipart?.fields.image_type ?? "",
            bytes: imageFile?.bytes ?? new Uint8Array(0),
            filename: imageFile?.filename ?? "",
          });
          result = this.upload
            ? await this.upload(req, req.multipart!)
            : this.uploadResults.length
            ? toResponse(this.uploadResults.shift())
            : { body: { code: 0, data: { image_key: `img_${this.uploaded.length}` } } };
        } else if (method === "PATCH" && path.startsWith("/open-apis/im/v1/messages/")) {
          const messageId = path.slice("/open-apis/im/v1/messages/".length).split("?")[0];
          this.patched.push({ messageId, card: JSON.parse(req.data.content) });
          result = this.patch
            ? await this.patch(req, messageId)
            : this.patchResults.length
            ? toResponse(this.patchResults.shift())
            : { body: { code: 0 } };
        } else if (method === "POST" && /^\/open-apis\/im\/v1\/messages\/[^/]+\/reply$/.test(cleanPath)) {
          const messageId = decodeURIComponent(cleanPath.slice("/open-apis/im/v1/messages/".length, -"/reply".length));
          const chatId = this.#messageChats.get(messageId) ?? messageId;
          this.sent.push({ chatId, uuid: req.data.uuid, card: JSON.parse(req.data.content) });
          result = this.reply
            ? await this.reply(req, messageId)
            : this.send
            ? await this.send(req)
            : this.sendResults.length
            ? toResponse(this.sendResults.shift())
            : { body: { code: 0, data: { message_id: `out_${this.sent.length}`, thread_id: `omt_${messageId}` } } };
        } else if (method === "POST" && /^\/open-apis\/im\/v1\/messages\/[^/]+\/push_follow_up$/.test(cleanPath)) {
          const messageId = decodeURIComponent(cleanPath.slice("/open-apis/im/v1/messages/".length, -"/push_follow_up".length));
          result = this.pushFollowUp
            ? await this.pushFollowUp(req, messageId)
            : { body: { code: 0, msg: "success", data: {} } };
        } else if (path.endsWith("/im/v1/messages")) {
          this.sent.push({ chatId: req.data.receive_id, uuid: req.data.uuid, card: JSON.parse(req.data.content) });
          result = this.send
            ? await this.send(req)
            : this.sendResults.length
            ? toResponse(this.sendResults.shift())
            : { body: { code: 0, data: { message_id: `out_${this.sent.length}` } } };
        } else {
          throw Error("Unexpected SDK request");
        }

        const data = result.body === undefined
          ? undefined
          : typeof result.body === "string"
          ? result.body
          : JSON.stringify(result.body);
        const response = { data, headers: result.headers ?? {}, statusText: "", status: result.status ?? 200, config: wire };
        if (response.status >= 400) throw Object.assign(Error("HTTP"), { config: wire, response });
        return response;
      };
      return config;
    }, undefined, options?.synchronous ? { synchronous: true } : undefined);
    t.after(() => http.interceptors.request.eject(interceptor));
    const real = createFeishuDeps(sdk, timeoutMs);
    return {
      ...this.deps,
      supportsStopGuard: true,
      createClient: (...args: Parameters<typeof real.createClient>) => {
        const client = real.createClient(...args);
        this.clients.push(client);
        return client;
      },
      createStatusClient: (cred, signal) => real.createStatusClient!(cred, signal),
    };
  }
}
