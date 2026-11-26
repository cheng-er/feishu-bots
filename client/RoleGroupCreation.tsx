import { useCallback, useEffect, useRef, useState } from "react";
import { useRpc } from "@getpaseo/plugin/client";
import { Text, View } from "react-native";
import { f6Get, f6StartIdentity, f6CreateChat, f6Retry, f6Abandon, type F6OperationView, type F6Read } from "../shared/contracts.ts";
import type { ErrorCode } from "../shared/errors.ts";
import { Actions, Button, Confirmation, Notice, type Colors } from "./controls.tsx";
import { useMessages } from "./messages.ts";
import { errorKey } from "./model.ts";

/** Each instance owns one application's reads, challenge and operations. */
export function RoleGroupCreation({ appId, colors, compact }: {appId:string; colors:Colors; compact:boolean}) {
  const t=useMessages();
  const get=useRpc(f6Get), start=useRpc(f6StartIdentity), create=useRpc(f6CreateChat), retry=useRpc(f6Retry), abandon=useRpc(f6Abandon);
  const [read,setRead]=useState<F6Read>();
  const [error,setError]=useState<ErrorCode|null>(null);
  const [busy,setBusy]=useState(false);
  const [challenge,setChallenge]=useState<{codeText:string;expiresAt:string;challengeId:string}|null>(null);
  const [target,setTarget]=useState<F6OperationView|null>(null);
  const mounted=useRef(false), sequence=useRef(0), locked=useRef(false);
  const refresh=useCallback(async()=>{
    const ticket=++sequence.current;
    try {
      const result=await get({appId});
      if(!mounted.current || ticket!==sequence.current) return;
      if(result.ok) {
        setRead(result);setError(null);
        setChallenge(old=>old && result.challenge?.id===old.challengeId ? old : null);
      } else setError(result.code);
    } catch { if(mounted.current && ticket===sequence.current) setError("PASEO_UNAVAILABLE"); }
  },[appId,get]);
  useEffect(()=>{mounted.current=true;void refresh();const timer=setInterval(()=>void refresh(),5000);
    return()=>{mounted.current=false;sequence.current++;clearInterval(timer);};},[refresh]);
  async function run(action:()=>Promise<{ok:true}|{ok:false;code:ErrorCode}>, done?:()=>void) {
    if(locked.current) return;
    locked.current=true;sequence.current++;setBusy(true);setError(null);
    try {const result=await action();if(!mounted.current)return;
      if(result.ok){done?.();await refresh();} else setError(result.code);
    } catch {if(mounted.current)setError("PASEO_UNAVAILABLE");}
    finally {locked.current=false;if(mounted.current)setBusy(false);}
  }
  const active=read?.operations.some(op=>op.state==="creating" || op.state==="checking_member" || op.state==="needs_reconciliation");
  const latest=read?.operations.find(op=>op.currentApp && op.agentId===read.agentId);
  return <View style={{padding:14,gap:8}}>
    <Text style={{fontWeight:"600",color:colors.foreground}}>{t("f6CreateChat")}</Text>
    {read?.pinNeedsConfiguration ? <Notice color={colors.statusWarning}>{t("g4PinNeedsConfiguration")}</Notice> : null}
    {!read && !error && <Notice color={colors.foregroundMuted}>{t("working")}</Notice>}
    {read?.identity && <Notice color={colors.foregroundMuted}>{t("f6IdentityVerified")}</Notice>}
    {challenge && <View style={{gap:4}}><Text selectable style={{color:colors.foreground,fontFamily:"monospace"}}>{challenge.codeText}</Text>
      <Notice color={colors.foregroundMuted}>{challenge.expiresAt}</Notice></View>}
    <Actions compact={compact}>
      <Button colors={colors} label={t("f6IdentityGenerate")} disabled={busy || !read} onPress={()=>void run(async()=>{
        const result=await start({appId});if(result.ok && mounted.current)setChallenge(result);return result;
      })} />
      <Button colors={colors} kind="primary" label={t("f6CreateChat")} disabled={busy || !read?.agentId || !read.identity || !!active || !!(latest?.state === "bound" && latest.bindingPresent)}
        onPress={()=>{if(read?.agentId)void run(()=>create({appId,agentId:read.agentId!,previousOperationId:latest?.id ?? null}));}} />
    </Actions>
    {read?.operations.map(op=><View key={op.id} style={{gap:5}}>
      <Notice color={colors.foregroundMuted}>{op.name} · {t(op.state === "creating" ? "f6Creating" : op.state === "checking_member" ? "f6CheckingMember" : op.state === "needs_reconciliation" ? "f6Reconciliation" : op.state === "bound" ? "f6Bound" : op.state === "abandoned" ? "f6RoleAbandoned" : "f6Failed")} {op.chatId ?? ""}</Notice>
      {op.code && <Notice color={colors.statusWarning}>{op.code === "FEISHU_REJECTED" ? t("f6RoleNeedsConfiguration") : t(errorKey(op.code))}</Notice>}
      <Actions compact={compact}>
        {op.retryMode && <Button colors={colors} label={t(op.retryMode==="check_member"?"f6CheckAgain":"f6RetrySame")} disabled={busy}
          onPress={()=>void run(()=>retry({appId,operationId:op.id,revision:op.revision}))} />}
        {op.state==="needs_reconciliation" && <Button colors={colors} kind="danger" label={t("f6Abandon")} disabled={busy} onPress={()=>setTarget(op)} />}
      </Actions>
    </View>)}
    {error && <Notice color={colors.statusDanger}>{error === "FEISHU_REJECTED" ? t("f6RoleNeedsConfiguration") : t(errorKey(error))}</Notice>}
    {target && <Confirmation colors={colors} compact={compact} title={t("f6Abandon")} body={t("f6AbandonBody")} confirm={t("f6Abandon")}
      onClose={()=>setTarget(null)} onConfirm={()=>{const op=target;setTarget(null);void run(()=>abandon({appId,operationId:op.id,revision:op.revision}));}} />}
  </View>;
}
