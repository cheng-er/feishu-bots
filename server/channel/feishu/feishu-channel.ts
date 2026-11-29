import type {
  CardAction,
  CardActionResponse,
  CardkitResult,
  ChatHasMemberResult,
  CreateChatInput,
  CreateChatResult,
  EntityResult,
  F7ChannelPort,
  GroupCreatePort,
  GroupRequestError,
  MediaChannelPort,
  MediaResourceOpen,
  MediaUploadResult,
  MembershipEvent,
  NormalizedMessage,
  ReplyThreadTarget,
  SendResult,
} from "../../core/types.ts";
import type { ErrorCode } from "../../../shared/errors.ts";
import { G_CARD_PIN_PAGE_LIMIT } from "../../../shared/g-cards.ts";
import type { Binding, Job } from "../../../shared/state.ts";
import { UserFacingError } from "../../core/errors.ts";
import { applyCardResult, cardUuid } from "../../core/jobs.ts";
import { decorateReplyCard, decorateReplyCards, formatReplyFileName, replyCards } from "../../core/render.ts";
import { logDiagnostic } from "../../diag/log.ts";
import type { messages } from "../../i18n.ts";
import type { MediaCapabilitySource } from "../../media/capabilities.ts";
import { MEDIA_FILE_MAX_BYTES } from "../../media/model.ts";
import { isReplyCodeFoldingEnabled, shouldFallbackCodeFold, tripReplyCodeFoldFallback } from "./follow-up.ts";
import { recordThreadFallback } from "./thread-reply.ts";
import type { GCardPinList } from "../../extensions/port.ts";
import { cardActionHandler } from "./card-action.ts";
import { readF8Origin, validateF8Credentials, validateF8SocketUrl } from "./f8-origin.ts";
import { normalizeEvent, normalizeMembership } from "./normalize.ts";
import type { LarkModule } from "./runtime-loader.ts";

type Credentials = { appId: string; appSecret: string };
export type ConnectionState = "connecting" | "ready" | "lost" | "failed";

export function validateAppId(appId: string) {
  if (!/^cli_[0-9a-fA-F]{16}$/.test(appId)) throw new UserFacingError("FEISHU_AUTH");
}

type Handler = (raw: unknown) => Promise<void>;
type ConnectSession = {
  register(dispatcher: DispatcherLike, current: () => boolean): void;
  onConnection?: (state: ConnectionState) => void;
  mayConnect?: () => boolean;
  socket?: WSClientLike;
  retries: number;
  timer?: NodeJS.Timeout;
  closing?: Promise<void>;
};
interface DispatcherLike {
  register(handlers: {
    "im.message.receive_v1": Handler;
    "im.chat.member.bot.added_v1": Handler;
    "im.chat.member.bot.deleted_v1": Handler;
    "card.action.trigger"?: (raw: unknown) => Promise<object>;
    "application.bot.menu_v6"?: Handler;
  }): unknown;
}
interface WSClientLike {
  start(options: { eventDispatcher: DispatcherLike }): Promise<void>;
  close(options: { force: boolean }): void | Promise<void>;
}
const F7_REQUEST_GUARD = Symbol("f7RequestGuard");
const STOP_REQUEST_GUARD_MISSING = Symbol("stopRequestGuardMissing");
const stopGuardedClients = new WeakSet<ClientLike>();

type GuardedWrite<T> =
  | { kind: "cancelled_before_post" }
  | { kind: "dispatched"; result: T };

interface ClientLike {
  request(options: { method: "GET"; url: string }): Promise<unknown>;
  im: { v1: {
    chat?: {
      get?(options: { path: { chat_id: string } }): Promise<unknown>;
      create?(options: {
        params: { user_id_type: "open_id"; uuid: string };
        data: {
          name: string;
          user_id_list: string[];
          chat_mode: "group";
          chat_type: "private";
          group_message_type: "chat";
        };
      }): Promise<unknown>;
    };
    chatMembers?: {
      get?(options: {
        path: { chat_id: string };
        params: { member_id_type: "open_id"; page_size: number; page_token?: string };
      }): Promise<unknown>;
    };
    message: {
      create(options: {
        params: { receive_id_type: "chat_id" | "open_id" };
        data: {
          receive_id: string;
          msg_type: "interactive" | "text" | "image" | "file";
          content: string;
          uuid: string;
          [F7_REQUEST_GUARD]?: () => boolean;
        };
      }): Promise<unknown>;
      patch(options: {
        path: { message_id: string };
        data: { content: string; [F7_REQUEST_GUARD]?: () => boolean };
      }): Promise<unknown>;
      reply?(options: {
        path: { message_id: string };
        data: {
          msg_type: "interactive" | "text" | "image" | "file";
          content: string;
          reply_in_thread?: boolean;
          uuid?: string;
          [F7_REQUEST_GUARD]?: () => boolean;
        };
      }): Promise<unknown>;
      pushFollowUp?(options: {
        path: { message_id: string };
        data: { follow_ups: { content: string }[] };
      }): Promise<unknown>;
    };
    messageResource: {
      get(options: {
        path: { message_id: string; file_key: string };
        params: { type: string };
      }): Promise<unknown>;
    };
    image: {
      create(options: {
        data: { image_type: "message"; image: Buffer };
      }): Promise<unknown>;
    };
    pin?: {
      create?(options: { data: { message_id: string; [F7_REQUEST_GUARD]?: () => boolean } }): Promise<unknown>;
      list?(options: {
        params: { chat_id: string; page_size: number; page_token?: string };
      }): Promise<unknown>;
      delete?(options: { path: { message_id: string }; data: { [F7_REQUEST_GUARD]: () => boolean } }): Promise<unknown>;
    };
    file: {
      create(options: {
        data: { file_type: "stream"; file_name: string; file: Buffer };
      }): Promise<unknown>;
    };
  } };
  cardkit: { v1: {
    card: {
      create(options: {
        data: { type: "card_json"; data: string };
      }): Promise<unknown>;
      update(options: {
        path: { card_id: string };
        data: { card: { type: "card_json"; data: string }; sequence: number };
      }): Promise<unknown>;
      settings(options: {
        path: { card_id: string };
        data: { settings: string; sequence: number };
      }): Promise<unknown>;
    };
    cardElement: {
      content(options: {
        path: { card_id: string; element_id: string };
        data: { content: string; sequence: number };
      }): Promise<unknown>;
    };
  } };
}
export type FeishuClientPurpose = "chatName" | "statusCard" | "groupCreate" | "f7Card" | "stopReceipt" | "followUp";
export interface FeishuDeps {
  createClient(cred: Credentials, signal?: AbortSignal, purpose?: FeishuClientPurpose): ClientLike;
  createStatusClient?(cred: Credentials, signal?: AbortSignal): ClientLike;
  createWSClient(cred: Credentials & { onError?(error: Error): void; onReady?(): void; onReconnecting?(): void; onReconnected?(): void }): WSClientLike;
  createDispatcher(): DispatcherLike;
  reconnectDelaysMs?: number[];
  now?(): number;
  supportsStopGuard?: boolean;
}

