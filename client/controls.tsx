import { useState, type ReactNode } from "react";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Modal } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import { destructiveText } from "./model.ts";
import { useMessages } from "./messages.ts";

export type Colors = PluginHostProps["theme"]["colors"];
export function Actions({ compact, children }: { compact: boolean; children: ReactNode }) {
  return <View style={{ flexDirection: compact ? "column" : "row", width: "100%", flexWrap: compact ? "nowrap" : "wrap", gap: 8, alignItems: compact ? "stretch" : "center" }}>{children}</View>;
}
export function Button({ colors, label, onPress, onWidth, disabled, kind = "secondary" }: {
  colors: Colors; label: string; onPress(): void; disabled?: boolean; onWidth?(width: number): void; kind?: "primary" | "secondary" | "danger" | "destructive";
}) {
  return <Pressable onLayout={onWidth ? event => onWidth(event.nativeEvent.layout.width) : undefined} accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled: !!disabled }} disabled={disabled} onPress={onPress}
    style={({ pressed }) => ({ minHeight: 36, justifyContent: "center", alignItems: "center", borderRadius: 8, paddingHorizontal: 14,
      paddingVertical: 7, borderWidth: 1, borderColor: kind === "primary" ? colors.accent : kind === "destructive" ? colors.statusDanger : colors.border,
      backgroundColor: kind === "primary" ? colors.accent : kind === "destructive" ? colors.statusDanger : colors.surface1, opacity: disabled ? 0.48 : pressed ? 0.75 : 1 })}>
    <Text style={{ fontSize: 14, fontWeight: "600", color: kind === "destructive" ? destructiveText(colors) : kind === "primary" ? colors.accentForeground : kind === "danger" ? colors.statusDanger : colors.foreground }}>{label}</Text>
  </Pressable>;
}
export function Notice({ children, color }: { children: ReactNode; color: string }) {
  return <Text accessibilityLiveRegion="polite" style={{ fontSize: 13, lineHeight: 19, color }}>{children}</Text>;
}
export function Confirmation({ title, body, confirm, colors, compact, onClose, onConfirm }: {
  title: string; body: string; confirm: string; colors: Colors; compact: boolean; onClose(): void; onConfirm(): void;
}) {
  const t = useMessages();
  const [available, setAvailable] = useState(0);
  const [cancelWidth, setCancelWidth] = useState(0), [confirmWidth, setConfirmWidth] = useState(0);
  const stacked = compact && available > 0 && cancelWidth + confirmWidth + 8 > available;
  return <Modal open title={title} onOpenChange={open => { if (!open) onClose(); }}><Modal.Content>
    <Text style={{ color: colors.foreground, lineHeight: 21 }}>{body}</Text>
    <View onLayout={event => setAvailable(event.nativeEvent.layout.width)} style={{ flexDirection: stacked ? "column" : "row", justifyContent: "flex-end", alignItems: stacked ? "stretch" : "center", gap: 8 }}><Button onWidth={stacked ? undefined : setCancelWidth} colors={colors} label={t("cancel")} onPress={onClose} />
      <Button onWidth={stacked ? undefined : setConfirmWidth} colors={colors} label={confirm} kind="destructive" onPress={onConfirm} /></View>
  </Modal.Content></Modal>;
}
