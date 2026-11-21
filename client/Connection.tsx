import { useRef, useState } from "react";
import { useRpc } from "@getpaseo/plugin/client";
import { ExternalLink, Loading, SettingsCard, SettingsInput, SettingsRow, SettingsSection, useToast, type SettingsInputHandle } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import { connectionRestart, credentialsClear, credentialsSave, credentialsTest } from "../shared/contracts.ts";
import { Actions, Button, Confirmation, Notice, type Colors } from "./controls.tsx";
import { useAction, type Dashboard } from "./hooks.ts";
import { useMessages } from "./messages.ts";
import { credentialInput, errorKey, states } from "./model.ts";

export function Connection({ data, colors, compact }: { data: Dashboard; colors: Colors; compact: boolean }) {
  const t = useMessages(), toast = useToast();
  const test = useRpc(credentialsTest), save = useRpc(credentialsSave), clear = useRpc(credentialsClear), restart = useRpc(connectionRestart);
  const { busy, error, run } = useAction(data.refresh);
  const [draftId, setId] = useState<string | null>(null), [secret, setSecret] = useState("");
  const secretField = useRef<SettingsInputHandle>(null);
  const [confirm, setConfirm] = useState<"clear" | "switch" | null>(null), [details, setDetails] = useState(false);
  const saved = data.credentials.value, appId = draftId ?? saved?.appId ?? "";
  const input = credentialInput(appId, secret, saved?.appId);
  const state = data.connection.value, badge = state && states[state.state];
  const problem = error ?? data.credentials.error ?? data.connection.error ?? state?.code;
  function eraseSecret() { secretField.current?.replaceText(""); setSecret(""); }
  function submit() {
    if (!input) return;
    void run("save", () => save(input), () => { eraseSecret(); setId(input.appId); toast.show(t("saved"), { variant: "success" }); });
  }
  return <SettingsSection title={t("connection")}><SettingsCard>
    <SettingsRow label={t("connectionState")} hint={saved?.botName ?? undefined}>
      {badge ? <View style={{ flexDirection: "row", gap: 7, alignItems: "center" }}>
        <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: colors[badge[1]] }} />
        <Text style={{ color: colors.foreground, fontWeight: "600" }}>{t(badge[0])}</Text></View> : !data.connection.error && <Loading />}
    </SettingsRow>
    {saved && <><SettingsInput key={saved.appId ?? "new"} label={t("appId")} placeholder="cli_…" initialValue={appId} onChangeText={setId} disabled={!!busy} />
      <SettingsInput ref={secretField} label={t("appSecret")} secureTextEntry onChangeText={setSecret} disabled={!!busy}
        placeholder={saved.secretHint ? t("retainHint", { hint: saved.secretHint }) : t(saved.configured ? "retain" : "enterSecret")} />
      <View style={{ padding: 14, gap: 10 }}><Actions compact={compact}>
        <Button colors={colors} label={t(busy === "test" ? "testing" : "test")} disabled={!input || !!busy} onPress={() => {
          if (input) void run("test", () => test(input), result => toast.show(result.botName ? t("testedName", { name: result.botName }) : t("tested"), { variant: "success" }));
        }} />
        <Button colors={colors} kind="primary" label={t(busy === "save" ? "saving" : "save")} disabled={!input || !!busy || (!data.list.value && !!saved.appId && appId !== saved.appId)} onPress={() => {
          if (saved.appId && appId !== saved.appId && data.list.value?.bindings.length) setConfirm("switch"); else submit();
        }} />
      </Actions></View></>}
    {problem && <View style={{ paddingHorizontal: 14, paddingVertical: 10 }}><Notice color={colors.statusDanger}>{t(errorKey(problem))}</Notice></View>}
    {saved?.configured && <View style={{ padding: 14 }}><Actions compact={compact}>
      <Button colors={colors} label={t(busy === "restart" ? "working" : "reconnect")} disabled={!!busy} onPress={() => void run("restart", () => restart({}), () => toast.show(t("restarted")))} />
      <Button colors={colors} kind="danger" label={t(busy === "clear" ? "working" : "removeCredentials")} disabled={!!busy} onPress={() => setConfirm("clear")} /></Actions></View>}
  </SettingsCard>
  <View style={{ flexDirection: compact ? "column" : "row", justifyContent: "space-between", gap: 8, marginTop: 8 }}>
    <ExternalLink href="https://open.feishu.cn/document/develop-an-echo-bot/introduction">{t("guide")}</ExternalLink>
    <Pressable accessibilityRole="button" accessibilityState={{ expanded: details }} onPress={() => setDetails(!details)}><Text style={{ color: colors.foregroundMuted }}>{t("setup")} {details ? "▴" : "▾"}</Text></Pressable>
  </View>
  {details && <SettingsCard><SettingsRow label={t("permissions")} hint={t("scopes")} /><SettingsRow label={t("events")} hint={t("eventNames")} /><Notice color={colors.foregroundMuted}>{t("setupHint")}</Notice></SettingsCard>}
  {confirm && <Confirmation colors={colors} compact={compact} title={t(confirm === "clear" ? "clearQuestion" : "switchQuestion")} body={t(confirm === "clear" ? "clearBody" : "switchBody")}
    confirm={t(confirm === "clear" ? "removeCredentials" : "save")} onClose={() => setConfirm(null)} onConfirm={() => {
      setConfirm(null);
      if (confirm === "switch") submit(); else void run("clear", () => clear({}), () => { eraseSecret(); setId(null); toast.show(t("cleared")); });
    }} />}
  </SettingsSection>;
}