export function createFeishuDeps(lark: LarkModule, timeoutMs = 15_000): FeishuDeps {
  const f8Origin = readF8Origin();
  const domain = f8Origin ? { domain: f8Origin } : {};
  const f8Limits = f8Origin ? { maxRedirects: 0, proxy: false as const } : {};
  // Delegate through the SDK's own interceptors, including token requests
  // and its $return_headers response mode. Leave shared Axios defaults alone.
  type HttpInstance = NonNullable<ConstructorParameters<LarkModule["Client"]>[0]["httpInstance"]>;
  // Its response interceptor unwraps AxiosResponse before returning to Client.
  const http = lark.defaultHttpInstance as HttpInstance;
  const axiosHttp = lark.defaultHttpInstance;
  const supportsWireGuard = typeof axiosHttp === "function" && !!axiosHttp.defaults?.transformRequest;
  const requestWithWireGuard = (opts: Parameters<HttpInstance["request"]>[0], signal?: AbortSignal) => {
    const data = isRecord(opts.data) ? opts.data as Record<PropertyKey, unknown> : null;
    const guard = data?.[F7_REQUEST_GUARD];
    if (!supportsWireGuard || !data || typeof guard !== "function") {
      return Promise.reject(Object.assign(new Error("wire_guard_missing"), { [STOP_REQUEST_GUARD_MISSING]: true }));
    }
    delete data[F7_REQUEST_GUARD];
    const defaults = axiosHttp.defaults.transformRequest ?? [];
    // Axios runs these synchronously after all request interceptors, just before its adapter.
    const transformRequest = [...(Array.isArray(defaults) ? defaults : [defaults]), (body: unknown) => {
      if (signal?.aborted || !guard()) {
        throw Object.assign(new Error("wire_pre_send_abort"), { [F7_PRE_SEND_ABORT]: true });
      }
      return body;
    }];
    // Pin DELETE carries the guard through the SDK's data field but has no wire body.
    const guarded = { ...opts, data: opts.method === "DELETE" && Object.keys(data).length === 0 ? undefined : data,
      maxRedirects: 0, transformRequest };
    return http.request(guarded);
  };
  const transport = (signal?: AbortSignal, purpose?: FeishuClientPurpose): HttpInstance => {
    if (purpose !== "groupCreate" && purpose !== "f7Card") {
      const limits = { signal, timeout: timeoutMs, ...f8Limits };
      return {
        request: opts => {
          // The live client carries guarded replies without creating a new SDK client.
          const guardedReply = purpose === undefined && isRecord(opts.data) && F7_REQUEST_GUARD in opts.data;
          return purpose === "stopReceipt" || guardedReply
            ? requestWithWireGuard({ ...opts, ...limits }, signal)
            : http.request({ ...opts, ...limits });
        },
        get: (url, opts) => http.get(url, { ...opts, ...limits }),
        delete: (url, opts) => http.delete(url, { ...opts, ...limits }),
        head: (url, opts) => http.head(url, { ...opts, ...limits }),
        options: (url, opts) => http.options(url, { ...opts, ...limits }),
        post: (url, data, opts) => http.post(url, data, { ...opts, ...limits }),
        put: (url, data, opts) => http.put(url, data, { ...opts, ...limits }),
        patch: (url, data, opts) => http.patch(url, data, { ...opts, ...limits }),
      };
    }
    if (purpose === "f7Card") {
      const limits = { signal, timeout: timeoutMs, maxRedirects: 0, ...f8Limits };
      return {
        request: ((opts: Parameters<HttpInstance["request"]>[0]) => {
          const rawData = isRecord(opts) && isRecord(opts.data) ? (opts.data as Record<PropertyKey, unknown>) : null;
          const guard = rawData?.[F7_REQUEST_GUARD];
          if (!rawData || typeof guard !== "function") {
            return Promise.reject(Object.assign(new Error("f7_pre_send_abort"), { [F7_PRE_SEND_ABORT]: true }));
          }
          if (!supportsWireGuard && !guard()) {
            return Promise.reject(Object.assign(new Error("f7_pre_send_abort"), { [F7_PRE_SEND_ABORT]: true }));
          }
          const request = { ...opts, ...limits, $return_headers: true };
          const response = supportsWireGuard ? requestWithWireGuard(request, signal) : http.request(request);
          return response.then(res => {
            const envelope = fields(res);
            return { [F7_HTTP_ENVELOPE]: true, body: envelope.data, headers: envelope.headers };
          });
        }) as HttpInstance["request"],
        get: (url, opts) => http.get(url, { ...opts, ...limits }),
        delete: (url, opts) => http.delete(url, { ...opts, ...limits }),
        head: (url, opts) => http.head(url, { ...opts, ...limits }),
        options: (url, opts) => http.options(url, { ...opts, ...limits }),
        post: (async (url: string, data?: unknown, opts?: Parameters<HttpInstance["post"]>[2]) => {
          const res = await http.post(url, data, { ...opts, ...limits, $return_headers: true });
          const envelope = fields(res);
          const body = envelope.data;
          if (
            typeof url === "string" &&
            url.split("?")[0].endsWith("/auth/v3/tenant_access_token/internal") &&
            !(isRecord(body) && typeof body.tenant_access_token === "string" && body.tenant_access_token.length > 0)
          ) {
            throw Object.assign(new Error("token_request_failed"), {
              [F7_TOKEN_RESPONSE]: { body, headers: envelope.headers },
            });
          }
          return body;
        }) as HttpInstance["post"],
        put: (url, data, opts) => http.put(url, data, { ...opts, ...limits }),
        patch: (url, data, opts) => http.patch(url, data, { ...opts, ...limits }),
      };
    }
    const limits = { signal, timeout: timeoutMs, maxRedirects: 0, ...f8Limits };
    return {
      request: (async (opts: Parameters<HttpInstance["request"]>[0]) => {
        const res = await http.request({ ...opts, ...limits, $return_headers: true });
        const envelope = fields(res);
        return { [GROUP_HTTP_ENVELOPE]: true, body: envelope.data, headers: envelope.headers };
      }) as HttpInstance["request"],
      get: (url, opts) => http.get(url, { ...opts, ...limits }),
      delete: (url, opts) => http.delete(url, { ...opts, ...limits }),
      head: (url, opts) => http.head(url, { ...opts, ...limits }),
      options: (url, opts) => http.options(url, { ...opts, ...limits }),
      post: (async (url: string, data?: unknown, opts?: Parameters<HttpInstance["post"]>[2]) => {
        const res = await http.post(url, data, { ...opts, ...limits, $return_headers: true });
        const envelope = fields(res);
        const body = envelope.data;
        if (
          typeof url === "string" &&
          url.split("?")[0].endsWith("/auth/v3/tenant_access_token/internal") &&
          !(isRecord(body) && typeof body.tenant_access_token === "string" && body.tenant_access_token.length > 0)
        ) {
          throw Object.assign(new Error("token_request_failed"), {
            [GROUP_TOKEN_RESPONSE]: { body, headers: envelope.headers },
          });
        }
        return body;
      }) as HttpInstance["post"],
      put: (url, data, opts) => http.put(url, data, { ...opts, ...limits }),
      patch: (url, data, opts) => http.patch(url, data, { ...opts, ...limits }),
    };
  };
  // SDK error logging can include request bodies. Route only a fixed code.
  const options = {
    loggerLevel: lark.LoggerLevel.error,
    logger: {
      error: () => logDiagnostic("FEISHU_UNAVAILABLE"),
      warn: () => {}, info: () => {}, debug: () => {}, trace: () => {},
    },
  };
  const silent = { ...options, logger: { ...options.logger, error: () => {} } };
  const makeClient = (cred: Credentials, signal?: AbortSignal, purpose?: FeishuClientPurpose) => {
    if (f8Origin) validateF8Credentials(cred.appId, cred.appSecret);
    const client = new lark.Client({
      ...cred, ...(purpose ? silent : options), ...domain,
      cache: new lark.DefaultCache(), httpInstance: transport(signal, purpose),
    });
    if (purpose === "f7Card") Object.assign(client, { [F7_GUARDED_CLIENT]: true });
    if ((purpose === undefined || purpose === "stopReceipt") && supportsWireGuard) stopGuardedClients.add(client);
    return client;
  };
  const socketOptions = f8Origin ? {
    ...domain,
    // Use a fresh direct connection even if the host has enabled env proxies.
    agent: false,
    httpInstance: {
      ...transport(),
      request: async (opts: Parameters<HttpInstance["request"]>[0]) => {
        const result = await http.request({ ...opts, ...f8Limits });
        const response = fields(result);
        if (response.code === 0) validateF8SocketUrl(fields(response.data).URL, f8Origin);
        return result;
      },
    },
  } : {};
  return {
    createClient: makeClient,
    createStatusClient: (cred, signal) => makeClient(cred, signal, "statusCard"),
    supportsStopGuard: supportsWireGuard,
    createWSClient: cred => {
      if (f8Origin) validateF8Credentials(cred.appId, cred.appSecret);
      return new lark.WSClient({ ...cred, ...options, ...socketOptions });
    },
    createDispatcher: () => new lark.EventDispatcher(options),
  };
}

function stopReceiptUncertain(): SendResult {
  logDiagnostic("SEND_UNCERTAIN", { operation: "stop_receipt", reason: "wire_guard_unavailable" });
  return { kind: "unknown" };
}

function replyStopGuardMissing(): SendResult {
  logDiagnostic("INTERNAL", { operation: "reply.stopGuard" });
  return { kind: "rejected", code: "STOP_GUARD_MISSING" };
}

export function fields(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
}

const BOT_NAME_LIMIT = 100;
export function botName(info: Record<string, unknown>) {
  const name = fields(info.bot).app_name;
  if (typeof name !== "string" || !name) return null;
  if (name.length <= BOT_NAME_LIMIT) return name;
  // P023 rework 1: cut on whole user-perceived characters (never split a surrogate pair or an emoji
  // sequence) and keep the old bound of 100 UTF-16 code units.
  let cut = "";
  for (const { segment } of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(name)) {
    if (cut.length + segment.length > BOT_NAME_LIMIT) break;
    cut += segment;
  }
  return cut || null;
}

function retryDelay(headers: unknown, now: () => number): number | null {
  for (const [key, value] of Object.entries(fields(headers))) {
    const name = key.toLowerCase();
    if (name !== "retry-after" && name !== "x-ogw-ratelimit-reset") continue;
    const raw = String(value).trim();
    if (/^\d+(?:\.\d+)?$/.test(raw)) {
      const ms = Number(raw) * 1000;
      if (Number.isFinite(ms)) return ms;
    }
    if (name === "retry-after" && /^[A-Za-z]{3},/.test(raw)) {
      const deadline = Date.parse(raw);
      if (Number.isFinite(deadline)) return Math.max(0, deadline - now());
    }
  }
  return null;
}

function responseBody(value: unknown) {
  const outer = fields(value);
  const response = fields(outer.response);
  const body = response.data === undefined ? outer : fields(response.data);
  return { outer, response, body };
}

function rateLimitResult(value: unknown, now: () => number, extraHeaders?: unknown): SendResult | null {
  const { outer, response, body } = responseBody(value);
  const { code } = body;
  if (response.status === 429 || outer.status === 429 || code === 230020 || code === 99991400) {
    return { kind: "rate_limited", retryAfterMs: retryDelay(response.headers ?? outer.headers ?? extraHeaders, now) };
  }
  return null;
}

function classify(
  value: unknown,
  failed: boolean,
  now: () => number,
  fallbackMessageId?: string,
  extraHeaders?: unknown,
): SendResult {
  const limited = rateLimitResult(value, now, extraHeaders);
  if (limited) return limited;
  const { body } = responseBody(value);
  const { code } = body;
  if (typeof code === "number" && code !== 0) return { kind: "rejected", code: `FEISHU_${code}` };
  const id = fallbackMessageId ?? fields(body.data).message_id;
  if (!failed && code === 0 && typeof id === "string" && id) return { kind: "sent", messageId: id };
  return { kind: "unknown" };
}

