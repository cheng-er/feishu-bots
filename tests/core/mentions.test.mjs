import assert from "node:assert/strict";
import test from "node:test";
import { stripMentions } from "../../server/core/mentions.ts";

const bot = { key: "@_user_1", openId: "ou_bot", name: "助手", mentionedType: "unknown" };
const user = { key: "@_user_2", openId: "ou_li", name: "小李", mentionedType: "user" };
const typedBot = { ...bot, mentionedType: "bot" };

const examples = [
  ["B2-G4-self", "@_user_1 状态", [bot], "ou_bot", "状态"],
  ["B2-G5-other-user", "@_user_1 @_user_2 你好", [bot, user], "ou_bot", "@小李 你好"],
  ["B2-G6-bot-fallback", "@_user_1 状态", [typedBot], null, "状态"],
  ["B2-G9-normalized-history", "@_user_1 状态", [bot], "ou_bot", "状态"],
  ["B2-G10-repeated", " @_user_1 @_user_2 @_user_1 ", [bot, user], "ou_bot", "@小李"],
  ["B2-G10-fallback-user", "@_user_1 @_user_2", [typedBot, user], null, "@小李"],
  ["B2-G10-empty-list", " 原文 ", [], null, "原文"],
  ["B2-G10-longest-key", "@_user_10 @_user_1", [bot, { ...user, key: "@_user_10" }], "ou_bot", "@小李"],
  ["B2-G10-no-name", "@_user_2", [{ ...user, name: "" }], "ou_bot", ""],
  ["B2-literal-key", "@[1] [1]", [{ ...user, key: "[1]" }], null, "@小李 @小李"],
  ["B2-known-id-precedes-type", "@_user_1", [typedBot], "different", "@助手"],
];
for (const [name, text, mentions, id, expected] of examples) {
  test(name, () => assert.equal(stripMentions(text, mentions, id), expected));
}
