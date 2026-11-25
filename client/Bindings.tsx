import { useEffect, useState } from "react";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { copyText, Loading, SettingsCard, SettingsRow, SettingsSection, SettingsSelect, useToast } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import { bindingsRemove, pairingCancel, pairingCreate, type F6OperationView } from "../shared/contracts.ts";
import { Actions, Button, Confirmation, Notice, type Colors } from "./controls.tsx";
import { GroupCreation, hasAgentInFlightF6, mergeObservedOperations } from "./GroupCreation.tsx";
import { type Dashboard, useAction } from "./hooks.ts";
import { messages } from "./messages.ts";
import { agentOptions, bindingTime, canPair, countdown, errorKey, newestFirst, pairingHint, secondsLeft, shortId } from "./model.ts";

type List = NonNullable<Dashboard["list"]["value"]>;
type Code = { agentId: string; pairCode: string; expiresAt: string; previous?: List };

export function Bindings({ data, colors, compact }: { data: Dashboard; colors: Colors; compact: boolean }) {
  const { t, locale } = useTranslation(messages), toast = useToast();
  const connected = data.connection.value?.state === "running";
  const hint = pairingHint(connected, data.credentials.value?.configured === true);
  const groups = agentOptions(data.agents.value?.agents ?? []);
  const names = new Map(groups.map(group => [group.key, group.title ?? shortId(group.key)]));
  const [choice, setChoice] = useState("");
  const selected = names.has(choice) ? choice : groups[0]?.key ?? "";

  const [code, setCode] = useState<Code | null>(null), [now, setNow] = useState(Date.now);
  const [target, setTarget] = useState<List["bindings"][number] | null>(null);
  const [f6Busy, setF6Busy] = useState(false);
  const [f6ObservedOps, setF6ObservedOps] = useState<readonly F6OperationView[]>([]);
  const list = data.list.value, rows = newestFirst(list?.bindings ?? []);
  const create = useRpc(pairingCreate), cancel = useRpc(pairingCancel), remove = useRpc(bindingsRemove);
  const { busy, error, run } = useAction(data);
  const f6Ops = mergeObservedOperations(data.f6?.value?.operations, f6ObservedOps);
  const f6InFlight = hasAgentInFlightF6(f6Ops, selected);
  const anyBusy = !!busy || f6Busy;
  const ticking = !!code || !!list?.pairings.length;
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now()); const interval = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(interval);
  }, [ticking]);
  useEffect(() => {
    if (code && list && list !== code.previous && secondsLeft(code.expiresAt, Date.now()) && !list.pairings.some(row => row.agentId === code.agentId && row.expiresAt === code.expiresAt)) setCode(null);
  }, [code, list]);
  const current = code?.agentId === selected ? code : null;
  const remaining = current ? secondsLeft(current.expiresAt, now) : 0;
  const chat = (row: List["bindings"][number]) => row.chatName || t("chatId", { id: shortId(row.chatId) });
  const bindingByAgent = new Map(rows.map(row => [row.agentId, row]));
  const pending = list?.pairings.filter(row => secondsLeft(row.expiresAt, now) > 0) ?? [];
  const revoke = (agentId: string) => void run("revoke", () => cancel({ agentId }), () => {
    setCode(old => old?.agentId === agentId ? null : old); toast.show(t("revoked"));
  });
  const problem = error ?? data.agents.error ?? data.list.error;
  return <><SettingsSection title={t("pairSection")}><SettingsCard>
    {data.agents.value?.truncated && <Notice color={colors.statusWarning}>{t("agentLimit")}</Notice>}
    {groups.length ? <SettingsSelect label={t("agentLabel")} hint={bindingByAgent.has(selected) ? t("moveHint") : undefined}
      value={selected} options={groups.map(group => { const bound = bindingByAgent.get(group.key); return { value: group.key, label: names.get(group.key) + (bound ? " · " + chat(bound) : "") }; })}
      onValueChange={setChoice} disabled={anyBusy} /> : data.agents.value ? <SettingsRow label={t("noAgents")} /> : !data.agents.error && <Loading />}
    <View style={{ width: "100%", padding: 14, gap: 12 }}>
      {current && <View style={{ gap: 6, padding: 14, borderRadius: 8, backgroundColor: colors.surface2 }}>
        <Notice color={colors.foregroundMuted}>{t("codeLabel")}</Notice>
        <Text selectable style={{ fontFamily: "monospace", fontSize: 28, fontWeight: "700", letterSpacing: 2, color: remaining ? colors.foreground : colors.foregroundMuted }}>{current.pairCode}</Text>
        <Notice color={remaining ? colors.foregroundMuted : colors.statusWarning}>{remaining ? t("expires", { time: countdown(remaining) }) : t("expired")}</Notice>
        <Notice color={colors.foregroundMuted}>{t("pairHelp")}</Notice>
      </View>}
      <Actions compact={compact}>{current && remaining > 0 ? <>
        <Button colors={colors} label={t("copy")} onPress={() => void copyText(current.pairCode).then(() => toast.show(t("copied")), () => toast.error(t("errINTERNAL")))} />
        <Button colors={colors} label={t("revoke")} disabled={anyBusy} onPress={() => revoke(selected)} /></> :
        <Button colors={colors} kind="primary" label={t(busy === "generate" ? "working" : current ? "newCode" : "generate")} disabled={!connected || !canPair(selected, anyBusy, remaining) || f6InFlight}
          onPress={() => void run("generate", () => create({ agentId: selected }), result => {
            setNow(Date.now()); setCode({ agentId: selected, pairCode: result.pairCode, expiresAt: result.expiresAt, previous: list });
          })} />}</Actions>
      {f6InFlight && <Notice color={colors.statusWarning}>{t("errF6_ACTIVE")}</Notice>}
      {hint && <Notice color={colors.foregroundMuted}>{t(hint)}</Notice>}
      {problem && <Notice color={colors.statusDanger}>{t(errorKey(problem))}</Notice>}
    </View>
    <GroupCreation data={data} colors={colors} compact={compact} selectedAgentId={selected} agentNames={names}
      localPairingActive={!!current && remaining > 0} externalBusy={!!busy} onBusyChange={setF6Busy}
      onObservedOperationsChange={setF6ObservedOps} />
    </SettingsCard></SettingsSection>
    <SettingsSection title={t("bindingsTitle", { total: list ? rows.length : "—" })}><SettingsCard>
      {!list && !data.list.error && <Loading />}
      {list && !rows.length && !pending.length && <SettingsRow label={t("emptyTitle")} hint={t("emptyGuide")} />}
      {rows.map(row => <View key={row.chatId} style={{ width: "100%", padding: 14, gap: 10, flexDirection: compact ? "column" : "row", alignItems: compact ? "stretch" : "center" }}>
        <View style={{ flex: compact ? undefined : 1, minWidth: 0, gap: 4 }}><Text style={{ fontWeight: "600", color: colors.foreground }}>{chat(row)}</Text>
          <Notice color={names.has(row.agentId) ? colors.foregroundMuted : colors.statusWarning}>{names.get(row.agentId) ?? t("agentGone")} · {bindingTime(row.boundAt, locale)}</Notice></View>
        <Button colors={colors} kind="danger" label={t("unbind")} disabled={!!busy} onPress={() => setTarget(row)} /></View>)}
    </SettingsCard></SettingsSection>
    {pending.length > 0 && <SettingsSection title={t("pending")}><SettingsCard>
      {pending.map(row => <SettingsRow key={row.agentId} label={names.get(row.agentId) ?? t("agentGone")} hint={t("expires", { time: countdown(secondsLeft(row.expiresAt, now)) })}>
        <Button colors={colors} label={t("revoke")} disabled={!!busy} onPress={() => revoke(row.agentId)} /></SettingsRow>)}
    </SettingsCard></SettingsSection>}
    {target && <Confirmation colors={colors} compact={compact} title={t("unbindQuestion", { chat: chat(target) })} body={t("unbindBody")} confirm={t("unbind")} onClose={() => setTarget(null)}
      onConfirm={() => { setTarget(null); void run("unbind", () => remove({ chatId: target.chatId }), () => toast.show(t("unbound"))); }} />}
  </>;
}