function classifyCardkit(value: unknown, failed: boolean, now: () => number): CardkitResult {
  const limited = rateLimitResult(value, now);
  if (limited?.kind === "rate_limited") return limited;
  const { code } = responseBody(value).body;
  if (typeof code === "number" && code !== 0) return { kind: "rejected", code: `FEISHU_${code}` };
  if (!failed && code === 0) return { kind: "ok" };
  return { kind: "unknown" };
}

function entityFailure(value: unknown, failed: boolean, now: () => number): Exclude<EntityResult, { kind: "created" }> {
  let result: CardkitResult;
  try {
    result = classifyCardkit(value, failed, now);
  } catch {
    return { kind: "unknown" };
  }
  return result.kind === "ok" ? { kind: "unknown" } : result;
}

function classifyFailure(error: unknown, now: () => number): SendResult {
  try {
    return classify(error, true, now);
  } catch {
    return { kind: "unknown" };
  }
}

function httpStatus(value: unknown): number | undefined {
  const { outer, response } = responseBody(value);
  if (typeof response.status === "number") return response.status;
  if (typeof outer.status === "number") return outer.status;
  return undefined;
}

function classifyF7Failure(error: unknown, now: () => number): SendResult {
  const status = httpStatus(error);
  if (status !== undefined && status >= 300 && status < 400) return { kind: "unknown" };
  return classifyFailure(error, now);
}

function cardkitFailure(error: unknown, now: () => number): CardkitResult {
  try {
    return classifyCardkit(error, true, now);
  } catch {
    return { kind: "unknown" };
  }
}

function classifyPinFailure(error: unknown, now: () => number): GCardPinList {
  const limited = rateLimitResult(error, now);
  if (limited?.kind === "rate_limited") return limited;
  try {
    const { code } = responseBody(error).body;
    if (typeof code === "number" && code !== 0) return { kind: "rejected", code: `FEISHU_${code}` };
  } catch {
    return { kind: "unknown" };
  }
  return { kind: "unknown" };
}

