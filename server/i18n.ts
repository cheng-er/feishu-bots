import { en } from "../shared/i18n/en.ts";
import { zhCN } from "../shared/i18n/zh-CN.ts";
import type { Locale } from "../shared/settings.ts";

export function messages(locale: Locale = "en") {
  return locale === "zh-CN" ? zhCN : en;
}
