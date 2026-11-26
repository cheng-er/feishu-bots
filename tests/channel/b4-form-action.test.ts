import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeCardAction } from "../../server/channel/feishu/card-action.ts";

test("B4 form callbacks retain form_value without changing legacy actions", () => {
  const raw = { operator: { open_id: "owner" }, context: { open_chat_id: "chat", open_message_id: "msg" }, action: { value: { action: "new_bot_submit" }, form_value: { role: "bot" } } };
  assert.deepEqual(normalizeCardAction(raw)?.formValue, { role: "bot" });
  const { form_value: _, ...action } = raw.action;
  assert.equal(Object.hasOwn(normalizeCardAction({ ...raw, action })!, "formValue"), false);
});
