/** Tenant permissions requested for a newly registered role application. */
export const ROLE_TENANT_SCOPES = [
  "im:message.group_msg",
  "im:message.p2p_msg:readonly",
  "im:message:send_as_bot",
  "im:chat:readonly",
  "im:resource",
  "im:chat:create",
] as const;
