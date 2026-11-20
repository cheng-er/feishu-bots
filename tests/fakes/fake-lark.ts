import type { FeishuDeps } from "../../server/channel/feishu/feishu-channel.ts";

type Dispatcher = ReturnType<FeishuDeps["createDispatcher"]>;
type Handlers = Parameters<Dispatcher["register"]>[0];

export class FakeLark {
  readonly sent: { chatId: string; card: object; uuid: string }[] = [];
  readonly sendResults: unknown[] = [];
  botInfo: unknown = { code: 0, bot: { open_id: "bot" } };
  closeResult?: Promise<void>;
  closed = 0;
  started = 0;
  #handlers = new WeakMap<Dispatcher, Handlers>();
  #active?: Dispatcher;
  onError?: (error: Error) => void;

  readonly deps: FeishuDeps = {
    createClient: () => ({
      request: async ({ method, url }) => {
        if (method !== "GET" || url !== "/open-apis/bot/v3/info") throw new Error("Unexpected request");
        if (this.botInfo instanceof Error) throw this.botInfo;
        return this.botInfo;
      },
      im: { v1: { message: { create: async ({ params, data }) => {
        if (params.receive_id_type !== "chat_id" || data.msg_type !== "interactive") {
          throw new Error("Unexpected message type");
        }
        this.sent.push({ chatId: data.receive_id, card: JSON.parse(data.content), uuid: data.uuid });
        const result = this.sendResults.length ? this.sendResults.shift() :
          { code: 0, data: { message_id: `out-${this.sent.length}` } };
        if (result instanceof Error) throw result;
        return result;
      } } } },
    }),
    createDispatcher: () => {
      const dispatcher: Dispatcher = {
        register: handlers => this.#handlers.set(dispatcher, handlers),
      };
      return dispatcher;
    },
    createWSClient: ({ onReady, onError }) => {
      let dispatcher: Dispatcher;
      return {
        start: async ({ eventDispatcher }) => {
          dispatcher = eventDispatcher;
          this.#active = dispatcher;
          this.onError = onError;
          this.started++;
          onReady?.();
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

  async emit(rawEvent: unknown): Promise<{ acked: boolean }> {
    const handler = this.#active && this.#handlers.get(this.#active)?.["im.message.receive_v1"];
    if (!handler) return { acked: false };
    try {
      await handler(rawEvent);
      return { acked: true };
    } catch {
      return { acked: false };
    }
  }
}
