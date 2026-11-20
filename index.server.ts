import type { PluginServerContext } from "@getpaseo/plugin/server";
import { registerStatus } from "./server/rpc/register.ts";

export default function contribute(server: PluginServerContext) {
  return registerStatus(server);
}
