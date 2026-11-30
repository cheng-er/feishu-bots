import { buttonRow, callbackButton, card, fillTemplate, header, note, text } from "../../shared/card-kit.ts";
import type { Locale } from "../../shared/settings.ts";
import { AppIdSchema, BindingSchema } from "../../shared/state.ts";
import type { Binding, Job, PluginState } from "../../shared/state.ts";
import { translateMode } from "../bots/setup-cards.ts";
import { resumable } from "../core/jobs.ts";
import type { CardAction, CardActionResponse, NormalizedMessage } from "../core/types.ts";
import { messages } from "../i18n.ts";
import type { NewSessionPort, SessionConfig } from "../paseo/new-session.ts";


const modesByProvider = new Map<string, Partial<Record<PermissionTier, string>>>([
  ["codex", { ask: "auto", automatic: "auto-review", execute: "full-access" }],
  ["antigravity", { ask: "default", edit: "accept-edits", automatic: "auto", plan: "plan", execute: "full-access" }],
  ["terminal-claude", { ask: "default", edit: "acceptEdits", automatic: "auto", plan: "plan", execute: "bypassPermissions" }],
]);

const tierLabels = {
  ask: "newSessionTierAsk", edit: "newSessionTierEdit", automatic: "newSessionTierAutomatic",
  plan: "newSessionTierPlan", execute: "newSessionTierExecute",
} as const;
type PermissionTier = keyof typeof tierLabels;

export function tierOfMode(provider: string, modeId: string | null): PermissionTier | undefined {
  const modes = modesByProvider.get(provider);
  return (Object.keys(tierLabels) as PermissionTier[]).find(tier => modes?.[tier] === modeId);
}

export function modeForTier(provider: string, tier: PermissionTier): string | undefined {
  const modes = modesByProvider.get(provider);
  return modes?.[tier] ?? modes?.ask;
}

export function displayModeLabel(_provider: string, modeId: string, locale: Locale = "zh-CN"): string {
  return translateMode(modeId, modeId, messages(locale));
}

export function sessionProviderLabel(provider: string, locale: Locale): string {
  switch (provider) {
    case "codex": return "GPT";
    case "antigravity": return "Gemini";
    case "terminal-claude": return messages(locale).newSessionTerminalClaude;
    default: return provider;
  }
}

export function resolveSwitchMode(oldProvider: string, oldMode: string | null, provider: string, locale: Locale) {
  const notes: string[] = [];
  if (oldProvider === provider) return { modeId: oldMode, notes };

  const m = messages(locale);
  const oldTier = tierOfMode(oldProvider, oldMode);
  const desiredTier = oldTier ?? "ask";
  const modeId = modeForTier(provider, desiredTier);
  const actualTier = tierOfMode(provider, modeId ?? null);
  if (!oldTier) notes.push(m.newSessionUnknownTier);
  if (actualTier && actualTier !== desiredTier) notes.push(fillTemplate(m.newSessionDowngradedTier, {
    provider: sessionProviderLabel(provider, locale),
    from: m[tierLabels[desiredTier]], to: m[tierLabels[actualTier]],
  }));
  return { modeId, notes };
}

export function isNewSessionAction(value: unknown): boolean {
  return !!value && typeof value === "object" && Reflect.get(value, "action") === "new_session";
}

export function isNewSessionCommand(message: NormalizedMessage): boolean {
  return !message.media && message.text.trim() === messages("zh-CN").newSessionCommand;
}

export function hasSessionWork(state: PluginState, chatId: string): boolean {
  return resumable(state).some(job => job.chatId === chatId && !job.stoppedAt && !job.legacyResult);
}

type SessionScope = Binding & { appId: string };
type SessionAction = { action: "new_session"; op: "confirm" | "reopen" | "cancel"; scope: SessionScope };
type GroupSessionPorts = {
  appId: string;
  locale: Locale;
  active(): boolean;
  state(): PluginState;
  rebind(scope: SessionScope, agentId: string): Promise<void>;
  daemon: NewSessionPort;
  patch(messageId: string, data: object, current: () => boolean): Promise<unknown>;
};

function buttons(m: ReturnType<typeof messages>, scope: SessionScope, reopen: boolean) {
  const value = (op: SessionAction["op"]): SessionAction => ({ action: "new_session", op, scope });
  const first = callbackButton(reopen ? m.newSessionReopen : m.newSessionOpen, "primary_filled", value(reopen ? "reopen" : "confirm"));
  return reopen ? buttonRow(first) : buttonRow(first, callbackButton(m.newSessionCancel, "default", value("cancel")));
}

export function buildNewSessionCard(locale: Locale, scope: SessionScope, closed?: "gone" | "unavailable") {
  const m = messages(locale);
  if (closed) return card(null, [text(m[closed]), buttons(m, scope, true)]);
  return card(header("approval", m.newSessionTitle), [text(m.newSessionBody), buttons(m, scope, false)]);
}


export function closedSessionReplyCard(reply: NonNullable<Job["reply"]>, locale: Locale, scope: SessionScope) {
  if (reply.outcome !== "error") return;
  for (const key of ["gone", "unavailable"] as const) {
    if (reply.text === messages("zh-CN")[key] || reply.text === messages("en")[key]) return buildNewSessionCard(locale, scope, key);
  }
}

