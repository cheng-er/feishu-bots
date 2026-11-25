import axios from "axios";
import { createFeishuDeps, type FeishuDeps } from "../../server/channel/feishu/feishu-channel.ts";
import { loadLark, type LarkModule } from "../../server/channel/feishu/runtime-loader.ts";

const lark = await loadLark();
type Dispatcher = InstanceType<typeof lark.EventDispatcher>;

export function wireEvent<T extends object>(event: T, eventType = "im.message.receive_v1") {
  return { schema: "2.0", header: { event_id: "event-1", event_type: eventType }, event };
}

export class FakeLark {
  readonly sent: { chatId: string; card: object; uuid: string }[] = [];
  readonly sendResults: unknown[] = [];
  onSend?: (req: { chatId: string; card: object; uuid: string }) => unknown;
  readonly patched: { messageId: string; card: object }[] = [];
  readonly patchResults: unknown[] = [];
  readonly uploaded: { imageType: string; bytes: Uint8Array; filename: string }[] = [];
  readonly uploadResults: unknown[] = [];
  botInfo: unknown = { code: 0, bot: { open_id: "bot" } };
  closeResult?: Promise<void>;
  closed = 0;
  started = 0;
  #active?: Dispatcher;
  onError?: (error: Error) => void;

  private readonly lightDeps: FeishuDeps = {
    createClient: () => ({ ...this.#cardkitClient,
      request: async ({ method, url }) => {
        if (method !== "GET" || url !== "/open-apis/bot/v3/info") throw new Error("Unexpected request");
        if (this.botInfo instanceof Error) throw this.botInfo;
        return this.botInfo;
      },
      im: { v1: { ...this.#groupImClient,
        message: {
          create: async ({ params, data }) => {
            if (params.receive_id_type !== "chat_id" || data.msg_type !== "interactive") {
              throw new Error("Unexpected message type");
            }
            const item = { chatId: data.receive_id, card: JSON.parse(data.content), uuid: data.uuid };
            this.sent.push(item);
            const custom = this.onSend ? await this.onSend(item) : undefined;
            const result = custom !== undefined ? custom : this.sendResults.length ? this.sendResults.shift() :
              { code: 0, data: { message_id: `out-${this.sent.length}` } };
            if (result instanceof Error) throw result;
            return result;
          },
          patch: async ({ path, data }) => {
            this.patched.push({ messageId: path.message_id, card: JSON.parse(data.content) });
            const result = this.patchResults.length ? this.patchResults.shift() : { code: 0 };
            if (result instanceof Error) throw result;
            return result;
          },
        },
        image: {
          create: async ({ data }) => {
            this.uploaded.push({ imageType: data.image_type, bytes: new Uint8Array(data.image), filename: "" });
            const result = this.uploadResults.length ? this.uploadResults.shift() :
              { image_key: `img-${this.uploaded.length}` };
            if (result instanceof Error) throw result;
            return result;
          },
        },
      } },
    }),
    createDispatcher: () => new lark.EventDispatcher({ loggerLevel: lark.LoggerLevel.error }),
    createWSClient: options => {
      const { onReady, onError } = options;
      this.sockets.push(options);
      let dispatcher: Dispatcher;
      return {
        start: async ({ eventDispatcher }) => {
          if (!(eventDispatcher instanceof lark.EventDispatcher)) throw new Error("Expected SDK EventDispatcher");
          dispatcher = eventDispatcher;
          this.#active = dispatcher;
          this.onError = onError;
          this.started++;
          if (this.autoReady) onReady?.();
        },
        close: ({ force }) => {
          if (!force) throw new Error("Expected forced close");
          this.closed++;
          if (this.#active === dispatcher) this.#active = undefined;
          return this.closeResult;
        },
      };
    },
  };

  // Run message creation through the production Axios dispatch guard while keeping
  // the lightweight fake's other APIs and observation hooks.
  readonly deps: FeishuDeps = {
    ...this.lightDeps,
    supportsStopGuard: true,
    createClient: (cred, signal, purpose) => {
      const client = this.lightDeps.createClient(cred, signal, purpose);
      const create = client.im.v1.message.create;
      const http = axios.create({ adapter: async config => {
        const data = JSON.parse(config.data);
        const result = await create({ params: { receive_id_type: "chat_id" }, data });
        return { status: 200, statusText: "OK", headers: {}, config, data: result };
      } });
      http.interceptors.response.use(response => response.data);
      class FakeClient {
        constructor(options: { httpInstance: { request(opts: object): Promise<unknown> } }) {
          client.im.v1.message.create = ({ data }) => options.httpInstance.request({
            method: "POST", url: "/open-apis/im/v1/messages", data,
          });
          return client as unknown as FakeClient;
        }
      }
      const sdk = { ...lark, Client: FakeClient, defaultHttpInstance: http } as unknown as LarkModule;
      return createFeishuDeps(sdk).createClient(cred, signal, purpose);
    },
  };

  autoReady = true;
  readonly sockets: Parameters<FeishuDeps["createWSClient"]>[0][] = [];
  readonly cardkitCalls: CardkitCall[] = [];
  readonly cardkitResults: unknown[] = [];
  readonly createdChats: GroupCreateCall[] = [];
  readonly createChatResults: unknown[] = [];
  readonly memberLookups: ChatMemberLookupCall[] = [];
  readonly memberResults: unknown[] = [];

  get #cardkitClient(): Pick<Client, "cardkit"> {
    return { cardkit: { v1: {
      card: {
        create: async ({ data }) => this.#cardkit("create", null, null, data),
        update: async ({ path, data }) => this.#cardkit("update", path.card_id, null, data),
        settings: async ({ path, data }) => this.#cardkit("settings", path.card_id, null, data),
      },
      cardElement: {
        content: async ({ path, data }) => this.#cardkit("content", path.card_id, path.element_id, data),
      },
    } } };
  }

