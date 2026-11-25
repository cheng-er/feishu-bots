export const SYNTHETIC_APP_ID_RE = /^cli_f8f8f8f8[0-9a-f]{8}$/;
export const SYNTHETIC_APP_SECRET_PREFIX = "F8-SYNTHETIC-";

export function isSyntheticAppId(value) {
  return typeof value === "string" && SYNTHETIC_APP_ID_RE.test(value);
}

export function isSyntheticAppSecret(value) {
  return typeof value === "string" && value.startsWith(SYNTHETIC_APP_SECRET_PREFIX);
}

export function validateSyntheticCredentials(appId, sec) {
  if (!isSyntheticAppId(appId)) {
    throw new Error("Non-synthetic appId: expected ^cli_f8f8f8f8[0-9a-f]{8}$");
  }
  if (!isSyntheticAppSecret(sec)) {
    throw new Error("Non-synthetic appSecret: expected F8-SYNTHETIC- prefix");
  }
  return { appId, appSecret: sec };
}

export function createSyntheticCredentials(suffix = "00000001", secretTag = "0001") {
  const id = `cli_f8f8f8f8${suffix}`;
  const sec = `${SYNTHETIC_APP_SECRET_PREFIX}${secretTag}`;
  return validateSyntheticCredentials(id, sec);
}

export const DEFAULT_SYNTHETIC_CREDENTIALS = createSyntheticCredentials("00000001", "0001");

// Minimal 1x1 transparent PNG bytes.
export const SAMPLE_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41,
  0x54, 0x78, 0x9c, 0x63, 0x60, 0x00, 0x02, 0x00,
  0x00, 0x05, 0x00, 0x01, 0xe2, 0x26, 0x05, 0x9b,
  0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44,
  0xae, 0x42, 0x60, 0x82,
]);

export function sampleCard(title = "F8 Synthetic Card", markdown = "Hello from F8 smoke") {
  return {
    schema: "2.0",
    config: { update_multi: true },
    header: {
      title: { tag: "plain_text", content: title },
    },
    body: {
      elements: [
        { tag: "markdown", element_id: "body", content: markdown },
      ],
    },
  };
}

export function buildGroupTextEvent({
  eventId = "evt_f8_text_1",
  messageId = "om_in_f8_1",
  chatId = "oc_f8_chat_1",
  senderOpenId = "ou_owner_f8_1",
  senderType = "user",
  text = "hello from f8",
  mentions = [],
  createTime = "1700000000000",
  appId = DEFAULT_SYNTHETIC_CREDENTIALS.appId,
  tenantKey = "tenant-f8",
} = {}) {
  return {
    schema: "2.0",
    header: {
      event_id: eventId,
      event_type: "im.message.receive_v1",
      create_time: createTime,
      token: "f8-synthetic-verification",
      app_id: appId,
      tenant_key: tenantKey,
    },
    event: {
      sender: {
        sender_id: { open_id: senderOpenId },
        sender_type: senderType,
        tenant_key: tenantKey,
      },
      message: {
        message_id: messageId,
        chat_id: chatId,
        chat_type: "group",
        create_time: createTime,
        message_type: "text",
        content: JSON.stringify({ text }),
        ...(mentions.length ? { mentions } : {}),
      },
    },
  };
}

export function buildBotAddedEvent({
  eventId = "evt_f8_added_1",
  chatId = "oc_f8_chat_1",
  operatorOpenId = "ou_operator_f8_1",
  name = "F8 Synthetic Chat",
  createTime = "1700000000000",
  appId = DEFAULT_SYNTHETIC_CREDENTIALS.appId,
  tenantKey = "tenant-f8",
} = {}) {
  return {
    schema: "2.0",
    header: {
      event_id: eventId,
      event_type: "im.chat.member.bot.added_v1",
      create_time: createTime,
      token: "f8-synthetic-verification",
      app_id: appId,
      tenant_key: tenantKey,
    },
    event: {
      chat_id: chatId,
      operator_id: {
        open_id: operatorOpenId,
        union_id: "on_f8_union_1",
        user_id: "u_f8_1",
      },
      external: false,
      operator_tenant_key: tenantKey,
      name,
    },
  };
}

export function buildBotDeletedEvent({
  eventId = "evt_f8_deleted_1",
  chatId = "oc_f8_chat_1",
  operatorOpenId = "ou_operator_f8_1",
  name = "F8 Synthetic Chat",
  createTime = "1700000000000",
  appId = DEFAULT_SYNTHETIC_CREDENTIALS.appId,
  tenantKey = "tenant-f8",
} = {}) {
  return {
    schema: "2.0",
    header: {
      event_id: eventId,
      event_type: "im.chat.member.bot.deleted_v1",
      create_time: createTime,
      token: "f8-synthetic-verification",
      app_id: appId,
      tenant_key: tenantKey,
    },
    event: {
      chat_id: chatId,
      operator_id: {
        open_id: operatorOpenId,
        union_id: "on_f8_union_1",
        user_id: "u_f8_1",
      },
      external: false,
      operator_tenant_key: tenantKey,
      name,
    },
  };
}

export function buildCardActionEvent({
  eventId = "evt_f8_card_1",
  operatorOpenId = "ou_owner_f8_1",
  chatId = "oc_f8_chat_1",
  messageId = "om_card_f8_1",
  value = { fb: 1, a: "ap_f8_1", n: "nonce_f8_1", c: "allow" },
  tag = "button",
  createTime = "1700000000000",
  appId = DEFAULT_SYNTHETIC_CREDENTIALS.appId,
  tenantKey = "tenant-f8",
} = {}) {
  return {
    schema: "2.0",
    header: {
      event_id: eventId,
      event_type: "card.action.trigger",
      create_time: createTime,
      token: "f8-synthetic-verification",
      app_id: appId,
      tenant_key: tenantKey,
    },
    event: {
      operator: { open_id: operatorOpenId },
      token: "f8-card-action-token",
      action: { value, tag },
      context: {
        open_chat_id: chatId,
        open_message_id: messageId,
      },
    },
  };
}