async function closeSocket(socket: WSClientLike) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      socket.close({ force: true }),
      new Promise<void>(resolve => { timer = setTimeout(() => {
        logDiagnostic("FEISHU_UNAVAILABLE");
        resolve();
      }, 1000); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const F7_HTTP_ENVELOPE = Symbol("f7HttpEnvelope");
const F7_PRE_SEND_ABORT = Symbol("f7PreSendAbort");
const F7_GUARDED_CLIENT = Symbol("f7GuardedClient");
const F7_TOKEN_RESPONSE = Symbol("f7TokenResponse");

const GROUP_HTTP_ENVELOPE = Symbol("groupHttpEnvelope");
const GROUP_TOKEN_RESPONSE = Symbol("groupTokenResponse");
const GROUP_RATE_LIMIT_CODES = new Set([99991400, 232019]);
const GROUP_TOKEN_AUTH_CODES = new Set([10003, 10014, 10015]);
const GROUP_AUTH_CODES = new Set([99991661, 99991663, 99991664]);
const GROUP_REJECTED_CODES = new Set([232001, 232004, 232021, 232025, 232034]);
const GROUP_RECIPIENT_UNKNOWN_CODES = new Set([232022, 232030, 232043]);
const MAX_CHAT_MEMBER_PAGES = 50;
const MAX_CHAT_ID_LENGTH = 128;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unwrapGroupResponse(raw: unknown): { body: unknown; headers: unknown } {
  if (isRecord(raw) && GROUP_HTTP_ENVELOPE in raw) {
    return { body: raw.body, headers: raw.headers };
  }
  return { body: raw, headers: undefined };
}

function unwrapF7Response(raw: unknown): { body: unknown; headers: unknown } {
  if (isRecord(raw) && F7_HTTP_ENVELOPE in raw) {
    return { body: raw.body, headers: raw.headers };
  }
  return { body: raw, headers: undefined };
}

function groupBody(value: unknown) {
  const { outer, response, body } = responseBody(value);
  if (typeof response.data === "string" && response.data.trim().startsWith("{")) {
    try {
      return { outer, response, body: fields(JSON.parse(response.data)) };
    } catch {
      return { outer, response, body };
    }
  }
  return { outer, response, body };
}

type GroupDiagOp = "feishu.createChat" | "feishu.chatHasMember";
type ClassifiedGroupFailure = {
  result: GroupRequestError;
  diagCode: ErrorCode;
  detail: Record<string, string | number | boolean>;
};

function classifyGroupFailure(
  value: unknown,
  now: () => number,
  op: GroupDiagOp,
  defaultUnknown: "F6_CREATE_UNCERTAIN" | "F6_MEMBER_UNCONFIRMED",
  extraHeaders?: unknown,
): ClassifiedGroupFailure {
  const detail: Record<string, string | number | boolean> = { op };
  try {
    const tokenEnvelope =
      isRecord(value) && GROUP_TOKEN_RESPONSE in value && isRecord(value[GROUP_TOKEN_RESPONSE])
        ? (value[GROUP_TOKEN_RESPONSE] as { body: unknown; headers: unknown })
        : null;
    const { outer, response, body } = tokenEnvelope
      ? { outer: {}, response: {}, body: fields(tokenEnvelope.body) }
      : groupBody(value);
    const status =
      typeof response.status === "number"
        ? response.status
        : typeof outer.status === "number"
        ? outer.status
        : undefined;
    if (status !== undefined) detail.status = status;
    const tokenMatch =
      !tokenEnvelope && value instanceof Error
        ? /^failed to get tenant_access_token, code: (-?\d+),/.exec(value.message)
        : null;
    const code = tokenMatch ? Number(tokenMatch[1]) : body.code;
    if (typeof code === "number" && Number.isFinite(code)) detail.feishuCode = code;
    const headers = tokenEnvelope?.headers ?? response.headers ?? outer.headers ?? extraHeaders;
    const configUrl = fields(outer.config).url;
    const tokenRequest =
      tokenEnvelope !== null ||
      tokenMatch !== null ||
      (typeof configUrl === "string" && configUrl.split("?")[0].endsWith("/auth/v3/tenant_access_token/internal"));

    if (status !== undefined && (status >= 500 || (status >= 300 && status < 400) || status === 408)) {
      return { result: { kind: "unknown", code: defaultUnknown }, diagCode: defaultUnknown, detail };
    }
    if (status === 429 || (typeof code === "number" && GROUP_RATE_LIMIT_CODES.has(code))) {
      return {
        result: { kind: "rate_limited", retryAfterMs: retryDelay(headers, now) },
        diagCode: "FEISHU_RATE_LIMIT",
        detail,
      };
    }
    if (tokenRequest) {
      if (
        (typeof code === "number" && (GROUP_TOKEN_AUTH_CODES.has(code) || GROUP_AUTH_CODES.has(code))) ||
        (status === 401 && code === undefined)
      ) {
        return {
          result: { kind: "rejected", code: "FEISHU_AUTH" },
          diagCode: "FEISHU_AUTH",
          detail: { ...detail, reason: "token_error" },
        };
      }
      return {
        result: { kind: "unknown", code: defaultUnknown },
        diagCode: defaultUnknown,
        detail: { ...detail, reason: "token_error" },
      };
    }
    if (code === 99991672) {
      return { result: { kind: "rejected", code: "F6_FEISHU_SCOPE" }, diagCode: "F6_FEISHU_SCOPE", detail };
    }
    if ((typeof code === "number" && GROUP_AUTH_CODES.has(code)) || (status === 401 && code === undefined)) {
      return { result: { kind: "rejected", code: "FEISHU_AUTH" }, diagCode: "FEISHU_AUTH", detail };
    }
    if (typeof code === "number" && GROUP_REJECTED_CODES.has(code)) {
      return { result: { kind: "rejected", code: "FEISHU_REJECTED" }, diagCode: "FEISHU_REJECTED", detail };
    }
    if (code === 232023) {
      return { result: { kind: "rejected", code: "F6_NAME_REJECTED" }, diagCode: "F6_NAME_REJECTED", detail };
    }
    if (typeof code === "number" && GROUP_RECIPIENT_UNKNOWN_CODES.has(code)) {
      return {
        result: { kind: "unknown", code: "F6_RECIPIENT_UNAVAILABLE" },
        diagCode: "F6_RECIPIENT_UNAVAILABLE",
        detail,
      };
    }
    return { result: { kind: "unknown", code: defaultUnknown }, diagCode: defaultUnknown, detail };
  } catch {
    return { result: { kind: "unknown", code: defaultUnknown }, diagCode: defaultUnknown, detail };
  }
}

export class FeishuChannel implements GroupCreatePort, F7ChannelPort, MediaChannelPort {
  readonly #cred: Credentials;
  readonly #deps: FeishuDeps;
  #client: ClientLike;
  #chatClient?: ClientLike;
  #statusClient?: ClientLike;
  #stopClient?: ClientLike;
  #groupClient?: ClientLike;
  #f7Client?: ClientLike;
  #mediaClient?: ClientLike;
  #followUpClient?: ClientLike;
  #session?: ConnectSession;
  #stopping?: Promise<void>;
  readonly #awaitClose: boolean;
  #name: string | null = null;
  #requests = new AbortController();
  #openId: string | null = null;

  constructor(cred: Credentials, deps: FeishuDeps, awaitClose = false) {
    this.#awaitClose = awaitClose;
    this.#cred = cred;
    this.#deps = deps;
    this.#client = deps.createClient(cred, this.#requests.signal);
  }

  #status(): ClientLike {
    this.#statusClient ??= this.#deps.createStatusClient
      ? this.#deps.createStatusClient(this.#cred, this.#requests.signal)
      : this.#deps.createClient(this.#cred, this.#requests.signal, "statusCard");
    return this.#statusClient;
  }

  #group(signal?: AbortSignal): ClientLike {
    if (signal) {
      return this.#deps.createClient(this.#cred, AbortSignal.any([this.#requests.signal, signal]), "groupCreate");
    }
    this.#groupClient ??= this.#deps.createClient(this.#cred, this.#requests.signal, "groupCreate");
    return this.#groupClient;
  }

  #followUp(signal?: AbortSignal): ClientLike {
    if (signal) {
      return this.#deps.createClient(this.#cred, AbortSignal.any([this.#requests.signal, signal]), "followUp");
    }
    this.#followUpClient ??= this.#deps.createClient(this.#cred, this.#requests.signal, "followUp");
    return this.#followUpClient;
  }

  botName() { return this.#name; }

  async chatName(chatId: string) {
    this.#chatClient ??= this.#deps.createClient(this.#cred, this.#requests.signal, "chatName");
    const result = fields(await this.#chatClient.im.v1.chat?.get?.({ path: { chat_id: chatId } }));
    if (result.code !== 0) throw new UserFacingError("FEISHU_REJECTED");
    const name = fields(result.data).name;
    return typeof name === "string" && name.trim() ? name.slice(0, 200) : null;
  }

  async isCardGroup(chatId: string): Promise<boolean> {
    const signal = this.#requests.signal;
    if (signal.aborted) return false;
    this.#chatClient ??= this.#deps.createClient(this.#cred, signal, "chatName");
    const chatApi = this.#chatClient.im.v1.chat;
    if (!chatApi?.get) return false;
    try {
      const result = await chatApi.get({ path: { chat_id: chatId } });
      if (signal.aborted) return false;
      return isRecord(result) && result.code === 0 && isRecord(result.data) && result.data.chat_mode === "group";
    } catch {
      return false;
    }
  }

  botOpenId(): string | null {
    return this.#openId;
  }

  async start(
    onMessage: (m: NormalizedMessage) => Promise<void>,
    onMembership?: (event: MembershipEvent) => Promise<void>,
    onConnection?: (state: ConnectionState) => void,
    onCardAction?: (action: CardAction) => Promise<CardActionResponse>,
    expectedAppId?: string,
    onMenu?: (event: { eventKey: string; operatorOpenId: string }) => Promise<void>,
    expectedManagerAppId?: string,
    mayConnect?: () => boolean,
  ): Promise<void> {
    validateAppId(this.#cred.appId);
    if (this.#session || this.#stopping) throw new UserFacingError("INTERNAL");
    if (this.#requests.signal.aborted) {
      this.#requests = new AbortController();
      this.#client = this.#deps.createClient(this.#cred, this.#requests.signal);
    }
    this.#name = null;
    const session: ConnectSession = {
      onConnection, mayConnect, retries: 0,
      register: (dispatcher, current) => {
        const matchesId = (raw: unknown, appId: string | undefined) => {
          if (appId === undefined) return true;
          const envelope = fields(raw);
          return [envelope.app_id, fields(envelope.header).app_id].every(id => id === undefined || id === appId);
        };
        const matchesApp = (raw: unknown) => matchesId(raw, expectedAppId);
        const handleMembership: Handler = async raw => {
          if (!current()) throw new Error("Feishu channel stopped");
          if (!onMembership || !matchesApp(raw)) return;
          const event = normalizeMembership(raw);
          if (event) await onMembership(event);
        };
        const handlers: Parameters<DispatcherLike["register"]>[0] = {
          "im.message.receive_v1": async raw => {
            if (!current()) throw new Error("Feishu channel stopped");
            if (!matchesApp(raw) || !matchesId(raw, expectedManagerAppId)) return;
            const message = normalizeEvent(raw, this.#openId);
            if (message) await onMessage(message);
          },
          "im.chat.member.bot.added_v1": handleMembership,
          "im.chat.member.bot.deleted_v1": handleMembership,
        };
        if (onCardAction) {
          const handleCard = cardActionHandler(action => current() ? onCardAction(action) : Promise.resolve({}));
          handlers["card.action.trigger"] = raw => {
            const envelope = fields(raw);
            const data = Object.keys(fields(envelope.event)).length ? fields(envelope.event) : envelope;
            const value = fields(fields(data.action).value);
            const managerAction = value.action === "new_bot_submit" || value.action === "new_bot_cancel" || value.action === "new_bot_prompt";
            return matchesApp(raw) && (!managerAction || matchesId(raw, expectedManagerAppId)) ? handleCard(raw) : Promise.resolve({});
          };
        }
        if (onMenu) handlers["application.bot.menu_v6"] = async raw => {
          if (!current() || !matchesApp(raw) || !matchesId(raw, expectedManagerAppId)) return;
          const envelope = fields(raw);
          const data = Object.keys(fields(envelope.event)).length ? fields(envelope.event) : envelope;
          const operator = fields(fields(data.operator).operator_id);
          if (typeof data.event_key !== "string" || !data.event_key || typeof operator.open_id !== "string" || !operator.open_id) return;
          await onMenu({ eventKey: data.event_key, operatorOpenId: operator.open_id });
        };
        dispatcher.register(handlers);
      },
    };
    this.#session = session;
    try {
      let id: unknown;
      try {
        const info = fields(await this.#client.request({ method: "GET", url: "/open-apis/bot/v3/info" }));
        if (this.#session !== session || this.#requests.signal.aborted) return;
        if (info.code === 0) {
          id = fields(info.bot).open_id;
          this.#name = botName(info);
        }
      } catch {
        // The connection can receive messages even when bot info is unavailable.
      }
      if (this.#session !== session || this.#requests.signal.aborted) return;
      this.#openId = typeof id === "string" && id ? id : null;
      if (!this.#openId) logDiagnostic("FEISHU_UNAVAILABLE");
      await this.#connect();
    } catch (error) {
      if (this.#session === session) await this.stop();
      throw error;
    }
  }

  async #connect(): Promise<void> {
    const session = this.#session;
    if (!session) return;
    if (session.mayConnect?.() === false) throw new UserFacingError("STOPPED");
    let terminal = false;
    const current = () => this.#session === session && session.socket === socket && !terminal &&
      !this.#requests.signal.aborted && session.mayConnect?.() !== false;
    const ready = () => {
      if (!current()) return;
      session.retries = 0;
      session.onConnection?.("ready");
    };
    const socket: WSClientLike = this.#deps.createWSClient({
      ...this.#cred,
      onReady: ready,
      onReconnected: ready,
      onReconnecting: () => { if (current()) session.onConnection?.("lost"); },
      onError: () => {
        if (!current()) return;
        terminal = true;
        session.onConnection?.("failed");
        this.#retry();
      },
    });
    session.socket = socket;
    session.onConnection?.("connecting");
    const dispatcher = this.#deps.createDispatcher();
    session.register(dispatcher, current);
    try {
      if (session.mayConnect?.() === false) throw new UserFacingError("STOPPED");
      await socket.start({ eventDispatcher: dispatcher });
      if (session.mayConnect?.() === false) throw new UserFacingError("STOPPED");
    } finally {
      if (this.#session !== session || session.socket !== socket || this.#requests.signal.aborted) {
        // The stop or retry close may have run before this SDK start finished.
        try {
          await session.closing;
        } finally {
          await (this.#awaitClose ? socket.close({ force: true }) : closeSocket(socket));
        }
      }
    }
  }

  #retry() {
    const session = this.#session;
    if (!session || session.timer || this.#requests.signal.aborted || session.mayConnect?.() === false) return;
    logDiagnostic("FEISHU_UNAVAILABLE");
    const delays = this.#deps.reconnectDelaysMs ?? [1000, 3000, 10000, 30000];
    if (!delays.length) return;
    const delay = delays[Math.min(session.retries++, delays.length - 1)];
    session.timer = setTimeout(async () => {
      try {
        await this.#closeSessionSocket(session);
        if (this.#session !== session) return;
        session.timer = undefined;
        await this.#connect();
      } catch {
        if (this.#session === session) {
          session.timer = undefined;
          this.#retry();
        }
      }
    }, delay);
    session.timer.unref();
  }

  #closeSessionSocket(session: ConnectSession): Promise<void> {
    const socket = session.socket;
    if (!socket) return Promise.resolve();
    return session.closing ??= Promise.resolve().then(() =>
      this.#awaitClose ? socket.close({ force: true }) : closeSocket(socket),
    ).then(() => { session.socket = undefined; }).finally(() => { session.closing = undefined; });
  }

  async stop(): Promise<void> {
    if (this.#stopping) return this.#stopping;
    const session = this.#session;
    this.#requests.abort();
    this.#chatClient = undefined;
    this.#statusClient = undefined;
    this.#stopClient = undefined;
    this.#groupClient = undefined;
    this.#f7Client = undefined;
    this.#mediaClient = undefined;
    this.#followUpClient = undefined;
    this.#openId = null;
    if (!session) return;
    clearTimeout(session.timer);
    const onConnection = session.onConnection;
    session.onConnection = undefined;
    // Remove delivery authority immediately. Keep the socket to retry a failed close.
    this.#session = undefined;
    this.#stopping = this.#closeSessionSocket(session).catch(error => {
      this.#session = session;
      session.onConnection = onConnection;
      throw error;
    }).finally(() => { this.#stopping = undefined; });
    return this.#stopping;
  }

  async sendCard(chatId: string, card: object, uuid: string,
    options?: { silent?: boolean; beforePost?: () => boolean; guard?: "stop" | "reply"; replyTo?: ReplyThreadTarget }): Promise<SendResult> {
    const replyGuard = options?.guard === "reply";
    const missingGuard = replyGuard ? replyStopGuardMissing : stopReceiptUncertain;
    if (replyGuard && (!options.beforePost || this.#deps.supportsStopGuard === false)) return missingGuard();
    const client = replyGuard ? this.#client : options?.beforePost
      ? (this.#stopClient ??= this.#deps.createClient(this.#cred, this.#requests.signal, "stopReceipt"))
      : options?.silent ? this.#status() : this.#client;
    if (options?.beforePost && !stopGuardedClients.has(client)) return missingGuard();
    const now = this.#deps.now ?? Date.now;
    try {
      return await this.#postCard(client, chatId, card, uuid, options?.beforePost, options?.replyTo);
    } catch (error) {
      if (isRecord(error) && F7_PRE_SEND_ABORT in error) return { kind: "rejected", code: "STOPPED" };
      if (isRecord(error) && STOP_REQUEST_GUARD_MISSING in error) return missingGuard();
      return classify(error, true, now);
    }
  }

  async sendPrivateCard(ownerOpenId: string, card: object, uuid: string): Promise<{ messageId: string; chatId: string }> {
    const response = fields(await this.#client.im.v1.message.create({
      params: { receive_id_type: "open_id" },
      data: { receive_id: ownerOpenId, msg_type: "interactive", content: JSON.stringify(card), uuid },
    }));
    const data = fields(response.data);
    if (response.code !== 0 || typeof data.message_id !== "string" || !data.message_id ||
        typeof data.chat_id !== "string" || !data.chat_id) throw new Error("Private card delivery unconfirmed");
    return { messageId: data.message_id, chatId: data.chat_id };
  }

  async sendGuardedPrivateCard(
    ownerOpenId: string, card: object, uuid: string, beforePost: () => boolean,
    onChatId?: (chatId: string) => void,
  ): Promise<GuardedWrite<SendResult>> {
    return this.#guardedWrite("bot.welcome", beforePost, async client => {
      const result = await client.im.v1.message.create({
        params: { receive_id_type: "open_id" },
        data: { receive_id: ownerOpenId, msg_type: "interactive", content: JSON.stringify(card), uuid,
          [F7_REQUEST_GUARD]: beforePost },
      });
      const classified = classify(result, false, this.#deps.now ?? Date.now);
      if (classified.kind === "sent") {
        const chatId = fields(fields(responseBody(result).body).data).chat_id;
        if (typeof chatId === "string" && chatId) onChatId?.(chatId);
      }
      return classified;
    }, classifyFailure);
  }

  async #postCard(client: ClientLike, chatId: string, card: object, uuid: string,
    beforePost?: () => boolean, replyTo?: ReplyThreadTarget): Promise<SendResult> {
    return this.#postInteractive(client, chatId, JSON.stringify(card), uuid, beforePost, replyTo);
  }

  async #postInteractive(client: ClientLike, chatId: string, content: string, uuid: string,
    beforePost?: () => boolean, replyTo?: ReplyThreadTarget): Promise<SendResult> {
    const now = this.#deps.now ?? Date.now;
    const replyApi = replyTo ? client.im.v1.message.reply : undefined;
    if (replyTo && typeof replyApi === "function") {
      let replyResult: SendResult;
      try {
        const raw = await replyApi({
          path: { message_id: replyTo.replyToMessageId },
          data: {
            msg_type: "interactive",
            content,
            reply_in_thread: replyTo.replyInThread,
            uuid,
            ...(beforePost ? { [F7_REQUEST_GUARD]: beforePost } : {}),
          },
        });
        replyResult = classify(raw, false, now);
      } catch (error) {
        if (isRecord(error) && F7_PRE_SEND_ABORT in error) return { kind: "rejected", code: "STOPPED" };
        if (isRecord(error) && STOP_REQUEST_GUARD_MISSING in error) throw error;
        replyResult = classify(error, true, now);
      }
      if (replyResult.kind === "rejected" && replyResult.code.startsWith("FEISHU_")) {
        if (recordThreadFallback(replyTo)) {
          logDiagnostic("FEISHU_REJECTED", { operation: "reply.threadFallback" });
        }
        if (beforePost && !beforePost()) return { kind: "rejected", code: "STOPPED" };
      } else {
        return replyResult;
      }
    }
    const data = {
      receive_id: chatId, msg_type: "interactive" as const, content, uuid,
      ...(beforePost ? { [F7_REQUEST_GUARD]: beforePost } : {}),
    };
    const result = await client.im.v1.message.create({ params: { receive_id_type: "chat_id" }, data });
    return classify(result, false, now);
  }

  /** Sends one plain text message through the silent client with the same chat, uuid and result classification as sendCard. */  async sendText(chatId: string, text: string, uuid: string): Promise<SendResult> {
    const data = { receive_id: chatId, msg_type: "text" as const, content: JSON.stringify({ text }), uuid };
    const now = this.#deps.now ?? Date.now;
    try {
      const result = await this.#status().im.v1.message.create({ params: { receive_id_type: "chat_id" }, data });
      return classify(result, false, now);
    } catch (error) {
      return classify(error, true, now);
    }
  }

  /** Uses the same final wire guard as a G2 stop receipt. */
  async sendGuardedCard(
    chatId: string,
    card: object,
    uuid: string,
    beforePost: () => boolean,
    replyTo?: ReplyThreadTarget,
  ): Promise<GuardedWrite<SendResult>> {
    return this.#guardedWrite("follow.card", beforePost,
      client => this.#postCard(client, chatId, card, uuid, beforePost, replyTo), classifyFailure);
  }

  async #guardedWrite<T>(
    operation: string,
    beforeWrite: () => boolean,
    write: (client: ClientLike) => Promise<T>,
    onFailure: (error: unknown, now: () => number) => T,
  ): Promise<GuardedWrite<T>> {
    if (this.#requests.signal.aborted || !beforeWrite()) return { kind: "cancelled_before_post" };
    const client = this.#stopClient ??= this.#deps.createClient(this.#cred, this.#requests.signal, "stopReceipt");
    const missingGuard = () => {
      logDiagnostic("SEND_UNCERTAIN", { operation, reason: "wire_guard_unavailable" });
      return { kind: "cancelled_before_post" } as const;
    };
    if (!stopGuardedClients.has(client)) return missingGuard();
    try {
      const result = await write(client);
      return { kind: "dispatched", result };
    } catch (error) {
      if (isRecord(error) && STOP_REQUEST_GUARD_MISSING in error) return missingGuard();
      if (isRecord(error) && F7_PRE_SEND_ABORT in error) return { kind: "cancelled_before_post" };
      return { kind: "dispatched", result: onFailure(error, this.#deps.now ?? Date.now) };
    }
  }

  /** Sends an F7 extension card, binding `beforePost` to this request at the wire dispatch boundary and preserving 2xx rate-limit headers. */
  async sendF7Card(
    chatId: string,
    card: object,
    uuid: string,
    beforePost: () => boolean,
  ): Promise<
    | { kind: "cancelled_before_post" }
    | { kind: "not_dispatched"; result: SendResult }
    | { kind: "dispatched"; result: SendResult }
  > {
    const signal = this.#requests.signal;
    if (signal.aborted || !beforePost()) return { kind: "cancelled_before_post" };
    const now = this.#deps.now ?? Date.now;
    this.#f7Client ??= this.#deps.createClient(this.#cred, signal, "f7Card");
    const guarded = F7_GUARDED_CLIENT in this.#f7Client;
    let wireDispatched = !guarded;
    const guard = () => {
      if (signal.aborted || !beforePost()) return false;
      wireDispatched = true;
      return true;
    };
    const data = {
      receive_id: chatId,
      msg_type: "interactive" as const,
      content: JSON.stringify(card),
      uuid,
      [F7_REQUEST_GUARD]: guard,
    };
    try {
      const { body, headers } = unwrapF7Response(
        await this.#f7Client.im.v1.message.create({ params: { receive_id_type: "chat_id" }, data }),
      );
      return { kind: "dispatched", result: classify(body, false, now, undefined, headers) };
    } catch (error) {
      if (isRecord(error) && F7_PRE_SEND_ABORT in error) return { kind: "cancelled_before_post" };
      if (!wireDispatched) {
        if (signal.aborted || !beforePost()) return { kind: "cancelled_before_post" };
        if (isRecord(error) && F7_TOKEN_RESPONSE in error && isRecord(error[F7_TOKEN_RESPONSE])) {
          const tokenEnv = error[F7_TOKEN_RESPONSE] as { body: unknown; headers: unknown };
          return {
            kind: "not_dispatched",
            result: classify(tokenEnv.body, true, now, undefined, tokenEnv.headers),
          };
        }
        return { kind: "not_dispatched", result: classifyF7Failure(error, now) };
      }
      return { kind: "dispatched", result: classifyF7Failure(error, now) };
    }
  }

  async patchCard(messageId: string, card: object): Promise<SendResult> {
    const now = this.#deps.now ?? Date.now;
    try {
      return await this.#patchCard(this.#status(), messageId, card);
    } catch (error) {
      return rateLimitResult(error, now) ?? { kind: "unknown" };
    }
  }

  async patchGuardedCard(messageId: string, card: object, beforeWrite: () => boolean): Promise<GuardedWrite<SendResult>> {
    return this.#guardedWrite<SendResult>("g4.patch", beforeWrite,
      client => this.#patchCard(client, messageId, card, beforeWrite),
      (error, now) => rateLimitResult(error, now) ?? { kind: "unknown" });
  }

  async #patchCard(client: ClientLike, messageId: string, card: object, beforeWrite?: () => boolean): Promise<SendResult> {
    const result = await client.im.v1.message.patch({
      path: { message_id: messageId },
      data: { content: JSON.stringify(card), ...(beforeWrite ? { [F7_REQUEST_GUARD]: beforeWrite } : {}) },
    });
    return classify(result, false, this.#deps.now ?? Date.now, messageId);
  }

  async pushFollowUp(messageId: string, followUps: readonly string[], signal?: AbortSignal): Promise<void> {
    const effectiveSignal = signal ? AbortSignal.any([this.#requests.signal, signal]) : this.#requests.signal;
    if (effectiveSignal.aborted) throw new UserFacingError("STOPPED");
    if (!messageId || !followUps.length) return;
    const api = this.#followUp(signal).im.v1.message.pushFollowUp;
    if (typeof api !== "function") return;
    const now = this.#deps.now ?? Date.now;
    let raw: unknown;
    try {
      raw = await api({
        path: { message_id: messageId },
        data: { follow_ups: followUps.map(content => ({ content })) },
      });
    } catch (error) {
      if (effectiveSignal.aborted) throw new UserFacingError("STOPPED");
      if (error instanceof UserFacingError) throw error;
      const limited = rateLimitResult(error, now);
      if (limited?.kind === "rate_limited") throw new UserFacingError("FEISHU_RATE_LIMIT");
      const { code } = responseBody(error).body;
      if (typeof code === "number" && code !== 0) {
        throw new UserFacingError(GROUP_AUTH_CODES.has(code) ? "FEISHU_AUTH" : "FEISHU_REJECTED", `FEISHU_${code}`);
      }
      throw new UserFacingError("FEISHU_UNAVAILABLE");
    }
    if (effectiveSignal.aborted) throw new UserFacingError("STOPPED");
    const limited = rateLimitResult(raw, now);
    if (limited?.kind === "rate_limited") throw new UserFacingError("FEISHU_RATE_LIMIT");
    const { code } = responseBody(raw).body;
    if (code === 0) return;
    if (typeof code === "number" && code !== 0) {
      throw new UserFacingError(GROUP_AUTH_CODES.has(code) ? "FEISHU_AUTH" : "FEISHU_REJECTED", `FEISHU_${code}`);
    }
    throw new UserFacingError("FEISHU_UNAVAILABLE");
  }

  /** Lists every pin in the chat in order; an incomplete or malformed page list fails closed. */
  async listPins(chatId: string): Promise<GCardPinList> {
    const now = this.#deps.now ?? Date.now;
    const api = this.#status().im.v1.pin;
    if (!api?.list) return { kind: "unknown" };
    const messageIds: string[] = [];
    const items: { messageId: string; operatorId: string | null; operatorIdType: string | null;
      createTime: string | null; own: boolean }[] = [];
    const seenTokens = new Set<string>();
    let pageToken: string | undefined;
    for (let page = 0; page < G_CARD_PIN_PAGE_LIMIT; page++) {
      const params: { chat_id: string; page_size: number; page_token?: string } = {
        chat_id: chatId,
        page_size: 50,
      };
      if (pageToken !== undefined) params.page_token = pageToken;
      let raw: unknown;
      try {
        raw = await api.list({ params });
      } catch (error) {
        return classifyPinFailure(error, now);
      }
      const limited = rateLimitResult(raw, now);
      if (limited?.kind === "rate_limited") return limited;
      const body = fields(raw);
      const code = body.code;
      if (typeof code === "number" && code !== 0) {
        return { kind: "rejected", code: `FEISHU_${code}` };
      }
      const data = fields(body.data);
      const pageItems = data.items;
      if (!Array.isArray(pageItems) || typeof data.has_more !== "boolean") return { kind: "unknown" };
      for (const item of pageItems) {
        const row = fields(item);
        const messageId = row.message_id;
        if (typeof messageId !== "string" || messageId.length === 0) return { kind: "unknown" };
        const operatorId = typeof row.operator_id === "string" && row.operator_id.length > 0
          ? row.operator_id
          : null;
        const operatorIdType = typeof row.operator_id_type === "string" && row.operator_id_type.length > 0
          ? row.operator_id_type
          : null;
        const createTime = typeof row.create_time === "string" && row.create_time.length > 0
          ? row.create_time
          : null;
        const own = (operatorIdType === "app_id" && operatorId === this.#cred.appId) ||
          (operatorIdType === "open_id" && this.#openId !== null && operatorId === this.#openId);
        messageIds.push(messageId);
        items.push({ messageId, operatorId, operatorIdType, createTime, own });
      }
      if (!data.has_more) return { kind: "ok", messageIds, items };
      const token = data.page_token;
      if (typeof token !== "string" || token.length === 0 || seenTokens.has(token)) return { kind: "unknown" };
      seenTokens.add(token);
      pageToken = token;
    }
    return { kind: "unknown" };
  }

  async writeGuardedPin(
    operation: "create" | "delete", messageId: string, beforeWrite: () => boolean,
  ): Promise<GuardedWrite<CardkitResult>> {
    return this.#guardedWrite<CardkitResult>(`g4.pin.${operation}`, beforeWrite, async client => {
      const api = client.im.v1.pin;
      const data = { [F7_REQUEST_GUARD]: beforeWrite };
      const response = operation === "create"
        ? await api?.create?.({ data: { ...data, message_id: messageId } })
        : await api?.delete?.({ path: { message_id: messageId }, data });
      return classifyCardkit(response, false, this.#deps.now ?? Date.now);
    }, cardkitFailure);
  }

  async uploadImage(bytes: Uint8Array, _name: string): Promise<string | null> {
    try {
      const result = await this.#status().im.v1.image.create({
        data: { image_type: "message", image: Buffer.from(bytes) },
      });
      const key = fields(result).image_key;
      return typeof key === "string" && key.length > 0 ? key : null;
    } catch {
      return null;
    }
  }

  #media(): ClientLike {
    this.#mediaClient ??= this.#deps.createClient(this.#cred, this.#requests.signal);
    return this.#mediaClient;
  }

  async openResource(
    input: { messageId: string; fileKey: string; kind: "image" | "file" },
    signal?: AbortSignal,
  ): Promise<MediaResourceOpen> {
    if (this.#requests.signal.aborted || signal?.aborted) return { kind: "unknown" };
    const now = this.#deps.now ?? Date.now;
    try {
      const response = await this.#media().im.v1.messageResource.get({
        path: { message_id: input.messageId, file_key: input.fileKey },
        params: { type: input.kind },
      });
      const stream = fields(response).getReadableStream;
      if (typeof stream !== "function") return { kind: "unknown" };
      const headers = fields(fields(response).headers);
      const contentType = typeof headers["content-type"] === "string" ? headers["content-type"] : null;
      const rawLength = headers["content-length"];
      const declared = typeof rawLength === "string" && /^\d+$/.test(rawLength) ? Number(rawLength) : null;
      return {
        kind: "opened",
        stream: (stream as () => AsyncIterable<Uint8Array>).call(response),
        contentType,
        declaredSize: declared !== null && Number.isSafeInteger(declared) ? declared : null,
      };
    } catch (error) {
      const limited = rateLimitResult(error, now);
      if (limited?.kind === "rate_limited") return limited;
      const classified = classifyFailure(error, now);
      if (classified.kind === "rejected") return { kind: "rejected", code: classified.code };
      return { kind: "unknown" };
    }
  }

  async uploadMedia(
    input: { kind: "image" | "file"; fileName: string; bytes: Uint8Array },
    signal?: AbortSignal,
  ): Promise<MediaUploadResult> {
    if (this.#requests.signal.aborted || signal?.aborted) return { kind: "rejected", code: "STOPPED" };
    const now = this.#deps.now ?? Date.now;
    try {
      const client = this.#media();
      const result = input.kind === "image"
        ? await client.im.v1.image.create({ data: { image_type: "message", image: Buffer.from(input.bytes) } })
        : await client.im.v1.file.create({
          data: { file_type: "stream", file_name: input.fileName, file: Buffer.from(input.bytes) },
        });
      const key = input.kind === "image" ? fields(result).image_key : fields(result).file_key;
      return typeof key === "string" && key.length > 0 ? { kind: "uploaded", key } : { kind: "unknown" };
    } catch (error) {
      const limited = rateLimitResult(error, now);
      if (limited?.kind === "rate_limited") return limited;
      const classified = classifyFailure(error, now);
      if (classified.kind === "rejected") return { kind: "rejected", code: classified.code };
      return { kind: "unknown" };
    }
  }

  async sendMediaMessage(
    chatId: string,
    kind: "image" | "file",
    key: string,
    uuid: string,
    signal?: AbortSignal,
  ): Promise<SendResult> {
    if (this.#requests.signal.aborted || signal?.aborted) return { kind: "unknown" };
    const data = {
      receive_id: chatId,
      msg_type: kind,
      content: JSON.stringify(kind === "image" ? { image_key: key } : { file_key: key }),
      uuid,
    };
    const now = this.#deps.now ?? Date.now;
    try {
      const result = await this.#client.im.v1.message.create({ params: { receive_id_type: "chat_id" }, data });
      return classify(result, false, now);
    } catch (error) {
      return classifyFailure(error, now);
    }
  }

  /** Sends an image/file message with a final guard at the SDK wire boundary. */
  async sendMediaMessageGuarded(
    chatId: string,
    kind: "image" | "file",
    key: string,
    uuid: string,
    beforePost: () => boolean,
    signal?: AbortSignal,
    replyTo?: ReplyThreadTarget,
    options?: { allowThreadFallback?: boolean },
  ): Promise<{ kind: "cancelled_before_post" } | { kind: "not_dispatched"; result: SendResult } | { kind: "dispatched"; result: SendResult }> {
    const channelSignal = this.#requests.signal;
    if (channelSignal.aborted || signal?.aborted || !beforePost()) return { kind: "cancelled_before_post" };
    const now = this.#deps.now ?? Date.now;
    this.#f7Client ??= this.#deps.createClient(this.#cred, channelSignal, "f7Card");
    const guarded = F7_GUARDED_CLIENT in this.#f7Client;
    const content = JSON.stringify(kind === "image" ? { image_key: key } : { file_key: key });
    const post = async (
      run: (guard: () => boolean) => Promise<unknown>,
    ): Promise<{ kind: "cancelled_before_post" } | { kind: "not_dispatched"; result: SendResult } | { kind: "dispatched"; result: SendResult }> => {
      let wireDispatched = !guarded;
      const guard = () => {
        if (channelSignal.aborted || signal?.aborted || !beforePost()) return false;
        wireDispatched = true;
        return true;
      };
      try {
        const { body, headers } = unwrapF7Response(await run(guard));
        return { kind: "dispatched", result: classify(body, false, now, undefined, headers) };
      } catch (error) {
        if (isRecord(error) && F7_PRE_SEND_ABORT in error) return { kind: "cancelled_before_post" };
        if (!wireDispatched) {
          if (channelSignal.aborted || signal?.aborted || !beforePost()) return { kind: "cancelled_before_post" };
          if (isRecord(error) && F7_TOKEN_RESPONSE in error && isRecord(error[F7_TOKEN_RESPONSE])) {
            const tokenEnv = error[F7_TOKEN_RESPONSE] as { body: unknown; headers: unknown };
            return { kind: "not_dispatched", result: classify(tokenEnv.body, true, now, undefined, tokenEnv.headers) };
          }
          return { kind: "not_dispatched", result: classifyF7Failure(error, now) };
        }
        return { kind: "dispatched", result: classifyF7Failure(error, now) };
      }
    };

    const replyApi = replyTo ? this.#f7Client.im.v1.message.reply : undefined;
    if (replyTo) {
      if (typeof replyApi === "function") {
        const replyAttempt = await post(guard =>
          replyApi({
            path: { message_id: replyTo.replyToMessageId },
            data: {
              msg_type: kind,
              content,
              reply_in_thread: replyTo.replyInThread,
              uuid,
              [F7_REQUEST_GUARD]: guard,
            },
          }),
        );
        if (
          options?.allowThreadFallback !== false &&
          replyAttempt.kind === "dispatched" &&
          replyAttempt.result.kind === "rejected" &&
          replyAttempt.result.code.startsWith("FEISHU_")
        ) {
          if (recordThreadFallback(replyTo)) {
            logDiagnostic("FEISHU_REJECTED", { operation: "reply.threadFallback" });
          }
          if (channelSignal.aborted || signal?.aborted || !beforePost()) return { kind: "cancelled_before_post" };
        } else {
          return replyAttempt;
        }
      } else if (options?.allowThreadFallback === false) {
        return { kind: "not_dispatched", result: { kind: "rejected", code: "FEISHU_THREAD_UNSUPPORTED" } };
      }
    }

    return post(guard =>
      this.#f7Client!.im.v1.message.create({
        params: { receive_id_type: "chat_id" },
        data: {
          receive_id: chatId,
          msg_type: kind,
          content,
          uuid,
          [F7_REQUEST_GUARD]: guard,
        },
      }),
    );
  }

  async createCardEntity(card: object): Promise<EntityResult> {
    const now = this.#deps.now ?? Date.now;
    try {
      const result = await this.#status().cardkit.v1.card.create({
        data: { type: "card_json", data: JSON.stringify(card) },
      });
      const classified = classifyCardkit(result, false, now);
      if (classified.kind !== "ok") return classified;
      const cardId = fields(fields(result).data).card_id;
      if (typeof cardId === "string" && cardId) return { kind: "created", cardId };
      return { kind: "unknown" };
    } catch (error) {
      return entityFailure(error, true, now);
    }
  }

  async sendCardEntity(chatId: string, cardId: string, uuid: string, replyTo?: ReplyThreadTarget): Promise<SendResult> {
    const content = JSON.stringify({ type: "card", data: { card_id: cardId } });
    const now = this.#deps.now ?? Date.now;
    try {
      return await this.#postInteractive(this.#status(), chatId, content, uuid, undefined, replyTo);
    } catch (error) {
      return classifyFailure(error, now);
    }
  }

  async updateCardEntity(cardId: string, card: object, sequence: number): Promise<CardkitResult> {
    const now = this.#deps.now ?? Date.now;
    try {
      const result = await this.#status().cardkit.v1.card.update({
        path: { card_id: cardId },
        data: { card: { type: "card_json", data: JSON.stringify(card) }, sequence },
      });
      return classifyCardkit(result, false, now);
    } catch (error) {
      return cardkitFailure(error, now);
    }
  }

  async streamCardContent(cardId: string, elementId: string, content: string, sequence: number): Promise<CardkitResult> {
    const now = this.#deps.now ?? Date.now;
    try {
      const result = await this.#status().cardkit.v1.cardElement.content({
        path: { card_id: cardId, element_id: elementId },
        data: { content, sequence },
      });
      return classifyCardkit(result, false, now);
    } catch (error) {
      return cardkitFailure(error, now);
    }
  }

  async setCardStreaming(cardId: string, settings: object, sequence: number): Promise<CardkitResult> {
    const now = this.#deps.now ?? Date.now;
    try {
      const result = await this.#status().cardkit.v1.card.settings({
        path: { card_id: cardId },
        data: { settings: JSON.stringify(settings), sequence },
      });
      return classifyCardkit(result, false, now);
    } catch (error) {
      return cardkitFailure(error, now);
    }
  }

  async createChat(input: CreateChatInput, signal?: AbortSignal): Promise<CreateChatResult> {
    if (this.#requests.signal.aborted || signal?.aborted) {
      logDiagnostic("F6_CREATE_UNCERTAIN", { op: "feishu.createChat", reason: "aborted" });
      return { kind: "unknown", code: "F6_CREATE_UNCERTAIN" };
    }
    const now = this.#deps.now ?? Date.now;
    const client = this.#group(signal);
    const chatApi = client.im.v1.chat;
    if (!chatApi?.create) {
      logDiagnostic("F6_CREATE_UNCERTAIN", { op: "feishu.createChat", reason: "unsupported" });
      return { kind: "unknown", code: "F6_CREATE_UNCERTAIN" };
    }
    try {
      const { body: raw, headers } = unwrapGroupResponse(await chatApi.create({
        params: { user_id_type: "open_id", uuid: input.uuid },
        data: {
          name: input.name,
          user_id_list: [input.openId],
          chat_mode: "group",
          chat_type: "private",
          group_message_type: "chat",
        },
      }));
      if (isRecord(raw) && raw.code === 0) {
        const data = isRecord(raw.data) ? raw.data : null;
        const chatId = data?.chat_id;
        if (
          typeof chatId === "string" &&
          chatId.length > 0 &&
          chatId.length <= MAX_CHAT_ID_LENGTH &&
          chatId.trim() === chatId
        ) {
          const external = typeof data?.external === "boolean" ? data.external : null;
          return { kind: "created", chatId, external };
        }
        logDiagnostic("F6_CREATE_UNCERTAIN", { op: "feishu.createChat", reason: "missing_chat_id" });
        return { kind: "unknown", code: "F6_CREATE_UNCERTAIN" };
      }
      const classified = classifyGroupFailure(raw, now, "feishu.createChat", "F6_CREATE_UNCERTAIN", headers);
      logDiagnostic(classified.diagCode, classified.detail);
      return classified.result;
    } catch (error) {
      const classified = classifyGroupFailure(error, now, "feishu.createChat", "F6_CREATE_UNCERTAIN");
      logDiagnostic(classified.diagCode, classified.detail);
      return classified.result;
    }
  }

  async chatHasMember(chatId: string, openId: string, signal?: AbortSignal): Promise<ChatHasMemberResult> {
    const effectiveSignal = signal ? AbortSignal.any([this.#requests.signal, signal]) : this.#requests.signal;
    if (effectiveSignal.aborted) {
      logDiagnostic("F6_MEMBER_UNCONFIRMED", { op: "feishu.chatHasMember", reason: "aborted" });
      return { kind: "unknown", code: "F6_MEMBER_UNCONFIRMED" };
    }
    const now = this.#deps.now ?? Date.now;
    const client = signal
      ? this.#deps.createClient(this.#cred, effectiveSignal, "groupCreate")
      : this.#group();
    const membersApi = client.im.v1.chatMembers;
    if (!membersApi?.get) {
      logDiagnostic("F6_MEMBER_UNCONFIRMED", { op: "feishu.chatHasMember", reason: "unsupported" });
      return { kind: "unknown", code: "F6_MEMBER_UNCONFIRMED" };
    }

    const seenTokens = new Set<string>();
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_CHAT_MEMBER_PAGES; page++) {
      if (effectiveSignal.aborted) {
        logDiagnostic("F6_MEMBER_UNCONFIRMED", { op: "feishu.chatHasMember", reason: "aborted" });
        return { kind: "unknown", code: "F6_MEMBER_UNCONFIRMED" };
      }
      const params: { member_id_type: "open_id"; page_size: number; page_token?: string } = {
        member_id_type: "open_id",
        page_size: 100,
      };
      if (pageToken !== undefined) params.page_token = pageToken;

      let raw: unknown;
      let headers: unknown;
      try {
        ({ body: raw, headers } = unwrapGroupResponse(await membersApi.get({ path: { chat_id: chatId }, params })));
      } catch (error) {
        const classified = classifyGroupFailure(error, now, "feishu.chatHasMember", "F6_MEMBER_UNCONFIRMED");
        logDiagnostic(classified.diagCode, classified.detail);
        return classified.result;
      }

      if (!isRecord(raw) || raw.code !== 0) {
        const classified = classifyGroupFailure(raw, now, "feishu.chatHasMember", "F6_MEMBER_UNCONFIRMED", headers);
        logDiagnostic(classified.diagCode, classified.detail);
        return classified.result;
      }

      const data = isRecord(raw.data) ? raw.data : null;
      if (!data || !Array.isArray(data.items) || typeof data.has_more !== "boolean") {
        logDiagnostic("F6_MEMBER_UNCONFIRMED", { op: "feishu.chatHasMember", reason: "malformed_response" });
        return { kind: "unknown", code: "F6_MEMBER_UNCONFIRMED" };
      }

      let found = false;
      for (const item of data.items) {
        if (
          !isRecord(item) ||
          typeof item.member_id !== "string" ||
          item.member_id.length === 0 ||
          (item.member_id_type !== undefined && item.member_id_type !== "open_id")
        ) {
          logDiagnostic("F6_MEMBER_UNCONFIRMED", { op: "feishu.chatHasMember", reason: "malformed_response" });
          return { kind: "unknown", code: "F6_MEMBER_UNCONFIRMED" };
        }
        if (item.member_id === openId) found = true;
      }

      let nextToken: string | undefined;
      if (data.has_more) {
        const token = data.page_token;
        if (typeof token !== "string" || token.trim().length === 0) {
          logDiagnostic("F6_MEMBER_UNCONFIRMED", { op: "feishu.chatHasMember", reason: "missing_page_token" });
          return { kind: "unknown", code: "F6_MEMBER_UNCONFIRMED" };
        }
        if (seenTokens.has(token)) {
          logDiagnostic("F6_MEMBER_UNCONFIRMED", { op: "feishu.chatHasMember", reason: "cursor_loop" });
          return { kind: "unknown", code: "F6_MEMBER_UNCONFIRMED" };
        }
        nextToken = token;
      }
      if (found) return { kind: "present" };
      if (!data.has_more) return { kind: "absent" };

      seenTokens.add(nextToken!);
      pageToken = nextToken;
    }

    logDiagnostic("F6_MEMBER_UNCONFIRMED", { op: "feishu.chatHasMember", reason: "page_limit" });
    return { kind: "unknown", code: "F6_MEMBER_UNCONFIRMED" };
  }
}

