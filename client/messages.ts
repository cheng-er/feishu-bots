import { defineTranslations, useTranslation } from "@getpaseo/plugin/client";
import { en } from "../shared/i18n/en.ts";
import { zhCN } from "../shared/i18n/zh-CN.ts";

export const messages = defineTranslations({ resources: { en, "zh-CN": zhCN } });
export const useMessages = () => useTranslation(messages).t;
