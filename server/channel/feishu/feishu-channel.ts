import type { MembershipEvent, NormalizedMessage, SendResult } from "../../core/types.ts";
import { UserFacingError } from "../../../shared/errors.ts";
import { logDiagnostic } from "../../diag/log.ts";
import { normalizeEvent, normalizeMembership } from "./normalize.ts";
import type { LarkModule } from "./runtime-loader.ts";

type Credentials = { appId: string; appSecret: string };
type Handler = (raw: unknown) => Promise<void>;
interface DispatcherLike {
  register(handlers: {
    "im.message.receive_v1": Handler;
    "im.chat.member.bot.added_v1": Handler;
    "im.chat.member.bot.deleted_v1": Handler;
  }): unknown;
}
interface WSClientLike {
  start(options: { eventDispatcher: DispatcherLike }): Promise<void>;
  close(options: { force: boolean }): void | Promise<void>;
}
interface ClientLike {
  request(options: { method: "GET"; url: string }): Promise<unknown>;
  im: { v1: { message: { create(options: {
    params: { receive_id_type: "chat_id" };
    data: { receive_id: string; msg_type: "interactive"; content: string; uuid: string };
  }): Promise<unknown> } } };
}
export interface FeishuDeps {
  createClient(cred: Credentials): ClientLike;
  createWSClient(cred: Credentials & { onError?(error: Error): void; onReady?(): void }): WSClientLike;
  createDispatcher(): DispatcherLike;
  reconnectDelaysMs?: number[];
  now?(): number;
}

export function createFeishuDeps(lark: LarkModule, timeoutMs = 15_000): FeishuDeps {
  // Delegate through the SDK's own interceptors, including token requests
  // and its $return_headers response mode. Leave shared Axios defaults alone.
  type HttpInstance = NonNullable<ConstructorParameters<LarkModule["Client"]>[0]["httpInstance"]>;
  // Its response interceptor unwraps AxiosResponse before returning to Client.
  const http = lark.defaultHttpInstance as HttpInstance;
  const httpInstance: HttpInstance = {
    request: opts => http.request({ ...opts, timeout: timeoutMs }),
    get: (url, opts) => http.get(url, { ...opts, timeout: timeoutMs }),
    delete: (url, opts) => http.delete(url, { ...opts, timeout: timeoutMs }),
    head: (url, opts) => http.head(url, { ...opts, timeout: timeoutMs }),
    options: (url, opts) => http.options(url, { ...opts, timeout: timeoutMs }),
    post: (url, data, opts) => http.post(url, data, { ...opts, timeout: timeoutMs }),
    put: (url, data, opts) => http.put(url, data, { ...opts, timeout: timeoutMs }),
    patch: (url, data, opts) => http.patch(url, data, { ...opts, timeout: timeoutMs }),
  };
  // SDK error logging can include request bodies. Route only a fixed code.
  const options = {
    loggerLevel: lark.LoggerLevel.error,
    logger: {
      error: () => logDiagnostic("FEISHU_UNAVAILABLE"),
      warn: () => {}, info: () => {}, debug: () => {}, trace: () => {},
    },
  };
  return {
    createClient: cred => new lark.Client({ ...cred, ...options, httpInstance }),
    createWSClient: cred => new lark.WSClient({ ...cred, ...options }),
    createDispatcher: () => new lark.EventDispatcher(options),
  };
}

function fields(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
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

function classify(value: unknown, failed: boolean, now: () => number): SendResult {
  const outer = fields(value);
  const response = fields(outer.response);
  const body = response.data === undefined ? outer : fields(response.data);
  const { code } = body;
  if (response.status === 429 || outer.status === 429 || code === 230020 || code === 99991400) {
    return { kind: "rate_limited", retryAfterMs: retryDelay(response.headers ?? outer.headers, now) };
  }
  if (typeof code === "number" && code !== 0) return { kind: "rejected", code: `FEISHU_${code}` };
  const id = fields(body.data).message_id;
  if (!failed && code === 0 && typeof id === "string" && id) return { kind: "sent", messageId: id };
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

export class FeishuChannel {
  readonly #cred: Credentials;
  readonly #deps: FeishuDeps;
  readonly #client: ClientLike;
  #session?: { dispatcher: DispatcherLike; socket?: WSClientLike; retries: number; timer?: NodeJS.Timeout };
  #openId: string | null = null;

  constructor(cred: Credentials, deps: FeishuDeps) {
    this.#cred = cred;
    this.#deps = deps;
    this.#client = deps.createClient(cred);
  }

  botOpenId(): string | null {
    return this.#openId;
  }

  async start(
    onMessage: (m: NormalizedMessage) => Promise<void>,
    onMembership?: (event: MembershipEvent) => Promise<void>,
  ): Promise<void> {
    if (this.#session) throw new UserFacingError("INTERNAL");
    const session = { dispatcher: this.#deps.createDispatcher(), retries: 0 };
    this.#session = session;
    try {
      let id: unknown;
      try {
        const info = fields(await this.#client.request({ method: "GET", url: "/open-apis/bot/v3/info" }));
        if (info.code === 0) id = fields(info.bot).open_id;
      } catch {
        // The connection can receive messages even when bot info is unavailable.
      }
      if (this.#session !== session) return;
      this.#openId = typeof id === "string" && id ? id : null;
      if (!this.#openId) logDiagnostic("FEISHU_UNAVAILABLE");
      const handleMembership: Handler = async raw => {
        if (this.#session !== session) throw new Error("Feishu channel stopped");
        const event = normalizeMembership(raw);
        if (event) await onMembership?.(event);
      };
      session.dispatcher.register({
        "im.message.receive_v1": async raw => {
          if (this.#session !== session) throw new Error("Feishu channel stopped");
          const message = normalizeEvent(raw, this.#openId);
          if (message) await onMessage(message);
        },
        "im.chat.member.bot.added_v1": handleMembership,
        "im.chat.member.bot.deleted_v1": handleMembership,
      });
      await this.#connect();
    } catch (error) {
      if (this.#session === session) await this.stop();
      throw error;
    }
  }

  async #connect(): Promise<void> {
    const session = this.#session;
    if (!session) return;
    const socket = this.#deps.createWSClient({
      ...this.#cred,
      onReady: () => { if (session.socket === socket) session.retries = 0; },
      onError: () => {
        if (this.#session === session && session.socket === socket) this.#retry();
      },
    });
    session.socket = socket;
    await socket.start({ eventDispatcher: session.dispatcher });
  }

  #retry() {
    const session = this.#session;
    if (!session || session.timer) return;
    logDiagnostic("FEISHU_UNAVAILABLE");
    const delays = this.#deps.reconnectDelaysMs ?? [1000, 3000, 10000, 30000];
    if (!delays.length) return;
    const delay = delays[Math.min(session.retries++, delays.length - 1)];
    session.timer = setTimeout(async () => {
      try {
        if (session.socket) await closeSocket(session.socket);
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

  async stop(): Promise<void> {
    const session = this.#session;
    this.#session = undefined;
    this.#openId = null;
    clearTimeout(session?.timer);
    if (session?.socket) await closeSocket(session.socket);
  }

  async sendCard(chatId: string, card: object, uuid: string): Promise<SendResult> {
    const data = { receive_id: chatId, msg_type: "interactive" as const, content: JSON.stringify(card), uuid };
    const now = this.#deps.now ?? Date.now;
    try {
      const result = await this.#client.im.v1.message.create({ params: { receive_id_type: "chat_id" }, data });
      return classify(result, false, now);
    } catch (error) {
      return classify(error, true, now);
    }
  }
}