const LONG_REPLY_MIN_PAGES = 4;

export function canSendReplyFile(
  capabilities: MediaCapabilitySource | undefined,
  binding: Binding | undefined,
  appId: string | undefined,
): boolean {
  if (!capabilities || !binding || !appId) return false;
  try {
    return capabilities.approve(binding, appId, "send_file") !== null;
  } catch {
    return false;
  }
}

export async function sendReplyWithLongFileSupport(input: {
  channel: FeishuChannel;
  job: Job;
  texts: ReturnType<typeof messages>;
  now: string | (() => string);
  timeZone?: string;
  signal: AbortSignal;
  beforePost: () => boolean;
  replyTo?: () => ReplyThreadTarget | undefined;
  canSendFile: () => boolean;
  persist?: (settled: Job) => Promise<void>;
}): Promise<{ totalCards: number; result: SendResult; settled?: Job }> {
  const { channel, job, texts, now, timeZone, signal, beforePost, replyTo, canSendFile, persist } = input;
  const readNow = () => (typeof now === "function" ? now() : now);
  const reply = job.reply!;
  const index = reply.cardsSent;
  const foldEnabled = isReplyCodeFoldingEnabled();
  const sendOpts = () => {
    const target = replyTo?.();
    return { guard: "reply" as const, beforePost, ...(target ? { replyTo: target } : {}) };
  };

  let baseCards = replyCards(reply.text, reply.outcome, { texts, foldCode: foldEnabled });
  let decorated = decorateReplyCards(baseCards, { texts });
  let result = await channel.sendCard(job.chatId, decorated[index], cardUuid(job.id, index), sendOpts());
  if (beforePost() && shouldFallbackCodeFold(foldEnabled, decorated[index], result)) {
    baseCards = tripReplyCodeFoldFallback(reply.text, reply.outcome, texts);
    decorated = decorateReplyCards(baseCards, { texts });
    result = await channel.sendCard(job.chatId, decorated[index], cardUuid(job.id, index), sendOpts());
  }

  // Only attempt long-reply file delivery immediately after card 1 succeeds (cardsSent was 0).
  // Resumed deliveries with cardsSent >= 1 strictly continue sending remaining card pages.
  if (
    index !== 0 ||
    result.kind !== "sent" ||
    reply.outcome === "error" ||
    baseCards.length < LONG_REPLY_MIN_PAGES ||
    !beforePost() ||
    signal.aborted ||
    !canSendFile()
  ) {
    return { totalCards: baseCards.length, result };
  }

  const bytes = new TextEncoder().encode(reply.text);
  if (bytes.byteLength === 0 || bytes.byteLength > MEDIA_FILE_MAX_BYTES) {
    return { totalCards: baseCards.length, result };
  }

  // Persist cardsSent = 1 before attempting file upload/send so any restart or channel rebuild
  // resumes from page 2 and never re-attempts file delivery.
  const settledCard1 = applyCardResult(job, 0, baseCards.length, result, readNow());
  if (persist) await persist(settledCard1);

  if (!beforePost() || signal.aborted || !canSendFile()) {
    return { totalCards: baseCards.length, result, settled: settledCard1 };
  }

  const fileName = formatReplyFileName(readNow(), texts.replyFullFileName, timeZone);
  let upload: MediaUploadResult;
  try {
    upload = await channel.uploadMedia({ kind: "file", fileName, bytes }, signal);
  } catch {
    upload = { kind: "unknown" };
  }

  // Re-verify working state and send_file authorization after upload completes (ZR-02).
  if (!beforePost() || signal.aborted || upload.kind !== "uploaded" || !canSendFile()) {
    return { totalCards: baseCards.length, result, settled: settledCard1 };
  }

  let wire: Awaited<ReturnType<FeishuChannel["sendMediaMessageGuarded"]>>;
  try {
    wire = await channel.sendMediaMessageGuarded(
      job.chatId,
      "file",
      upload.key,
      cardUuid(job.id + ":file", 0),
      () => beforePost() && canSendFile(),
      signal,
      replyTo?.(),
      { allowThreadFallback: false },
    );
  } catch {
    wire = { kind: "dispatched", result: { kind: "unknown" } };
  }

  const fileDelivered = wire.kind === "dispatched" && wire.result.kind === "sent" && Boolean(wire.result.messageId);
  const fileUncertain = wire.kind === "dispatched" && wire.result.kind === "unknown";
  if (!fileDelivered && !fileUncertain) {
    // Definite failure / rejection / pre-post revocation: continue sending pages 2..n.
    return { totalCards: baseCards.length, result, settled: settledCard1 };
  }

  // Confirmed or uncertain: patch card 1 in place with the corresponding footer (best-effort)
  // and mark all n cards sent so pages 2..n are not sent and the file is never resent.
  const footer = fileDelivered ? texts.replyLongFileFooter : texts.replyLongFileUncertainFooter;
  if (beforePost() && !signal.aborted && typeof channel.patchCard === "function") {
    const patchedCard1 = decorateReplyCard(baseCards[0], {
      pageIndex: 0,
      totalPages: 1,
      texts,
      footer,
      paginate: false,
    });
    try {
      await channel.patchCard(result.messageId, patchedCard1);
    } catch {
      // Footer patch failure is non-fatal per ruling.
    }
  }

  if (!beforePost() || signal.aborted) {
    return { totalCards: baseCards.length, result, settled: settledCard1 };
  }
  const settledDone: Job = {
    ...settledCard1,
    reply: { ...settledCard1.reply!, cardsSent: baseCards.length, state: "sent", code: null },
  };
  if (persist) await persist(settledDone);
  return { totalCards: baseCards.length, result, settled: settledDone };
}
