import type { PluginClientContext } from "@getpaseo/plugin/client";
import { messages } from "./client/messages.ts";
import { SettingsScreen } from "./client/SettingsScreen.tsx";

export default function contribute(client: PluginClientContext) {
  const label = { title: messages.message("title"), icon: "MessagesSquare" } as const;
  const screen = client.addSettingsScreen({ ...label, id: "settings", Component: SettingsScreen });
  const command = client.addCommandCenterItem({ ...label, id: "settings", context: "global", onSelect: context => context.openSettings("settings") });
  return async () => { await command(); await screen(); };
}
