import axios, { type InternalAxiosRequestConfig } from "axios";
import { createFeishuDeps, type FeishuDeps } from "../../../server/channel/feishu/feishu-channel.ts";
import type { LarkModule } from "../../../server/channel/feishu/runtime-loader.ts";
import type { FakeClock } from "../../fakes/fake-clock.ts";

type Handler = (raw: unknown) => Promise<unknown>;

export class FakeG4Feishu {
  pinOperatorId = "bot";
  pinOperatorType = "open_id";
  pinListCode = 0;
  pinCreateCode = 0;
  pinListTimeout = false;
  readonly sent: { chatId: string; card: any; uuid: string }[] = [];
  readonly patched: { messageId: string; card: any }[] = [];
  readonly pinOps: ("list" | "create" | "delete")[] = [];
  readonly pins = new Map<string, Set<string>>();
  readonly handlers?: Record<string, Handler>;
  private currentChat = "";
  private messageCount = 0;
  private readonly clock?: FakeClock;
  private readonly guarded: FeishuDeps;

  constructor(clock: FakeClock, sdk: LarkModule) {
    this.clock = clock;
    const http = axios.create({ adapter: async config => ({
      status: 200, statusText: "OK", headers: {}, config, data: await this.dispatch(config),
    }) });
    http.interceptors.response.use(response => response.data);
    this.guarded = createFeishuDeps({ ...sdk, defaultHttpInstance: http });
  }

  private async dispatch(config: InternalAxiosRequestConfig) {
    const url = config.url ?? "";
    if (url.includes("/auth/")) return { code: 0, tenant_access_token: "fixture-token", expire: 7200 };
    const { message, pin } = this.client().im.v1;
    if (config.method === "post" && url.endsWith("/im/v1/messages")) {
      return message.create({ data: JSON.parse(config.data) });
    }
    if (config.method === "post" && url.endsWith("/im/v1/pins")) {
      return pin.create({ data: JSON.parse(config.data) });
    }
    const id = url.split("/").at(-1)!;
    if (config.method === "patch" && url.includes("/im/v1/messages/")) {
      return message.patch({ path: { message_id: id }, data: JSON.parse(config.data) });
    }
    if (config.method === "delete" && url.includes("/im/v1/pins/")) {
      return pin.delete({ path: { message_id: id } });
    }
    throw new Error("Unexpected guarded fixture request");
  }

  private chatPins(chatId: string): Set<string> {
    const pins = this.pins.get(chatId) ?? new Set<string>();
    this.pins.set(chatId, pins);
    return pins;
  }

  private client() {
    const fake = this;
    return {
      request: async ({ method, url }: { method: string; url: string }) => {
        if (method === "GET" && url === "/open-apis/bot/v3/info") {
          return { code: 0, bot: { open_id: "bot", app_name: "Synthetic bot" } };
        }
        throw new Error("Unexpected request");
      },
      im: {
        v1: {
          chat: {
            get: async () => ({ code: 0, data: { chat_mode: "group", name: "Synthetic group" } }),
          },
          message: {
            create: async ({ data }: { data: { receive_id: string; content: string; uuid: string } }) => {
              fake.currentChat = data.receive_id;
              fake.sent.push({ chatId: data.receive_id, card: JSON.parse(data.content), uuid: data.uuid });
              fake.messageCount++;
              return { code: 0, data: { message_id: `om_${fake.messageCount}` } };
            },
            patch: async ({ path, data }: { path: { message_id: string }; data: { content: string } }) => {
              fake.patched.push({ messageId: path.message_id, card: JSON.parse(data.content) });
              return { code: 0, data: {} };
            },
          },
          image: { create: async () => ({ code: 0, data: { image_key: "img" } }) },
          pin: {
            list: async () => {
              fake.pinOps.push("list");
              if (fake.pinListTimeout) throw new Error("fixture timeout");
              if (fake.pinListCode) return { code: fake.pinListCode };
              const ids = [...fake.chatPins(fake.currentChat)];
              return {
                code: 0,
                data: {
                  items: ids.map(message_id => ({
                    message_id, operator_id: fake.pinOperatorId, operator_id_type: fake.pinOperatorType,
                    create_time: "1767225600000",
                  })),
                  has_more: false,
                },
              };
            },
            create: async ({ data }: { data: { message_id: string } }) => {
              fake.pinOps.push("create");
              if (fake.pinCreateCode) return { code: fake.pinCreateCode };
              fake.chatPins(fake.currentChat).add(data.message_id);
              return { code: 0, data: {} };
            },
            delete: async ({ path }: { path: { message_id: string } }) => {
              fake.pinOps.push("delete");
              for (const pins of fake.pins.values()) pins.delete(path.message_id);
              return { code: 0, data: {} };
            },
          },
        },
      },
      cardkit: {
        v1: {
          card: {
            create: async () => ({ code: 0, data: { card_id: "card_1" } }),
            update: async () => ({ code: 0, data: {} }),
            settings: async () => ({ code: 0, data: {} }),
          },
          cardElement: { content: async () => ({ code: 0, data: {} }) },
        },
      },
    };
  }

  readonly deps: FeishuDeps = {
    createClient: (cred, signal, purpose) => purpose === "stopReceipt"
      ? this.guarded.createClient(cred, signal, purpose)
      : this.client() as never,
    createDispatcher: () => ({
      register: (handlers: Record<string, Handler>) => {
        this.handlers = handlers;
        return handlers;
      },
    }) as never,
    createWSClient: options => ({
      start: async () => { options.onReady?.(); },
      close: () => {},
    }),
    now: () => Date.parse(this.clock?.now() ?? new Date().toISOString()),
  };

  async invokeMessage(raw: unknown): Promise<unknown> {
    const handler = this.handlers?.["im.message.receive_v1"];
    if (!handler) throw new Error("No message handler");
    return handler(raw);
  }

  async invokeAction(raw: unknown): Promise<any> {
    const handler = this.handlers?.["card.action.trigger"];
    if (!handler) throw new Error("No card action handler");
    return handler(raw);
  }

  overviewCard(): any {
    return this.sent[0].card;
  }
}

export function messageEvent(id: string, text: string, chatId: string, openId: string, createdAt = "2026-01-01T00:00:00.000Z") {
  return {
    schema: "2.0",
    header: { event_id: `event-${id}`, event_type: "im.message.receive_v1" },
    event: {
      sender: { sender_id: { open_id: openId }, sender_type: "user" },
      message: {
        message_id: id,
        chat_id: chatId,
        chat_type: "group",
        message_type: "text",
        create_time: String(Date.parse(createdAt)),
        content: JSON.stringify({ text }),
      },
    },
  };
}
