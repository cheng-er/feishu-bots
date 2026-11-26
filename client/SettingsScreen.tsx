import type { PluginHostProps } from "@getpaseo/plugin/client";
import { View } from "react-native";
import { BotStatusList } from "./BotStatusList.tsx";
import { Bindings } from "./Bindings.tsx";
import { Connection } from "./Connection.tsx";
import { useDashboard } from "./hooks.ts";
import { Preferences } from "./Preferences.tsx";

export function SettingsScreen({ theme, layout }: PluginHostProps) {
  const data = useDashboard();
  return <View style={{ gap: layout.compact ? 20 : 28, paddingBottom: 24 }}>
    <BotStatusList colors={theme.colors} compact={layout.compact} />
    <Connection data={data} colors={theme.colors} compact={layout.compact} />
    <Bindings data={data} colors={theme.colors} compact={layout.compact} />
    <Preferences refresh={data.refresh} />
  </View>;
}
