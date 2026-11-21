import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

// F2: host-scope preferences, edited in the settings screen and read by the server.
// Credentials never live here: the host returns settings values to every client.
export const locales = ["en", "zh-CN"] as const;
export type Locale = (typeof locales)[number];

export const PreferencesSchema = z.object({ locale: z.enum(locales).default("en") }).strict();
export type Preferences = z.infer<typeof PreferencesSchema>;

export const preferences = defineSettings({ id: "preferences", scope: "host", version: 1, schema: PreferencesSchema });