export function matchesSessionBinding(binding: Binding | undefined, scope: Binding): boolean {
  return binding?.chatId === scope.chatId && binding.agentId === scope.agentId &&
    binding.ownerOpenId === scope.ownerOpenId && binding.boundAt === scope.boundAt;
}

export function groupNewSessionCommand(message: NormalizedMessage, botOpenId: string | null, binding: Binding, appId: string) {
  if (!isNewSessionCommand(message)) return undefined;
  const addressed = message.chatType === "group" && botOpenId && message.mentions.some(mention => mention.openId === botOpenId);
  return addressed && message.senderType === "user" && message.senderOpenId === binding.ownerOpenId
    ? { ...binding, appId } : null;
}

export function newSessionCommandCard(locale: Locale, state: PluginState, scope: SessionScope) {
  return hasSessionWork(state, scope.chatId)
    ? card(null, [text(messages(locale).newSessionBusy)])
    : buildNewSessionCard(locale, scope);
}

function parseAction(value: unknown): SessionAction | undefined {
  if (!value || typeof value !== "object" || Reflect.get(value, "action") !== "new_session") return;
  const op = Reflect.get(value, "op");
  if (op !== "confirm" && op !== "reopen" && op !== "cancel") return;
  const scope = Reflect.get(value, "scope");
  if (!scope || typeof scope !== "object") return;
  const binding = BindingSchema.safeParse({ chatId: Reflect.get(scope, "chatId"), agentId: Reflect.get(scope, "agentId"), ownerOpenId: Reflect.get(scope, "ownerOpenId"), boundAt: Reflect.get(scope, "boundAt") });
  const appId = AppIdSchema.safeParse(Reflect.get(scope, "appId"));
  if (binding.success && appId.success) return { action: "new_session", op, scope: { ...binding.data, appId: appId.data } };
}

function resultCard(data: object): CardActionResponse {
  return { card: { type: "raw", data } };
}

function toast(content: string): CardActionResponse {
  return { toast: { type: "error", content } };
}

export async function respondWithLatePatch(
  pending: Promise<CardActionResponse>, patch: (data: object) => Promise<unknown>,
): Promise<CardActionResponse> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const response = await Promise.race([pending, new Promise<undefined>(resolve => {
      // Leave time for the channel to serialize the callback within its 2.5-second budget.
      timer = setTimeout(() => resolve(undefined), 2400);
    })]);
    if (response) return response;
    void pending.then(late => late.card && patch(late.card.data)).catch(() => undefined);
    return {};
  } finally {
    clearTimeout(timer);
  }
}

export function createGroupSessionActions() {
  const active = new Set<string>();
  return async function handleAction(input: CardAction, ports: GroupSessionPorts): Promise<CardActionResponse | null> {
    if (!isNewSessionAction(input.value)) return null;
    const m = messages(ports.locale);
    const action = parseAction(input.value);
    if (!action || action.scope.appId !== ports.appId || action.scope.chatId !== input.chatId) return toast(m.newSessionStale);
    const { scope, op } = action;
    const observed = () => ports.state().bindings.find(row => row.chatId === scope.chatId);
    const stillBound = () => ports.active() && matchesSessionBinding(observed(), scope);
    if (input.operatorOpenId !== scope.ownerOpenId) return toast(m.newSessionOwnerOnly);
    if (!stillBound()) return toast(m.newSessionStale);
    if (active.has(scope.chatId)) return toast(m.newSessionBusy);
    if (op === "cancel") return resultCard(card(header("ended", m.botSettingsCancelled), []));
    const busy = () => hasSessionWork(ports.state(), scope.chatId);
    if (busy()) return toast(m.newSessionBusy);

    active.add(scope.chatId);
    let committed: Binding | undefined;
    const failed = (reason: string) => resultCard(card(null, [text(fillTemplate(m.newSessionFailed, { reason }))]));
    const open = async () => {
      try {
        const config: SessionConfig | null = await ports.daemon.readConfig(scope.agentId);
        if (!stillBound()) return toast(m.newSessionStale);
        if (busy()) return resultCard(card(null, [text(m.newSessionBusy)]));
        if (!config?.model || !config.cwd) return failed(m.newSessionNoConfig);
        const agentId = await ports.daemon.create(config);
        if (!stillBound()) return toast(m.newSessionStale);
        if (busy()) return resultCard(card(null, [text(m.newSessionBusy)]));
        await ports.rebind(scope, agentId);
        const binding = observed();
        if (binding?.agentId !== agentId || binding.ownerOpenId !== scope.ownerOpenId) return toast(m.newSessionStale);
        committed = binding;
        return resultCard(card(header("success", m.newSessionOpened), [note(config.model + " · " + config.cwd)]));
      } catch {
        return stillBound() ? failed(m.newSessionCreateFailed) : toast(m.newSessionStale);
      } finally {
        active.delete(scope.chatId);
      }
    };
    return respondWithLatePatch(open(), data => ports.patch(input.messageId, data, () =>
      ports.active() && matchesSessionBinding(observed(), committed ?? scope)));
  };
}
