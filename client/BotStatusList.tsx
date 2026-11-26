import { useEffect, useMemo, useRef, useState } from "react";
import { useRpc } from "@getpaseo/plugin/client";
import { Loading, SettingsCard, SettingsRow, SettingsSection } from "@getpaseo/plugin/client/ui";
import { View } from "react-native";
import { botsDisable, botsList, type BotStatusRow } from "../shared/contracts.ts";
import type { ErrorCode } from "../shared/errors.ts";
import { Actions, Button, Confirmation, Notice, type Colors } from "./controls.tsx";
import { useMessages } from "./messages.ts";
import { errorKey } from "./model.ts";
import { createReader } from "./refresh.ts";
import { RoleGroupCreation } from "./RoleGroupCreation.tsx";

export function BotStatusList({ colors, compact }: { colors: Colors; compact: boolean }) {
  const t = useMessages(), list = useRpc(botsList), disable = useRpc(botsDisable);
  const [rows, setRows] = useState<BotStatusRow[]>();
  const [readError, setReadError] = useState<ErrorCode | null>(null);
  const [actionError, setActionError] = useState<ErrorCode | null>(null);
  const [target, setTarget] = useState<BotStatusRow | null>(null);
  const [groupTarget, setGroupTarget] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const locked = useRef(false), mounted = useRef(false);
  const reader = useMemo(() => createReader(() => list({}), result => {
    if (result.ok) setRows(result.bots);
    setReadError(result.ok ? null : result.code);
  }), [list]);
  useEffect(() => { mounted.current = true; void reader.refresh(); return () => { mounted.current = false; reader.invalidate(); }; }, [reader]);
  async function stop(row: BotStatusRow) {
    if (locked.current) return;
    locked.current = true; setBusy(true);
    try {
      const result = await disable({ appId: row.appId, generation: row.generation, confirmed: true, ...(row.inFlightGeneration === undefined ? {} : { inFlightGeneration: row.inFlightGeneration }) });
      if (!mounted.current) return;
      setActionError(result.ok ? null : result.code);
      await reader.refresh(true);
    } catch { if (mounted.current) setActionError("PASEO_UNAVAILABLE"); }
    finally { locked.current = false; if (mounted.current) setBusy(false); }
  }
  const labels = { online: "botOnline", disabled: "botDisabled", error: "botError", repair: "botRepair" } as const;
  return <SettingsSection title={t("botStatusTitle")}><SettingsCard>
    {!rows && !readError && <Loading />}
    {rows && !rows.length && <SettingsRow label={t("botStatusEmpty")} />}
    {rows?.map(row => <View key={row.appId}><SettingsRow label={row.name} hint={`${t(labels[row.status])} · ${row.profile} · ${row.cwd}`}>
      <Actions compact={compact}>
        {row.status === "online" && <Button colors={colors} label={t("f6CreateChat")} disabled={busy} onPress={() => setGroupTarget(old => old === row.appId ? null : row.appId)} />}
        {row.status !== "disabled" && row.status !== "repair" && <Button colors={colors} kind="danger" label={t("botDisable")} disabled={busy} onPress={() => setTarget(row)} />}
      </Actions>
    </SettingsRow>{row.status === "online" && groupTarget === row.appId && <RoleGroupCreation appId={row.appId} colors={colors} compact={compact} />}</View>)}
    <View style={{ padding: 14, gap: 10 }}><Actions compact={compact}>
      <Button colors={colors} label={t("botRefresh")} disabled={busy} onPress={() => void reader.refresh(true)} />
    </Actions>{readError && <Notice color={colors.statusDanger}>{t(errorKey(readError))}</Notice>}
    {actionError && <Notice color={colors.statusDanger}>{t(errorKey(actionError))}</Notice>}</View>
    {target && <Confirmation colors={colors} compact={compact} title={t("botDisableQuestion", { name: target.name })} body={target.inFlightCount ? t("botDisableTasks", { count: target.inFlightCount }) : t("botDisableImpact")}
      confirm={t("botDisable")} onClose={() => setTarget(null)} onConfirm={() => { const row = target; setTarget(null); void stop(row); }} />}
  </SettingsCard></SettingsSection>;
}
