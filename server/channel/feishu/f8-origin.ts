import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { UserFacingError } from "../../core/errors.ts";

function isOutside(base: string, path: string) {
  const difference = relative(base, path);
  return difference === ".." || difference.startsWith(".." + sep) || isAbsolute(difference);
}

function isIsolatedHome(home: string | undefined) {
  if (!home || !isAbsolute(home) || (process.platform === "win32" && parse(home).root.length === 1)) return false;
  const path = resolve(home);
  const defaultHome = join(homedir(), ".paseo");
  if (!isOutside(defaultHome, path)) return false;
  try {
    let actualDefault = defaultHome;
    try {
      actualDefault = realpathSync.native(defaultHome);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
    }
    const actual = realpathSync.native(path);
    return isOutside(actualDefault, actual) && statSync(actual).isDirectory();
  } catch {
    return false;
  }
}

export function readF8Origin(): string | undefined {
  const origin = process.env.FEISHU_BOTS_F8_ORIGIN;
  if (origin === undefined) return undefined;
  const port = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/.exec(origin);
  if (!port || Number(port[1]) > 65_535) {
    throw new UserFacingError("INTERNAL", "Invalid F8 Feishu origin");
  }
  if (!isIsolatedHome(process.env.PASEO_HOME?.trim())) {
    throw new UserFacingError("INTERNAL", "F8 Feishu requires an isolated PASEO_HOME");
  }
  return origin;
}

export function validateF8Credentials(appId: string, appSecret: string) {
  if (!/^cli_f8f8f8f8[0-9a-f]{8}$/.test(appId) || !appSecret.startsWith("F8-SYNTHETIC-")) {
    throw new UserFacingError("FEISHU_AUTH");
  }
}

export function validateF8SocketUrl(url: unknown, origin: string) {
  // Require a literal loopback authority. URL alone accepts shorthand IPv4,
  // omitted slashes and backslashes in the authority.
  const socketUrl = /^ws:\/\/127\.0\.0\.1(?::([1-9][0-9]{0,4}))?(?:[/?][^#\\\s]*)?$/;
  const endpoint = typeof url === "string" ? socketUrl.exec(url) : null;
  const originPort = new URL(origin).port || "80";
  if (!endpoint || (endpoint[1] ?? "80") !== originPort) {
    throw new UserFacingError("FEISHU_UNAVAILABLE", "Invalid F8 Feishu WebSocket endpoint");
  }
}
