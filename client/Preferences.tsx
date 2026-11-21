import { useSettings } from "@getpaseo/plugin/client";
import { Loading, SettingsAction, SettingsCard, SettingsSection, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { preferences, type Locale } from "../shared/settings.ts";
import { zhCN } from "../shared/i18n/zh-CN.ts";
import { useMessages } from "./messages.ts";

export function Preferences({ refresh }: { refresh(): void }) {
  const t = useMessages(), settings = useSettings(preferences);
  const saved = (success: boolean) => { if (success) refresh(); };
  return <SettingsSection title={t("prefs")}><SettingsCard>
    {settings.status === "loading" ? <Loading /> : settings.status === "ready" ?
      <SettingsSelect<Locale> label={t("language")} hint={t("langHint")} value={settings.values.locale} disabled={settings.saving}
        error={settings.saveError ? t("savePrefs") : null} options={[{ label: t("english"), value: "en" }, { label: zhCN.chinese, value: "zh-CN" }]}
        onValueChange={locale => { void settings.save({ locale }, settings.revision).then(saved); }} /> :
      <SettingsAction label={t(settings.status === "invalid" ? "invalidPrefs" : "loadPrefs")} error={settings.saveError ? t("savePrefs") : null}
        actionLabel={t(settings.status === "invalid" ? "reset" : "reload")} disabled={settings.saving}
        onPress={() => { if (settings.status === "invalid") void settings.reset().then(saved); else void settings.reload(); }} />}
  </SettingsCard></SettingsSection>;
}
