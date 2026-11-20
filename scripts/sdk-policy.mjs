const root = "@getpaseo/plugin";
export const clientSdk = new Set([root, root + "/client", root + "/client/ui", root + "/client/react-native"]);
export const serverSdk = new Set([root, root + "/server", root + "/server/provider", root + "/server/usage", root + "/server/acp"]);
export const sharedSdk = new Set([root]);
export const publicSdk = new Set([...clientSdk, ...serverSdk]);

export function forbiddenPath(spec) {
  return (spec?.startsWith("@getpaseo/") && !publicSdk.has(spec)) || /(?:^|\/)(?:dist|daemon-client)(?:\/|$)/.test(spec);
}
