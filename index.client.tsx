import { type PluginClientContext, defineTranslations, useTranslation } from "@getpaseo/plugin/client";
import { Text, View } from "react-native";
import { en } from "./shared/i18n/en.ts";
import { zhCN } from "./shared/i18n/zh-CN.ts";

const messages = defineTranslations({ resources: { en, "zh-CN": zhCN } });

function SettingsScreen() {
  const { t } = useTranslation(messages);
  return <View><Text>{t("status")}</Text></View>;
}

export default function contribute(client: PluginClientContext) {
  return client.addSettingsScreen({
    id: "settings", title: messages.message("title"), icon: "MessagesSquare", Component: SettingsScreen,
  });
}
