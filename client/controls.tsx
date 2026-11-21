import type { ReactNode } from "react";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Modal } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import { useMessages } from "./messages.ts";

export type Colors = PluginHostProps["theme"]["colors"];
export function Actions({ compact, children }: { compact: boolean; children: ReactNode }) {
  return <View style={{ flexDirection: compact ? "column" : "row", flexWrap: "wrap", gap: 8, alignItems: compact ? "stretch" : "center" }}>{children}</View>;
}
export function Button({ colors, label, onPress, disabled, kind = "secondary" }: {
  colors: Colors; label: string; onPress(): void; disabled?: boolean; kind?: "primary" | "secondary" | "danger";
}) {
  return <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled: !!disabled }} disabled={disabled} onPress={onPress}
    style={({ pressed }) => ({ minHeight: 36, justifyContent: "center", alignItems: "center", borderRadius: 8, paddingHorizontal: 14,
      paddingVertical: 7, borderWidth: 1, borderColor: kind === "primary" ? colors.accent : colors.border,
      backgroundColor: kind === "primary" ? colors.accent : colors.surface1, opacity: disabled ? 0.48 : pressed ? 0.75 : 1 })}>
    <Text style={{ fontSize: 14, fontWeight: "600", color: kind === "primary" ? colors.accentForeground : kind === "danger" ? colors.statusDanger : colors.foreground }}>{label}</Text>
  </Pressable>;
}
export function Notice({ children, color }: { children: ReactNode; color: string }) {
  return <Text accessibilityLiveRegion="polite" style={{ fontSize: 13, lineHeight: 19, color }}>{children}</Text>;
}
export function Confirmation({ title, body, confirm, colors, compact, onClose, onConfirm }: {
  title: string; body: string; confirm: string; colors: Colors; compact: boolean; onClose(): void; onConfirm(): void;
}) {
  const t = useMessages();
  return <Modal open title={title} onOpenChange={open => { if (!open) onClose(); }}><Modal.Content>
    <Text style={{ color: colors.foreground, lineHeight: 21 }}>{body}</Text>
    <Actions compact={compact}><Button colors={colors} label={t("cancel")} onPress={onClose} />
      <Button colors={colors} label={confirm} kind="danger" onPress={onConfirm} /></Actions>
  </Modal.Content></Modal>;
}
