import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { createFeishuDeps } from "../../server/channel/feishu/feishu-channel.ts";
import { loadLark } from "../../server/channel/feishu/runtime-loader.ts";
import { FakeLark } from "./fake-lark.ts";

type WireRequest = { path: string; data: Record<string, string>; signal: AbortSignal };
type Response = { body: unknown; status?: number };
export class FakeLarkHttp extends FakeLark {
  readonly requests: WireRequest[] = [];
  readonly clients: object[] = [];
  token: (req: WireRequest) => Response | Promise<Response> =
    () => ({ body: { code: 0, tenant_access_token: "fake-token", expire: 7200 } });
  info: () => Response | Promise<Response> = () => ({ body: { code: 0, bot: { open_id: "bot", app_name: "Test bot" } } });
  chat: (req: WireRequest) => Response | Promise<Response> = req => ({ body: { code: 0, data: { name: req.path.split("/").pop() } } });

  async install(t: TestContext) {
    const sdk = await loadLark();
    const http = sdk.defaultHttpInstance;
    // Install below Axios serialization and above the network. The SDK's own
    // response interceptor, token manager and generated chat method all run.
    const interceptor = http.interceptors.request.use(config => {
      config.adapter = async wire => {
        const origin = "https://open.feishu.cn";
        if (!wire.url?.startsWith(origin + "/")) throw Error("Unexpected SDK origin");
        const path = wire.url.slice(origin.length);
        const req = { path, data: JSON.parse(wire.data || "{}"), signal: wire.signal as AbortSignal };
        this.requests.push(req);
        if (!path.endsWith("/tenant_access_token/internal")) {
          assert.equal(wire.headers.Authorization, "Bearer fake-token");
        }
        let result: Response;
        if (path.endsWith("/tenant_access_token/internal")) result = await this.token(req);
        else if (path.endsWith("/bot/v3/info")) result = await this.info();
        else if (path.includes("/im/v1/chats/")) result = await this.chat(req);
        else if (path.endsWith("/im/v1/messages")) {
          this.sent.push({ chatId: req.data.receive_id, uuid: req.data.uuid, card: JSON.parse(req.data.content) });
          result = { body: this.sendResults.shift() ?? { code: 0, data: { message_id: "out" } } };
        } else throw Error("Unexpected SDK request");
        const response = { data: JSON.stringify(result.body), headers: {}, statusText: "", status: result.status ?? 200, config: wire };
        if (response.status >= 400) throw Object.assign(Error("HTTP"), { config: wire, response });
        return response;
      };
      return config;
    });
    t.after(() => http.interceptors.request.eject(interceptor));
    const real = createFeishuDeps(sdk);
    return { ...this.deps, createClient: (...args: Parameters<typeof real.createClient>) => {
      const client = real.createClient(...args);
      this.clients.push(client);
      return client;
    } };
  }
}
