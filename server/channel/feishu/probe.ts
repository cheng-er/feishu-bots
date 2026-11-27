import { UserFacingError } from "../../core/errors.ts";
import type { Credentials } from "../../store/secret-store.ts";
import type { TimerClock } from "../../paseo/deadline.ts";
import { botName, fields, type FeishuDeps } from "./feishu-channel.ts";

const rateLimited = (code: unknown) => code === 99991400 || code === 230020;

function classifyFailure(error: unknown) {
  const response = fields(fields(error).response);
  const status = response.status;
  const token = error instanceof Error && /^failed to get tenant_access_token, code: (\d+),/.exec(error.message);
  const code = token ? Number(token[1]) : fields(response.data).code;
  if (typeof status === "number" && (status >= 500 || status === 408)) return "FEISHU_UNAVAILABLE";
  if (status === 429 || rateLimited(code)) return "FEISHU_RATE_LIMIT";
  const url = fields(fields(error).config).url;
  const tokenRequest = typeof url === "string" && url.endsWith("/auth/v3/tenant_access_token/internal");
  if ((token && code !== 0) || (tokenRequest && typeof status === "number" && status >= 400)) return "FEISHU_AUTH";
  return typeof code === "number" && code !== 0 ? "FEISHU_REJECTED" : "FEISHU_UNAVAILABLE";
}

export async function probe(cred: Credentials, deps: FeishuDeps, clock: TimerClock, lifetime: AbortSignal, requireBot = false) {
  const deadline = new AbortController();
  const signal = AbortSignal.any([deadline.signal, lifetime]);
  const timer = clock.setTimeout(() => deadline.abort(), 10_000);
  try {
    const client = deps.createClient(cred, signal);
    const info = fields(await client.request({ method: "GET", url: "/open-apis/bot/v3/info" }));
    if (rateLimited(info.code)) throw new UserFacingError("FEISHU_RATE_LIMIT");
    if (info.code !== 0) throw new UserFacingError("FEISHU_REJECTED");
    if (requireBot) {
      const id = fields(info.bot ?? fields(info.data).bot).open_id;
      if (typeof id !== "string" || !id) throw new UserFacingError("FEISHU_REJECTED");
    }
    return botName(info);
  } catch (error) {
    if (lifetime.aborted) throw new UserFacingError("STOPPED");
    if (error instanceof UserFacingError) throw error;
    throw new UserFacingError(classifyFailure(error));
  } finally {
    clock.clearTimeout(timer);
  }
}