  #cardkit(op: CardkitOp, cardId: string | null, elementId: string | null, body: unknown) {
    this.cardkitCalls.push({ op, cardId, elementId, body });
    const result = this.cardkitResults.length
      ? this.cardkitResults.shift()
      : op === "create"
      ? { code: 0, data: { card_id: `card_${this.cardkitCalls.filter(call => call.op === "create").length}` } }
      : { code: 0, data: {} };
    if (result instanceof Error) throw result;
    return result;
  }

  get #groupImClient(): {
    chat: {
      create(options: { params: Record<string, unknown>; data: Record<string, unknown> }): Promise<unknown>;
    };
    chatMembers: {
      get(options: { path: { chat_id: string }; params: Record<string, unknown> }): Promise<unknown>;
    };
  } {
    return {
      chat: {
        create: async ({ params, data }) => {
          this.createdChats.push({ params, data });
          const result = this.createChatResults.length
            ? this.createChatResults.shift()
            : { code: 0, data: { chat_id: `oc_created_${this.createdChats.length}`, external: false } };
          if (result instanceof Error) throw result;
          return result;
        },
      },
      chatMembers: {
        get: async ({ path, params }) => {
          this.memberLookups.push({ chatId: path.chat_id, params });
          const result = this.memberResults.length
            ? this.memberResults.shift()
            : { code: 0, data: { items: [], has_more: false } };
          if (result instanceof Error) throw result;
          return result;
        },
      },
    };
  }

  captureDelivery() {
    const dispatcher = this.#active;
    if (!dispatcher) throw new Error("No active dispatcher");
    return (raw: ReturnType<typeof wireEvent>) => dispatcher.invoke(raw, { needCheck: false });
  }

  async invoke(rawEvent: ReturnType<typeof wireEvent>): Promise<unknown> {
    return this.captureDelivery()(rawEvent);
  }

  invokeMembership(type: MembershipType, eventId: string, chatId: string): Promise<unknown> {
    return this.invoke(wireMembership(type, eventId, chatId));
  }

  async emit(rawEvent: ReturnType<typeof wireEvent>): Promise<{ acked: boolean }> {
    try {
      await this.invoke(rawEvent);
      return { acked: true };
    } catch {
      return { acked: false };
    }
  }
}

type MembershipType = "im.chat.member.bot.added_v1" | "im.chat.member.bot.deleted_v1";

export function wireMembership(eventType: MembershipType, eventId: string, chatId: string) {
  return {
    schema: "2.0",
    header: {
      event_id: eventId, event_type: eventType, create_time: "1700000000000",
      token: "test-token", app_id: "test-app", tenant_key: "test-tenant",
    },
    event: {
      chat_id: chatId, operator_id: { open_id: "operator", union_id: "union", user_id: "user" },
      external: false, operator_tenant_key: "test-tenant", name: "Example group",
    },
  };
}

export function wireCardAction(
  value: unknown,
  opts?: { openId?: string; chatId?: string; messageId?: string; eventId?: string },
) {
  return {
    schema: "2.0",
    header: { event_id: opts?.eventId ?? "card-1", event_type: "card.action.trigger" },
    event: {
      operator: { open_id: opts?.openId ?? "owner" },
      action: { value, tag: "button" },
      context: { open_chat_id: opts?.chatId ?? "chat", open_message_id: opts?.messageId ?? "om_1" },
    },
  };
}

// Keep this below line 65: the docs template references that createDispatcher line.
type Client = ReturnType<FeishuDeps["createClient"]>;
export type CardkitOp = "create" | "update" | "settings" | "content";
export type CardkitCall = {
  op: CardkitOp;
  cardId: string | null;
  elementId: string | null;
  body: any;
};
export type GroupCreateCall = { params: Record<string, unknown>; data: Record<string, unknown> };
export type ChatMemberLookupCall = { chatId: string; params: Record<string, unknown> };
