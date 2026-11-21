import type { PluginSettings } from "@getpaseo/plugin/server";
import { PreferencesSchema, type Locale } from "../../shared/settings.ts";
import { logDiagnostic } from "../diag/log.ts";

export type PreferenceSource = PluginSettings<typeof PreferencesSchema>;

export function watchPreferences(source?: PreferenceSource) {
  let locale: Locale = "en";
  let invalid = false;
  let subscription: ReturnType<PreferenceSource["subscribe"]> | undefined;
  let version = 0;
  function apply(state?: Awaited<ReturnType<PreferenceSource["read"]>>) {
    const parsed = state?.status === "ready" && PreferencesSchema.safeParse(state.values);
    if (parsed && parsed.success) {
      locale = parsed.data.locale;
      invalid = false;
    } else {
      locale = "en";
      if (!invalid) logDiagnostic("INTERNAL", { operation: "preferences.read" });
      invalid = true;
    }
  }
  return {
    locale: () => locale,
    async start() {
      if (!source || subscription) return;
      const initial = ++version;
      subscription = source.subscribe(state => { version++; apply(state); });
      try {
        const state = await source.read();
        if (version === initial) apply(state);
      } catch {
        if (version === initial) apply();
      }
    },
    async stop() {
      version++;
      const cleanup = subscription;
      subscription = undefined;
      return cleanup?.();
    },
  };
}
