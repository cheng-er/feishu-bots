import { randomUUID } from "node:crypto";
import { ROLE_TENANT_SCOPES } from "../../shared/role-scopes.ts";
import {
  AUTO_DIRECTORY_KEY,
  createWizardSnapshot,
  decodeProviderModel,
  recommendedThinkingOptionId,
  validateWizardSelection,
  type WizardSnapshot,
  type WizardSelection,
} from "../../shared/provision.ts";
import { fillTemplate } from "../../shared/card-kit.ts";
import type { Locale } from "../../shared/settings.ts";
import type { CardAction, CardActionResponse } from "../core/types.ts";
import { messages } from "../i18n.ts";
import { logDiagnostic } from "../diag/log.ts";
import type { BotOperationsStore, BotSetupOperation } from "../store/bot-operations.ts";
import { acceptProvision, discardUnstartedProvision, prepareWizardProvision } from "./provision.ts";
import { botNameProblem, defaultBotName, isUsableBotName } from "./default-name.ts";
import {
  isKnownModeProvider,
  modeLabel,
  providerDisplayName,
  recommendedModeForProvider,
  setupClosedCard,
  setupConfirmationCard,
  setupCreatingCard,
  setupIncompletePromptCard,
  setupOperationStatusCard,
  setupUnavailableCard,
  setupUncertainCard,
  setupWithdrawnCard,
  setupWizardCard,
  setupWizardInvalidCard,
} from "./setup-cards.ts";
import { readWizardCatalog } from "../paseo/daemon.ts";
import { dirname } from "node:path";
import { within } from "../paseo/deadline.ts";
import type { LarkModule } from "../channel/feishu/runtime-loader.ts";
import { isPendingRegistration, ProvisionRegistration, type RegisterApp, type RegistrationPorts } from "../channel/feishu/register-app.ts";
import { createManagementHandler, isManagementCardAction, type ManagementSettingsPort } from "./management-handler.ts";
import { patchIfSlow } from "./management-dashboard.ts";
import type { ManagementService } from "./management.ts";

export function createRegistrationAdapter(sdk: Pick<LarkModule, "registerApp">, signal: AbortSignal): RegisterApp {
  return options => sdk.registerApp({ ...options, signal: options.signal ? AbortSignal.any([signal, options.signal]) : signal,
    addons: { scopes: { tenant: [...ROLE_TENANT_SCOPES] }, events: { items: { tenant: ["im.message.receive_v1"] } }, callbacks: { items: ["card.action.trigger"] } } });
}

type Ports = {
  appId: string; locale: Locale; store: BotOperationsStore;
  identity(): { appId: string; openId: string; verifiedAt: string } | null;
  config(): Promise<{ profiles?: unknown; directories: unknown }>;
  catalog?(): Promise<unknown>;
  send(owner: string, card: object): Promise<{ messageId: string; chatId: string }>;
  update?(messageId: string, card: object): Promise<void>;
  start(operationId: string, isCurrent: () => boolean): Promise<unknown>;
  cancel(input: { operationId: string; managerAppId: string; ownerOpenId: string; messageId: string }): Promise<unknown>;
  abandon?(input: { operationId: string; managerAppId: string; ownerOpenId: string }): Promise<unknown>;
  confirmationUrl?(operationId: string): string | undefined;
  isRegistrationPending?(operationId: string): boolean;
  runInMessageLane?<T>(messageId: string, run: () => Promise<T>): Promise<T>;
  // P023: names of this owner's existing bots, so a default name can avoid them.
  existingNames?(owner: string): Promise<string[]> | string[];
  onRegistrationSettled?: (operationId: string) => void;
  randomId?: () => string;
  now?: () => number;
  signal?: AbortSignal;
};
type Form = { owner:string; verifiedAt:string; messageId:string; chatId:string; snapshot:WizardSnapshot; expiresAt:number; operationId:string; step:1|2|3|4; revision:number; draft:Partial<WizardSelection>; pending:boolean; closed?:boolean; withdrawn?:boolean };
type Prompt = { owner:string; verifiedAt:string; messageId:string; chatId:string; expiresAt:number; targetKind:"form"|"operation"; targetId:string; closed?:boolean };
const withdrawnFormLimit = 100;
const terminalPhases = new Set(["complete", "cancelled", "expired"]);
const isTerminalOp = (op: BotSetupOperation) => terminalPhases.has(op.phase);
const isUncertainReconciliation = (op: BotSetupOperation) =>
  op.phase === "needs_reconciliation" &&
  !op.confirmationClosedReason &&
  op.errorCode !== "REGISTRATION_PENDING" &&
  !op.welcomeUuid &&
  !op.welcomeMessageId;
const SETUP_STAGE = {
  FORM: 0,
  CREATING: 1,
  AWAITING_CONFIRMATION: 2,
  STARTING: 3,
  TERMINAL: 4,
} as const;
function operationStageRank(op: BotSetupOperation | undefined): number {
  if (!op) return SETUP_STAGE.FORM;
  if (op.confirmationClosedReason) return SETUP_STAGE.TERMINAL;
  switch (op.phase) {
    case "starting":
      return SETUP_STAGE.CREATING;
    case "awaiting_confirmation":
      return SETUP_STAGE.AWAITING_CONFIRMATION;
    case "saving_credentials":
    case "verifying_owner":
    case "creating_agent":
    case "connecting":
    case "sending_welcome":
    case "updating_confirmation":
      return SETUP_STAGE.STARTING;
    case "complete":
    case "cancelled":
    case "expired":
      return SETUP_STAGE.TERMINAL;
    case "needs_reconciliation":
      if (op.errorCode === "REGISTRATION_PENDING") {
        return op.confirmationMessageId ? SETUP_STAGE.AWAITING_CONFIRMATION : SETUP_STAGE.CREATING;
      }
      if (op.appId || op.plannedAgentId) return SETUP_STAGE.STARTING;
      return SETUP_STAGE.TERMINAL;
  }
}
const object = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

export function createManagerMenu(ports: Ports) {
  const forms = new Map<string, Form>(Object.entries(ports.store.get().wizardForms ?? {})
    .filter(([, form]) => form.appId === ports.appId)
    .map(([id, { appId: _appId, ...form }]) => [id, form]));
  const prompts = new Map<string, Prompt>(Object.entries(ports.store.get().wizardPrompts ?? {})
    .filter(([, prompt]) => prompt.appId === ports.appId)
    .map(([id, { appId: _appId, ...prompt }]) => [id, prompt]));

  const save = async (id: string, form: Form, closing = false) => {
    const saved = structuredClone(form);
    const assertCurrent = () => {
      if (closing ? isStopped() : !isCurrent(form)) throw new Error("Form expired or authorization changed");
    };
    const persisted = await ports.store.update(state => {
      assertCurrent();
      state.wizardForms ??= {};
      state.wizardForms[id] = { appId: ports.appId, ...saved };
      const withdrawn = Object.entries(state.wizardForms)
        .filter(([, entry]) => entry.appId === ports.appId && entry.withdrawn)
        .sort(([a, x], [b, y]) => x.expiresAt - y.expiresAt || a.localeCompare(b));
      for (const [key] of withdrawn.slice(0, -withdrawnFormLimit)) delete state.wizardForms[key];
    }, assertCurrent);
    assertCurrent();
    for (const [key, entry] of forms) {
      if (entry.withdrawn && !persisted.wizardForms?.[key]) forms.delete(key);
    }
    if (persisted.wizardForms?.[id]) forms.set(id, saved);
    else forms.delete(id);
  };

  const savePrompt = async (id: string, prompt: Prompt, closing = false) => {
    const saved = structuredClone(prompt);
    const assertCurrent = () => {
      if (closing ? !isStopped() : (!isStopped() && authorized(prompt.owner, prompt.verifiedAt) && now() < prompt.expiresAt)) {
        return;
      }
      throw new Error("Prompt expired or authorization changed");
    };
    const persisted = await ports.store.update(state => {
      assertCurrent();
      state.wizardPrompts ??= {};
      state.wizardPrompts[id] = { appId: ports.appId, ...saved };
      const stale = Object.entries(state.wizardPrompts)
        .filter(([, entry]) => entry.appId === ports.appId && (entry.closed || entry.expiresAt <= now()))
        .sort(([a, x], [b, y]) => x.expiresAt - y.expiresAt || a.localeCompare(b));
      for (const [key] of stale.slice(0, -withdrawnFormLimit)) delete state.wizardPrompts[key];
    }, assertCurrent);
    assertCurrent();
    for (const [key, entry] of prompts) {
      if ((entry.closed || entry.expiresAt <= now()) && !persisted.wizardPrompts?.[key]) prompts.delete(key);
    }
    if (persisted.wizardPrompts?.[id]) prompts.set(id, saved);
    else prompts.delete(id);
  };

  const tasks = new Set<Promise<unknown>>();
  const validating = new Set<string>();
  const abort = new AbortController();
  const randomId = ports.randomId ?? randomUUID, now = ports.now ?? Date.now, texts = messages(ports.locale);
  let stopped = false;
  const isStopped = () => stopped || ports.signal?.aborted === true;
  const catalog = ports.catalog ?? (() => readWizardCatalog(dirname(dirname(ports.store.getRoot())), { signal: abort.signal }));
  function singleFlight<T>(read: () => Promise<T>): () => Promise<T> {
    let pending: Promise<T> | undefined;
    return () => {
      if (pending) return pending;
      const current = Promise.resolve().then(read);
      pending = current;
      void current.then(() => { if (pending === current) pending = undefined; },
        () => { if (pending === current) pending = undefined; });
      return current;
    };
  }
  const readCatalog = singleFlight(catalog), readConfig = singleFlight(() => ports.config());
  const snapshot = async () => { const [options, config] = await within(Promise.all([readCatalog(),readConfig()]), 30_000, abort.signal); return createWizardSnapshot(options,config.directories); };
  /** P023 default name, P024: only for old cards that send no name; the folder is always the auto folder now. */
  async function defaultName(owner: string): Promise<string> {
    const taken: string[] = [];
    try { taken.push(...(await ports.existingNames?.(owner) ?? [])); }
    catch { logDiagnostic("INTERNAL", { operation: "bot.defaultName" }); }
    for (const op of Object.values(ports.store.get().operations)) {
      if (op.managerAppId === ports.appId && op.managerOwnerOpenId === owner && !isTerminalOp(op)) taken.push(op.name);
    }
    return defaultBotName({ locale: ports.locale, directoryName: null, taken });
  }
  const denied = (): CardActionResponse => ({toast:{type:"error",content:texts.m3ActionFailed}});
  const staleCard = (withdraw = false): CardActionResponse => ({
    toast: { type: "error", content: texts.m3FormExpired },
    ...(withdraw ? { card: { type: "raw" as const, data: closedCard("expired") } } : {}),
  });
  const checking = (): CardActionResponse => ({toast:{type:"info",content:texts.m3Creating}});
  const closedCard = (reason: "moved" | "abandoned" | "expired" | "reconcile") => setupClosedCard({ locale: ports.locale, reason });
  const authorized = (owner:string,verifiedAt?:string) => { const identity=ports.identity();return identity?.appId===ports.appId&&identity.openId===owner&&!!identity.verifiedAt&&(verifiedAt===undefined||identity.verifiedAt===verifiedAt); };
  const isCurrent = (form: Form) => !isStopped() && authorized(form.owner, form.verifiedAt) && now() < form.expiresAt;
  const isFormClosedNow = (formId: string) => forms.get(formId)?.closed === true || ports.store.get().wizardForms?.[formId]?.closed === true;
  const parseCarriedDraft = (rawDraft: unknown): Partial<WizardSelection> => {
    if (!object(rawDraft)) return {};
    const out: Partial<WizardSelection> = {};
    if (typeof rawDraft.role === "string") out.role = rawDraft.role;
    if (typeof rawDraft.provider === "string" && rawDraft.provider) out.provider = rawDraft.provider;
    if (typeof rawDraft.model === "string" && rawDraft.model) out.model = rawDraft.model;
    if (typeof rawDraft.modeId === "string" && rawDraft.modeId) out.modeId = rawDraft.modeId;
    if (typeof rawDraft.thinkingOptionId === "string" && rawDraft.thinkingOptionId) out.thinkingOptionId = rawDraft.thinkingOptionId;
    return out;
  };
  const card = (id:string,form:Form) => setupWizardCard({locale:ports.locale,formId:id,revision:form.revision,step:form.step === 3 ? 2 : form.step as 1|2,snapshot:form.snapshot,draft:form.draft});
  const closeForm = async (id:string, form:Form, toastInvalid = false):Promise<CardActionResponse> => {
    if(!form.closed){form.closed=true;form.pending=false;await save(id,form,true);}
    return toastInvalid ? staleCard(true) : {card:{type:"raw",data:closedCard("expired")}};
  };

  function findIncomplete(owner: string, excludeFormId?: string):
    | { kind: "operation"; id: string; name?: string; operation: BotSetupOperation }
    | { kind: "form"; id: string; name?: string; form: Form }
    | null {
    const storeState = ports.store.get();
    const activeOp = Object.values(storeState.operations).find(
      op => op.managerAppId === ports.appId && op.managerOwnerOpenId === owner && !isTerminalOp(op),
    );
    if (activeOp) {
      return { kind: "operation", id: activeOp.id, name: activeOp.name, operation: activeOp };
    }
    for (const [formId, entry] of Object.entries(storeState.wizardForms ?? {})) {
      if (formId === excludeFormId || entry.appId !== ports.appId || entry.owner !== owner || entry.closed || entry.withdrawn || now() >= entry.expiresAt) continue;
      if (!authorized(entry.owner, entry.verifiedAt)) continue;
      const linkedOp = storeState.operations[entry.operationId];
      if (linkedOp && isTerminalOp(linkedOp)) continue;
      const { appId: _appId, ...form } = entry;
      return { kind: "form", id: formId, name: entry.draft.role, form };
    }
    return null;
  }

  const ownerLanes = new Map<string, Promise<unknown>>();
  function inOwnerLane<T>(owner: string, run: () => Promise<T>): Promise<T> {
    const previous = ownerLanes.get(owner) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(run);
    ownerLanes.set(owner, current);
    void current.finally(() => { if (ownerLanes.get(owner) === current) ownerLanes.delete(owner); }).catch(() => {});
    return current;
  }

  const lanes = new Map<string, Promise<unknown>>();
  function inFormLane<T>(key: string, run: () => Promise<T>): Promise<T> {
    const previous = lanes.get(key) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(run);
    lanes.set(key, current);
    void current.finally(() => { if (lanes.get(key) === current) lanes.delete(key); }).catch(() => {});
    return current;
  }

  const localMessageLanes = new Map<string, Promise<unknown>>();
  function inMessageLane<T>(messageId: string, run: () => Promise<T>): Promise<T> {
    if (ports.runInMessageLane) return ports.runInMessageLane(messageId, run);
    const previous = localMessageLanes.get(messageId) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(run);
    localMessageLanes.set(messageId, current);
    void current.finally(() => { if (localMessageLanes.get(messageId) === current) localMessageLanes.delete(messageId); }).catch(() => {});
    return current;
  }

  function menu(event: { eventKey: string; operatorOpenId: string }): Promise<void> {
    if (stopped || event.eventKey !== "new_bot" || !authorized(event.operatorOpenId)) return Promise.resolve();
    return inOwnerLane(event.operatorOpenId, async () => {
      if (stopped || event.eventKey !== "new_bot" || !authorized(event.operatorOpenId)) return;
      const verifiedAt = ports.identity()!.verifiedAt;
      let data: WizardSnapshot;
      try {
        data = await snapshot();
        if (!data.providers.length || !data.directories.autoCreateRoot) {
          throw new Error("Setup options unavailable");
        }
      } catch {
        logDiagnostic("INTERNAL", { operation: "bot.setupConfig" });
        if (!stopped && authorized(event.operatorOpenId, verifiedAt)) {
          await ports.send(event.operatorOpenId, setupUnavailableCard(ports.locale));
        }
        return;
      }
      if (stopped || !authorized(event.operatorOpenId, verifiedAt)) return;
      const formId = randomId();
      if (forms.has(formId)) throw new Error("Duplicate form identity");
      const form: Form = {
        owner: event.operatorOpenId,
        verifiedAt,
        messageId: "",
        chatId: "",
        snapshot: data,
        expiresAt: now() + 30 * 60_000,
        operationId: randomId(),
        step: 1,
        revision: 0,
        draft: {},
        pending: false,
      };
      const delivery = await ports.send(form.owner, card(formId, form));
      if (!delivery.messageId || !delivery.chatId || stopped || !authorized(form.owner, verifiedAt)) {
        throw new Error("Form delivery unavailable");
      }
      form.messageId = delivery.messageId;
      form.chatId = delivery.chatId;

      // P026-G4: supersede all prior open forms for this owner without sending an incomplete prompt card.
      const supersededMessageIds = new Set<string>();
      const closedIds: string[] = [];
      const assertValid = () => {
        if (!isCurrent(form)) throw new Error("Form expired or authorization changed");
      };
      const persisted = await ports.store.update(state => {
        assertValid();
        state.wizardForms ??= {};
        for (const [oldId, oldEntry] of Object.entries(state.wizardForms)) {
          if (oldEntry.appId === ports.appId && oldEntry.owner === form.owner && !oldEntry.closed) {
            oldEntry.closed = true;
            oldEntry.pending = false;
            oldEntry.withdrawn = true;
            closedIds.push(oldId);
            if (oldEntry.messageId && oldEntry.messageId !== form.messageId && !state.operations[oldEntry.operationId]) {
              supersededMessageIds.add(oldEntry.messageId);
            }
          }
        }
        state.wizardForms[formId] = { appId: ports.appId, ...structuredClone(form) };
        const withdrawn = Object.entries(state.wizardForms)
          .filter(([, entry]) => entry.appId === ports.appId && entry.withdrawn)
          .sort(([a, x], [b, y]) => x.expiresAt - y.expiresAt || a.localeCompare(b));
        for (const [key] of withdrawn.slice(0, -withdrawnFormLimit)) delete state.wizardForms[key];
      }, assertValid);
      assertValid();
      for (const oldId of closedIds) {
        const mem = forms.get(oldId);
        if (mem) {
          mem.closed = true;
          mem.pending = false;
          mem.withdrawn = true;
        }
      }
      for (const [key, entry] of forms) {
        if (entry.withdrawn && !persisted.wizardForms?.[key]) forms.delete(key);
      }
      if (persisted.wizardForms?.[formId]) forms.set(formId, structuredClone(form));
      for (const oldMsgId of supersededMessageIds) {
        void ports.update?.(oldMsgId, closedCard("expired")).catch(() => {});
      }
    });
  }

  type AbandonOutcome = "abandoned" | "active" | "finishing" | "failed";
  const abandonToast = (outcome: Exclude<AbandonOutcome, "abandoned">): CardActionResponse => ({
    toast: {
      type: "error",
      content: outcome === "active"
        ? texts.m3CannotAbandonActive
        : outcome === "finishing"
          ? texts.m3AbandonStillFinishing
          : texts.m3ActionFailed,
    },
  });

  async function abandonOperation(op: BotSetupOperation, owner: string): Promise<AbandonOutcome> {
    if (op.appId || op.plannedAgentId || !["starting", "awaiting_confirmation", "needs_reconciliation"].includes(op.phase)) {
      return "active";
    }
    try {
      let result: unknown;
      if (ports.abandon) {
        result = await ports.abandon({ operationId: op.id, managerAppId: ports.appId, ownerOpenId: owner });
      } else if (op.confirmationMessageId) {
        result = await ports.cancel({ operationId: op.id, managerAppId: ports.appId, ownerOpenId: owner, messageId: op.confirmationMessageId });
      } else {
        return "active";
      }
      const settled = object(result) && typeof result.phase === "string"
        ? result as BotSetupOperation
        : ports.store.get().operations[op.id];
      if (!settled) return "finishing";
      if (settled.appId || settled.plannedAgentId || !["starting", "awaiting_confirmation", "needs_reconciliation", "cancelled"].includes(settled.phase)) {
        return "active";
      }
      return settled.phase === "cancelled" && !settled.appId && !settled.plannedAgentId ? "abandoned" : "finishing";
    } catch (error) {
      const msg = error instanceof Error ? error.message : "";
      if (msg === "Operation cannot be abandoned" || msg === "Confirmation is no longer active") return "active";
      logDiagnostic("INTERNAL", { operation: "bot.abandonOperation" });
      return "failed";
    }
  }

  async function replaceWithPrompt(
    input: CardAction,
    promptId: string,
    prompt: Prompt,
    target: NonNullable<ReturnType<typeof findIncomplete>>,
    oldFormId?: string,
  ): Promise<CardActionResponse> {
    if (isStopped() || !authorized(prompt.owner, prompt.verifiedAt)) return staleCard(true);
    const nextPromptId = randomId();
    if (prompts.has(nextPromptId)) throw new Error("Duplicate prompt identity");
    const nextPrompt: Prompt = {
      owner: prompt.owner,
      verifiedAt: prompt.verifiedAt,
      messageId: input.messageId,
      chatId: input.chatId,
      expiresAt: now() + 30 * 60_000,
      targetKind: target.kind,
      targetId: target.id,
    };
    const oldForm = oldFormId ? forms.get(oldFormId) : undefined;
    const closedOld = oldForm && oldForm.owner === prompt.owner && !oldForm.closed
      ? (() => {
        const copy = structuredClone(oldForm);
        copy.closed = true;
        copy.pending = false;
        copy.withdrawn = true;
        return copy;
      })()
      : undefined;
    const assertValid = () => {
      if (isStopped() || !authorized(prompt.owner, prompt.verifiedAt)) throw new Error("Authorization changed");
    };
    try {
      await ports.store.update(state => {
        assertValid();
        state.wizardForms ??= {};
        state.wizardPrompts ??= {};
        if (oldFormId && closedOld) state.wizardForms[oldFormId] = { appId: ports.appId, ...closedOld };
        for (const pEntry of Object.values(state.wizardPrompts)) {
          if (pEntry.appId === ports.appId && pEntry.owner === prompt.owner && !pEntry.closed) {
            pEntry.closed = true;
          }
        }
        if (state.wizardPrompts[promptId]) state.wizardPrompts[promptId].closed = true;
        state.wizardPrompts[nextPromptId] = { appId: ports.appId, ...structuredClone(nextPrompt) };
      }, assertValid);
    } catch {
      return staleCard(true);
    }
    if (oldFormId && closedOld) forms.set(oldFormId, closedOld);
    for (const pEntry of prompts.values()) {
      if (pEntry.owner === prompt.owner && !pEntry.closed) pEntry.closed = true;
    }
    prompts.set(nextPromptId, nextPrompt);
    if (oldForm?.messageId && oldForm.messageId !== input.messageId) {
      void ports.update?.(oldForm.messageId, closedCard("abandoned")).catch(() => {});
    }
    return {
      card: { type: "raw", data: setupIncompletePromptCard({ locale: ports.locale, promptId: nextPromptId, name: target.name }) },
    };
  }

  async function createFreshFormOnPrompt(input: CardAction, promptId: string, prompt: Prompt, oldFormId?: string): Promise<CardActionResponse> {
    const preCheck = findIncomplete(prompt.owner, oldFormId);
    if (preCheck) return replaceWithPrompt(input, promptId, prompt, preCheck, oldFormId);
    let latest: WizardSnapshot;
    try {
      latest = await within(snapshot(), 1200, abort.signal);
      if (!latest.providers.length || !latest.directories.autoCreateRoot) {
        throw new Error("Setup options unavailable");
      }
    } catch {
      logDiagnostic("INTERNAL", { operation: "bot.setupConfig" });
      return {
        toast: { type: "error", content: texts.m3SetupUnavailable },
        card: { type: "raw", data: setupUnavailableCard(ports.locale) },
      };
    }
    if (isStopped() || !authorized(prompt.owner, prompt.verifiedAt)) return staleCard(true);
    const postCheck = findIncomplete(prompt.owner, oldFormId);
    if (postCheck) return replaceWithPrompt(input, promptId, prompt, postCheck, oldFormId);
    const newFormId = randomId();
    if (forms.has(newFormId)) throw new Error("Duplicate form identity");
    const newForm: Form = {
      owner: prompt.owner,
      verifiedAt: prompt.verifiedAt,
      messageId: input.messageId,
      chatId: input.chatId,
      snapshot: latest,
      expiresAt: now() + 30 * 60_000,
      operationId: randomId(),
      step: 1,
      revision: 0,
      draft: {},
      pending: false,
    };
    const oldForm = oldFormId ? forms.get(oldFormId) : undefined;
    const oldMessageId = oldForm?.messageId;
    const closedForms: [string, Form][] = [];
    for (const [fId, entry] of forms) {
      if (entry.owner === prompt.owner && !entry.closed) {
        const copy = structuredClone(entry);
        copy.closed = true;
        copy.pending = false;
        copy.withdrawn = true;
        closedForms.push([fId, copy]);
      }
    }
    const assertValid = () => {
      if (isStopped() || !authorized(prompt.owner, prompt.verifiedAt)) throw new Error("Authorization changed");
    };
    const persisted = await ports.store.update(state => {
      assertValid();
      state.wizardForms ??= {};
      state.wizardPrompts ??= {};
      for (const [fId, copy] of closedForms) {
        state.wizardForms[fId] = { appId: ports.appId, ...copy };
      }
      state.wizardForms[newFormId] = { appId: ports.appId, ...structuredClone(newForm) };
      for (const [pId, pEntry] of Object.entries(state.wizardPrompts)) {
        if (pEntry.appId === ports.appId && pEntry.owner === prompt.owner && !pEntry.closed) {
          pEntry.closed = true;
        }
      }
      if (state.wizardPrompts[promptId]) state.wizardPrompts[promptId].closed = true;
    }, assertValid);
    assertValid();
    for (const [fId, copy] of closedForms) forms.set(fId, copy);
    if (persisted.wizardForms?.[newFormId]) forms.set(newFormId, newForm);
    for (const [pId, pEntry] of prompts) {
      if (pEntry.owner === prompt.owner && !pEntry.closed) pEntry.closed = true;
    }
    if (oldMessageId && oldMessageId !== input.messageId) {
      void ports.update?.(oldMessageId, closedCard("abandoned")).catch(() => {});
    }
    return { toast: { type: "info", content: texts.m3AbandonedRestarted }, card: { type: "raw", data: card(newFormId, newForm) } };
  }

  async function resumeOperationCard(input: CardAction, promptId: string, prompt: Prompt, op: BotSetupOperation): Promise<CardActionResponse> {
    const closeOwnerPrompts = async (updateOpMessageId?: string) => {
      const assertValid = () => {
        if (isStopped() || !authorized(prompt.owner, prompt.verifiedAt)) throw new Error("Authorization changed");
      };
      await ports.store.update(state => {
        assertValid();
        state.wizardPrompts ??= {};
        if (state.wizardPrompts[promptId]) state.wizardPrompts[promptId].closed = true;
        for (const pEntry of Object.values(state.wizardPrompts)) {
          if (pEntry.appId === ports.appId && pEntry.owner === prompt.owner && pEntry.targetId === op.id && !pEntry.closed) {
            pEntry.closed = true;
          }
        }
        if (updateOpMessageId && state.operations[op.id] && state.operations[op.id].phase === "awaiting_confirmation") {
          state.operations[op.id].confirmationMessageId = updateOpMessageId;
        }
      }, assertValid);
      for (const pEntry of prompts.values()) {
        if (pEntry.owner === prompt.owner && pEntry.targetId === op.id) pEntry.closed = true;
      }
      prompt.closed = true;
    };

    if (op.phase === "awaiting_confirmation" && op.expiresAt) {
      const url = ports.confirmationUrl?.(op.id);
      const remaining = Math.ceil((Date.parse(op.expiresAt) - now()) / 1000);
      if (url && Number.isSafeInteger(remaining) && remaining > 0) {
        const oldConfMsgId = op.confirmationMessageId;
        await closeOwnerPrompts(input.messageId);
        if (oldConfMsgId && oldConfMsgId !== input.messageId) {
          void ports.update?.(oldConfMsgId, closedCard("moved")).catch(() => {});
        }
        return {
          toast: { type: "info", content: texts.m3Resumed },
          card: { type: "raw", data: setupConfirmationCard({ locale: ports.locale, operationId: op.id, url, expiresInSeconds: remaining, name: op.name }) },
        };
      }
    }
    await closeOwnerPrompts();
    return {
      toast: { type: "info", content: texts.m3Resumed },
      card: {
        type: "raw",
        data: setupOperationStatusCard({
          locale: ports.locale,
          name: op.name,
          kind: op.phase === "needs_reconciliation" ? "needs_attention" : "in_progress",
        }),
      },
    };
  }

  async function handlePromptAction(input: CardAction): Promise<CardActionResponse> {
    if (stopped || !object(input.value) || !authorized(input.operatorOpenId)) return denied();
    const promptId = typeof input.value.promptId === "string" ? input.value.promptId : "";
    const choice = input.value.choice;
    if (!promptId || (choice !== "resume" && choice !== "abandon")) return staleCard(false);
    const storedPrompt = prompts.get(promptId);
    const prompt = storedPrompt && structuredClone(storedPrompt);
    if (!prompt || prompt.owner !== input.operatorOpenId || !authorized(prompt.owner, prompt.verifiedAt) ||
        prompt.messageId !== input.messageId || prompt.chatId !== input.chatId) {
      return staleCard(true);
    }
    if (prompt.closed || prompt.expiresAt <= now()) {
      if (!prompt.closed) {
        prompt.closed = true;
        await savePrompt(promptId, prompt, true);
      }
      return staleCard(true);
    }

    if (choice === "resume") {
      if (prompt.targetKind === "operation") {
        const op = ports.store.get().operations[prompt.targetId];
        if (!op || op.managerAppId !== ports.appId || op.managerOwnerOpenId !== input.operatorOpenId || isTerminalOp(op)) {
          prompt.closed = true;
          await savePrompt(promptId, prompt, true);
          return staleCard(true);
        }
        return resumeOperationCard(input, promptId, prompt, op);
      }
      return inFormLane(prompt.targetId, async () => {
        const storedForm = forms.get(prompt.targetId);
        const form = storedForm && structuredClone(storedForm);
        if (!form || form.owner !== input.operatorOpenId || !authorized(form.owner, form.verifiedAt) ||
            form.closed || form.withdrawn || form.expiresAt <= now()) {
          prompt.closed = true;
          await savePrompt(promptId, prompt, true);
          return staleCard(true);
        }
        const linkedOp = ports.store.get().operations[form.operationId];
        if (linkedOp) {
          if (isTerminalOp(linkedOp)) {
            prompt.closed = true;
            await savePrompt(promptId, prompt, true);
            return staleCard(true);
          }
          return resumeOperationCard(input, promptId, prompt, linkedOp);
        }
        if (form.pending && form.step === 4 && validating.has(prompt.targetId)) {
          return checking();
        }
        let invalidAfterRefresh = false;
        if (form.step === 1 || form.step === 2 || form.step === 3) {
          try {
            const latest = await within(snapshot(), 1200, abort.signal);
            if (!isStopped() && authorized(form.owner, form.verifiedAt) && now() < form.expiresAt) {
              const dirChanged = JSON.stringify(latest.directories) !== JSON.stringify(form.snapshot.directories);
              const providerValid = !form.draft.provider || latest.providers.some(p => p.id === form.draft.provider &&
                (!form.draft.model || p.models.some(m => m.id === form.draft.model)));
              if (dirChanged || ((form.step === 2 || form.step === 3) && !providerValid)) {
                form.snapshot = latest;
                invalidAfterRefresh = true;
              } else {
                form.snapshot = latest;
              }
            }
          } catch {
            // Keep existing snapshot if live read temporarily times out during resume.
          }
        }
        if (isStopped() || !authorized(form.owner, form.verifiedAt) || now() >= form.expiresAt) {
          prompt.closed = true;
          await savePrompt(promptId, prompt, true);
          return staleCard(true);
        }
        const oldMessageId = form.messageId;
        form.messageId = input.messageId;
        form.chatId = input.chatId;
        form.revision++;
        if (form.step === 3) form.step = 2;
        if (form.step === 4 && form.pending) form.pending = false;
        const assertValid = () => {
          if (!isCurrent(form)) throw new Error("Form expired or authorization changed");
        };
        await ports.store.update(state => {
          assertValid();
          state.wizardForms ??= {};
          state.wizardPrompts ??= {};
          state.wizardForms[prompt.targetId] = { appId: ports.appId, ...structuredClone(form) };
          if (state.wizardPrompts[promptId]) state.wizardPrompts[promptId].closed = true;
          for (const pEntry of Object.values(state.wizardPrompts)) {
            if (pEntry.appId === ports.appId && pEntry.owner === form.owner && pEntry.targetId === prompt.targetId && !pEntry.closed) {
              pEntry.closed = true;
            }
          }
        }, assertValid);
        forms.set(prompt.targetId, form);
        for (const pEntry of prompts.values()) {
          if (pEntry.owner === form.owner && pEntry.targetId === prompt.targetId) pEntry.closed = true;
        }
        prompt.closed = true;
        if (oldMessageId && oldMessageId !== input.messageId) {
          void ports.update?.(oldMessageId, closedCard("moved")).catch(() => {});
        }
        if (invalidAfterRefresh || form.step === 4) {
          return {
            toast: { type: "info", content: texts.m3Resumed },
            card: { type: "raw", data: setupWizardInvalidCard({ locale: ports.locale, formId: prompt.targetId, revision: form.revision }) },
          };
        }
        return {
          toast: { type: "info", content: texts.m3Resumed },
          card: { type: "raw", data: card(prompt.targetId, form) },
        };
      });
    }

    // choice === "abandon"
    if (prompt.targetKind === "operation") {
      const op = ports.store.get().operations[prompt.targetId];
      if (!op || op.managerAppId !== ports.appId || op.managerOwnerOpenId !== input.operatorOpenId || isTerminalOp(op)) {
        prompt.closed = true;
        await savePrompt(promptId, prompt, true);
        return staleCard(true);
      }
      const outcome = await abandonOperation(op, input.operatorOpenId);
      if (outcome !== "abandoned") return abandonToast(outcome);
      return createFreshFormOnPrompt(input, promptId, prompt);
    }
    return inFormLane(prompt.targetId, async () => {
      const storedForm = forms.get(prompt.targetId);
      const oldForm = storedForm && structuredClone(storedForm);
      if (!oldForm || oldForm.owner !== input.operatorOpenId || !authorized(oldForm.owner, oldForm.verifiedAt) ||
          oldForm.closed || oldForm.withdrawn || oldForm.expiresAt <= now()) {
        prompt.closed = true;
        await savePrompt(promptId, prompt, true);
        return staleCard(true);
      }
      const linkedOp = ports.store.get().operations[oldForm.operationId];
      if (linkedOp) {
        if (isTerminalOp(linkedOp)) {
          prompt.closed = true;
          await savePrompt(promptId, prompt, true);
          return staleCard(true);
        }
        const outcome = await abandonOperation(linkedOp, input.operatorOpenId);
        if (outcome !== "abandoned") return abandonToast(outcome);
      }
      return createFreshFormOnPrompt(input, promptId, prompt, prompt.targetId);
    });
  }

  async function handleAction(input:CardAction):Promise<CardActionResponse> {
    if(stopped||!object(input.value)||!authorized(input.operatorOpenId)) return denied();
    if(input.value.action==="new_bot_cancel"&&typeof input.value.operationId==="string") {
      const op=ports.store.get().operations[input.value.operationId];
      if (input.value.mode === "discard") {
        const ownsFormCard = [...forms.values()].some(
          f => f.messageId === input.messageId && f.owner === input.operatorOpenId && f.chatId === input.chatId,
        );
        if (!op || op.managerAppId !== ports.appId || op.managerOwnerOpenId !== input.operatorOpenId ||
            !op.managerVerifiedAt || !authorized(input.operatorOpenId, op.managerVerifiedAt) ||
            op.formChatId !== input.chatId ||
            (input.messageId !== op.formMessageId && input.messageId !== op.confirmationMessageId && !ownsFormCard)) {
          return staleCard(false);
        }
        if (isTerminalOp(op)) return staleCard(true);
        if (!isUncertainReconciliation(op)) return staleCard(false);
        if (ports.isRegistrationPending?.(op.id)) {
          return { toast: { type: "error", content: texts.m3AbandonStillFinishing } };
        }
        try {
          const assertDiscardValid = () => {
            if (isStopped() || !authorized(input.operatorOpenId, op.managerVerifiedAt)) {
              throw new Error("Authorization changed");
            }
          };
          await ports.store.update(state => {
            assertDiscardValid();
            const current = state.operations[op.id];
            if (!current || !isUncertainReconciliation(current)) throw new Error("Operation is no longer discardable");
            current.phase = "cancelled";
            current.confirmationClosedReason ??= "cancelled";
          }, assertDiscardValid);
          return {
            toast: { type: "info", content: texts.m3DiscardedToast },
            card: { type: "raw", data: setupWithdrawnCard({ locale: ports.locale, reason: "cancelled", name: op.name }) },
          };
        } catch {
          logDiagnostic("INTERNAL", { operation: "bot.discardUncertainSetup" });
          return denied();
        }
      }
      if(!op||op.managerAppId!==ports.appId||op.managerOwnerOpenId!==input.operatorOpenId||!op.managerVerifiedAt||!authorized(input.operatorOpenId,op.managerVerifiedAt)||op.formChatId!==input.chatId||op.confirmationMessageId!==input.messageId) return staleCard(false);
      if(!isPendingRegistration(op)||op.confirmationClosedReason) return staleCard(false);
      try { await ports.cancel({operationId:op.id,managerAppId:ports.appId,ownerOpenId:input.operatorOpenId,messageId:input.messageId});return {toast:{type:"info",content:texts.m3CancelledToast},card:{type:"raw",data:setupWithdrawnCard({locale:ports.locale,reason:"cancelled",name:op.name})}}; }
      catch {logDiagnostic("INTERNAL",{operation:"bot.cancelRegistration"});return denied();}
    }
    if(input.value.action==="new_bot_prompt") {
      return inOwnerLane(input.operatorOpenId, () => handlePromptAction(input));
    }
    if(input.value.action!=="new_bot_submit"||typeof input.value.formId!=="string") return denied();
    const id=input.value.formId, storedForm=forms.get(id), form=storedForm && structuredClone(storedForm);
    const existing=Object.values(ports.store.get().operations).find(op=>op.managerAppId===ports.appId&&op.managerOwnerOpenId===input.operatorOpenId&&op.formMessageId===input.messageId);
    if(existing) {
      if(isTerminalOp(existing)) return staleCard(true);
      if (!existing.managerVerifiedAt || !authorized(input.operatorOpenId, existing.managerVerifiedAt) || existing.formChatId !== input.chatId) {
        return denied();
      }
      if (isUncertainReconciliation(existing)) {
        return {
          toast: { type: "info", content: texts.m3NeedsAttentionTitle },
          card: { type: "raw", data: setupUncertainCard({ locale: ports.locale, operationId: existing.id, name: existing.name }) },
        };
      }
      return checking();
    }
    if(!form) return staleCard(false);
    if(form.owner!==input.operatorOpenId) return denied();
    if(!authorized(form.owner,form.verifiedAt)||form.messageId!==input.messageId||form.chatId!==input.chatId) {
      return staleCard(form.chatId===input.chatId && authorized(form.owner, form.verifiedAt));
    }
    if(form.closed||form.expiresAt<=now()) {
      return closeForm(id,form,true);
    }
    if(form.pending&&form.step===4&&(input.value.direction==="next"||input.value.direction==="create")&&input.value.revision===form.revision-1) {
      if (validating.has(id)) return checking();
      if (input.value.direction === "create") {
        // G-R02 checkpoint 1: restart after "Creating..." before operation persisted (0 apps, 0 agents).
        // Proceed with normal single-page creation strictly once instead of falsely reporting "options changed".
        form.pending = false;
        form.step = 1;
        form.revision = input.value.revision;
      } else {
        form.pending=false;form.revision++;await save(id,form);
        return {card:{type:"raw",data:setupWizardInvalidCard({locale:ports.locale,formId:id,revision:form.revision})}};
      }
    }
    if(input.value.revision!==form.revision||form.pending) return staleCard(false);
    const raw=object(input.formValue)?input.formValue:{};
    const carried=parseCarriedDraft(input.value.draft);
    const direction=input.value.direction;
    const shown=form.snapshot;
    const fail=async():Promise<CardActionResponse>=>{form.revision++;await save(id,form);return {card:{type:"raw",data:setupWizardInvalidCard({locale:ports.locale,formId:id,revision:form.revision})}};};

    // P026-G4: switching provider/model updates mode options in place while preserving typed name & draft.
    if (direction === "provider") {
      let latest: WizardSnapshot;
      try { latest = await within(snapshot(), 30_000, abort.signal); }
      catch { return denied(); }
      if (isStopped() || !authorized(form.owner, form.verifiedAt)) return staleCard(true);
      if (isFormClosedNow(id) || forms.get(id)?.revision !== form.revision) return staleCard(false);
      if (now() >= form.expiresAt) return closeForm(id, form, true);
      const rawPm = typeof input.option === "string" && input.option ? input.option : raw.providerModel;
      const pm = decodeProviderModel(rawPm);
      if (!pm) return fail();
      const provider = latest.providers.find(p => p.id === pm.provider);
      const model = provider?.models.find(m => m.id === pm.model);
      if (!latest.directories.autoCreateRoot || !provider || !model) {
        form.snapshot = latest;
        return fail();
      }
      const roleCandidate = typeof raw.role === "string" && isUsableBotName(raw.role)
        ? raw.role.trim()
        : (carried.role && isUsableBotName(carried.role) ? carried.role.trim() : form.draft.role);
      const previousProvider = form.draft.provider ?? carried.provider;
      const providerChanged = previousProvider !== pm.provider;
      const rawMode = typeof raw.modeId === "string" && raw.modeId ? raw.modeId : undefined;
      const modeCandidate = providerChanged ? undefined : (rawMode ?? carried.modeId ?? form.draft.modeId);
      const validMode = modeCandidate && provider.modes.some(m => m.id === modeCandidate) &&
        (!isKnownModeProvider(provider.id) || modeLabel(provider.id, modeCandidate, ports.locale) !== null)
        ? modeCandidate
        : recommendedModeForProvider(provider);
      form.snapshot = latest;
      form.draft = {
        ...(roleCandidate ? { role: roleCandidate } : {}),
        directoryKey: AUTO_DIRECTORY_KEY,
        provider: pm.provider,
        model: pm.model,
        ...(validMode ? { modeId: validMode } : {}),
      };
      form.revision++;
      await save(id, form);
      return { card: { type: "raw", data: card(id, form) } };
    }

    if ((direction==="next" && form.step<2 && raw.modeId===undefined) || direction==="restart" || direction==="back") {
      let latest: WizardSnapshot;
      try { latest=await within(snapshot(),1200,abort.signal); }
      catch { return denied(); }
      if(stopped||!authorized(form.owner,form.verifiedAt)) return staleCard(true);
      if (isFormClosedNow(id) || forms.get(id)?.revision !== form.revision) return staleCard(false);
      if(now()>=form.expiresAt) return closeForm(id,form,true);
      if(direction!=="restart" && (JSON.stringify(latest.directories)!==JSON.stringify(form.snapshot.directories) ||
          (direction==="back" && (form.step===2 || form.step===3) && !latest.providers.some(p=>p.id===form.draft.provider)))) {
        form.snapshot=latest;form.revision++;await save(id,form);
        return {card:{type:"raw",data:setupWizardInvalidCard({locale:ports.locale,formId:id,revision:form.revision})}};
      }
      form.snapshot=latest;
    }
    if(direction==="restart") {form.step=1;form.draft={};form.revision++;await save(id,form);return {card:{type:"raw",data:card(id,form)}};}
    if(direction==="back"&&(form.step===2||form.step===3)) {form.step=1;form.revision++;await save(id,form);return {card:{type:"raw",data:card(id,form)}};}
    if((direction!=="next"&&direction!=="create")||form.step===4) return denied();

    // Legacy 2-step Step-1 card compatibility (L-PUBLISHED-FORMAT): direction==="next" at step 1 without modeId.
    if (direction === "next" && form.step === 1 && raw.modeId === undefined) {
      const nameProblem=raw.role===undefined?null:botNameProblem(raw.role);
      if(nameProblem) return {toast:{type:"error",content:nameProblem==="too_long"?texts.m3NameTooLongToast:texts.m3NameUnusable}};
      const pm=decodeProviderModel(raw.providerModel);
      if(!pm) return fail();
      const directory=!!form.snapshot.directories.autoCreateRoot;
      const provider=form.snapshot.providers.find(p=>p.id===pm.provider);
      const model=provider?.models.find(m=>m.id===pm.model);
      const shownModel=shown.providers.find(p=>p.id===pm.provider)?.models.some(m=>m.id===pm.model);
      if(!directory||!provider||!model||!shownModel) return fail();
      const samePm=form.draft.provider===pm.provider&&form.draft.model===pm.model;
      const role=isUsableBotName(raw.role)?raw.role.trim():await defaultName(form.owner);
      form.draft={
        role,
        directoryKey:AUTO_DIRECTORY_KEY,
        provider:pm.provider,
        model:pm.model,
        ...(samePm&&form.draft.thinkingOptionId?{thinkingOptionId:form.draft.thinkingOptionId}:{}),
        ...(samePm&&form.draft.modeId?{modeId:form.draft.modeId}:{}),
      };
      form.step=2;form.revision++;await save(id,form);
      return {card:{type:"raw",data:card(id,form)}};
    }

    // P026-G4 single-page create (direction === "create") or legacy step-2 final submission.
    let role: string;
    if (raw.role !== undefined) {
      const nameProblem = botNameProblem(raw.role);
      if (nameProblem) {
        return { toast: { type: "error", content: nameProblem === "too_long" ? texts.m3NameTooLongToast : texts.m3NameUnusable } };
      }
      role = (raw.role as string).trim();
    } else if (carried.role !== undefined || form.draft.role !== undefined) {
      const candidate = carried.role ?? form.draft.role;
      const nameProblem = botNameProblem(candidate);
      if (nameProblem) {
        return { toast: { type: "error", content: nameProblem === "too_long" ? texts.m3NameTooLongToast : texts.m3NameUnusable } };
      }
      role = candidate!.trim();
    } else if (raw.directoryKey !== undefined) {
      role = await defaultName(form.owner);
    } else {
      return { toast: { type: "error", content: texts.m3NameUnusable } };
    }

    const decodedPm = raw.providerModel !== undefined ? decodeProviderModel(raw.providerModel) : null;
    if (raw.providerModel !== undefined && !decodedPm) return fail();
    const providerId = decodedPm?.provider ?? carried.provider ?? form.draft.provider;
    const modelId = decodedPm?.model ?? carried.model ?? form.draft.model;
    const provider = providerId ? form.snapshot.providers.find(p => p.id === providerId) : undefined;
    const model = provider && modelId ? provider.models.find(m => m.id === modelId) : undefined;
    const shownModel = providerId && modelId
      ? shown.providers.find(p => p.id === providerId)?.models.some(m => m.id === modelId)
      : false;
    if (!form.snapshot.directories.autoCreateRoot || !provider || !model || !shownModel) return fail();

    let modeId: string | undefined;
    if (provider.modes.length > 0) {
      const candidateMode = typeof raw.modeId === "string" && raw.modeId
        ? raw.modeId
        : (carried.modeId ?? form.draft.modeId ?? recommendedModeForProvider(provider));
      const modeAllowed = !!candidateMode &&
        provider.modes.some(m => m.id === candidateMode) &&
        (!isKnownModeProvider(provider.id) || modeLabel(provider.id, candidateMode, ports.locale) !== null);
      if (!modeAllowed) {
        const nextMode = recommendedModeForProvider(provider);
        form.step = 1;
        form.draft = {
          role,
          directoryKey: AUTO_DIRECTORY_KEY,
          provider: provider.id,
          model: model.id,
          ...(nextMode ? { modeId: nextMode } : {}),
        };
        form.revision++;
        await save(id, form);
        return {
          toast: {
            type: "error",
            content: fillTemplate(texts.m3ModeMismatchToast, {
              provider: providerDisplayName(provider.id, provider.label, ports.locale),
            }),
          },
          card: { type: "raw", data: card(id, form) },
        };
      }
      modeId = candidateMode;
    }

    let thinkingOptionId: string | undefined;
    if (model.thinkingOptions.length > 0) {
      const candidateThinking = typeof raw.thinkingOptionId === "string" && raw.thinkingOptionId
        ? raw.thinkingOptionId
        : (carried.thinkingOptionId ?? form.draft.thinkingOptionId ?? recommendedThinkingOptionId(model) ?? model.thinkingOptions[0]?.id);
      if (!candidateThinking || !model.thinkingOptions.some(t => t.id === candidateThinking)) return fail();
      thinkingOptionId = candidateThinking;
    }

    const selection: WizardSelection = {
      role,
      directoryKey: AUTO_DIRECTORY_KEY,
      provider: provider.id,
      model: model.id,
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
      ...(modeId ? { modeId } : {}),
    };
    if (!validateWizardSelection(selection, form.snapshot).ok) return fail();
    form.draft = selection;
    form.pending = true;
    form.step = 4;
    form.revision++;
    await save(id, form);
    validating.add(id);
    const current = () => isCurrent(form) && !isFormClosedNow(id);
    const assertCurrent = () => {
      if (!current()) throw new Error("Form expired or authorization changed");
    };
    const showInvalid = async (invalidCard: object) => {
      if (ports.update) {
        await inMessageLane(form.messageId, () => ports.update!(form.messageId, invalidCard));
        if (current()) await save(id, form);
      } else {
        const delivery = await ports.send(form.owner, invalidCard);
        if (delivery.chatId === form.chatId && current()) {
          form.messageId = delivery.messageId;
          await save(id, form);
        }
      }
    };
    const work = (async () => {
      try {
        const latest = await snapshot();
        assertCurrent();
        const valid = validateWizardSelection(selection, latest);
        if (!valid.ok || JSON.stringify(latest.directories) !== JSON.stringify(form.snapshot.directories)) {
          form.snapshot = latest;
          form.pending = false;
          form.step = 1;
          await showInvalid(setupWizardInvalidCard({ locale: ports.locale, formId: id, revision: form.revision }));
          return;
        }
        const data = await prepareWizardProvision(selection, latest, form.operationId);
        assertCurrent();
        const result = await acceptProvision(ports.store, { id: form.operationId, managerAppId: ports.appId, managerOwnerOpenId: form.owner, managerVerifiedAt: form.verifiedAt, formMessageId: form.messageId, formChatId: form.chatId, description: texts.m3AppDescription, ...data }, assertCurrent);
        try { assertCurrent(); }
        catch (error) {
          if (result.kind === "accepted") await discardUnstartedProvision(ports.store, result.operation.id, "starting");
          throw error;
        }
        if (result.kind === "busy") {
          form.pending = false;
          form.step = 1;
          const op = result.operation;
          if (isUncertainReconciliation(op) && op.managerOwnerOpenId === form.owner) {
            await showInvalid(setupUncertainCard({ locale: ports.locale, operationId: op.id, name: op.name }));
            return;
          }
          const remaining = op.phase === "awaiting_confirmation" && !op.confirmationClosedReason && op.expiresAt
            ? Math.max(0, Math.ceil((Date.parse(op.expiresAt) - now()) / 1000)) : undefined;
          await showInvalid(setupWizardInvalidCard({ locale: ports.locale, formId: id, revision: form.revision, kind: "busy", remainingSeconds: remaining }));
          return;
        }
        if (result.kind === "accepted") await ports.start(result.operation.id, current);
      } catch {
        logDiagnostic("INTERNAL", { operation: "bot.setupAcceptance" });
        form.pending = false;
        form.step = 1;
        if (!isStopped() && authorized(form.owner, form.verifiedAt)) {
          if (now() >= form.expiresAt) {
            await inFormLane(id, async () => {
              if (!isStopped() && authorized(form.owner, form.verifiedAt) && now() >= form.expiresAt && !forms.get(id)?.closed) {
                await closeForm(id, form);
              }
            });
            return;
          }
          try {
            await showInvalid(setupWizardInvalidCard({ locale: ports.locale, formId: id, revision: form.revision, kind: "failed" }));
          } catch { logDiagnostic("INTERNAL", { operation: "bot.setupFeedback" }); }
        }
      }
    })();
    tasks.add(work); void work.then(() => { tasks.delete(work); validating.delete(id); }, () => { tasks.delete(work); validating.delete(id); });
    return { ...checking(), card: { type: "raw", data: setupCreatingCard({ locale: ports.locale, name: selection.role }) } };
  }
  function action(input: CardAction): Promise<CardActionResponse> {
    const startedAt = now();
    const formId = object(input.value) && typeof input.value.formId === "string" ? input.value.formId : "";
    const run = object(input.value) && input.value.action === "new_bot_prompt"
      ? inOwnerLane(input.operatorOpenId, () => handlePromptAction(input))
      : inFormLane(formId, () => handleAction(input));
    return run.then(response => {
      const formSnapshot = formId ? forms.get(formId) : undefined;
      const expectedRevision = formSnapshot?.revision;
      const isCreating = !!formSnapshot && formSnapshot.pending === true && formSnapshot.step === 4;
      const isExistingOp = formId !== "" && Object.values(ports.store.get().operations).some(
        op => op.managerAppId === ports.appId && op.managerOwnerOpenId === input.operatorOpenId && op.formMessageId === input.messageId,
      );
      const cardStage = isCreating
        ? SETUP_STAGE.CREATING
        : isExistingOp || (object(input.value) && input.value.action === "new_bot_cancel")
          ? SETUP_STAGE.TERMINAL
          : SETUP_STAGE.FORM;
      const canPatchNow = () => {
        if (isStopped() || !authorized(input.operatorOpenId)) return false;
        if (!formId || cardStage === SETUP_STAGE.TERMINAL) return true;
        const latest = forms.get(formId);
        if (!latest || isFormClosedNow(formId)) return false;
        if (latest.messageId !== input.messageId || latest.revision !== expectedRevision) return false;
        // G-R03: verify live operation phase before PATCHing so stages advance monotonically and never regress.
        const liveOp = ports.store.get().operations[latest.operationId];
        if (liveOp && operationStageRank(liveOp) > cardStage) return false;
        return true;
      };
      return patchIfSlow({
        startedAt,
        now,
        messageId: input.messageId,
        response,
        canPatch: canPatchNow,
        update: ports.update
          ? (messageId, nextCard) => inMessageLane(messageId, async () => {
            if (!canPatchNow()) return;
            await ports.update!(messageId, nextCard);
          })
          : undefined,
        onError: () => logDiagnostic("INTERNAL", { operation: "bot.setupSlowPatch" }),
      });
    });
  }
  async function sweepExpiredForms() {
    let failure: { error: unknown } | undefined;
    for (const [id, entry] of forms) {
      if (isStopped() || entry.expiresAt>now() || entry.withdrawn) continue;
      try {
        await inFormLane(id, async () => {
          const current = forms.get(id);
          if (isStopped() || !current || current.expiresAt > now() || current.withdrawn) return;
          const form = structuredClone(current);
          if (ports.store.get().operations[form.operationId]) {
            form.closed = true;
            form.pending = false;
            form.withdrawn = true;
            await save(id, form, true);
            return;
          }
          if (!form.closed) {
            form.closed = true;
            form.pending = false;
            await save(id, form, true);
          }
          if (isStopped() || !ports.update) return;
          await inMessageLane(form.messageId, async () => {
            if (isStopped() || ports.store.get().operations[form.operationId]) return;
            await ports.update!(form.messageId, closedCard("expired"));
          });
          if (isStopped()) return;
          form.withdrawn = true;
          await save(id, form, true);
        });
      } catch (error) {
        failure ??= { error };
      }
    }
    // Keep the sweep's error reporting after every eligible card has been tried.
    if (failure) throw failure.error;
  }
  let sweep: Promise<void> | undefined;
  function expireForms(): Promise<void> {
    if (sweep || isStopped()) return Promise.resolve();
    sweep = sweepExpiredForms().finally(() => { sweep = undefined; });
    return sweep;
  }
  return {
    menu,
    action,
    expireForms,
    /** 「我的机器人」列表用来显示模型友好名称和目录名；读不到时由调用方退回原始值。 */
    displaySnapshot: () => within(snapshot(), 5_000, abort.signal),
    async stop() {
      stopped = true;
      abort.abort();
      await Promise.allSettled([...ownerLanes.values(), ...lanes.values(), ...localMessageLanes.values(), ...tasks, sweep]);
    },
  };
}
type SetupServicePorts = Omit<Ports, "start" | "cancel" | "abandon" | "confirmationUrl"> & {
  management?: ManagementService;
  managementSettings?: ManagementSettingsPort;
  registerApp: RegisterApp;
  secrets: RegistrationPorts["secrets"];
  withIdentityLock?: RegistrationPorts["withIdentityLock"];
  assertAppAvailable?: RegistrationPorts["assertAppAvailable"];
  update(messageId: string, card: object): Promise<void>;
  sweepIntervalMs?: number;
};

export async function createSetupService(ports: SetupServicePorts) {
  let stopped = false;
  const now = ports.now ?? Date.now;
  const tasks = new Set<Promise<unknown>>();
  const track = <T>(promise: Promise<T>): Promise<T> => {
    tasks.add(promise);
    void promise.then(() => tasks.delete(promise), () => tasks.delete(promise));
    return promise;
  };
  // G-R03: serialize all PATCH updates targeting the same setup card messageId so stage transitions never reorder.
  const messageLanes = new Map<string, Promise<unknown>>();
  const inMessageLane = <T>(messageId: string, run: () => Promise<T>): Promise<T> => {
    const previous = messageLanes.get(messageId) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(run);
    messageLanes.set(messageId, current);
    void current.finally(() => { if (messageLanes.get(messageId) === current) messageLanes.delete(messageId); }).catch(() => {});
    return current;
  };
  const registration = new ProvisionRegistration({ store: ports.store, locale: ports.locale,
    now: ports.now ? () => new Date(ports.now!()) : undefined,
    registerApp: ports.registerApp, secrets: ports.secrets,
    withIdentityLock: ports.withIdentityLock, assertAppAvailable: ports.assertAppAvailable,
    cards: { send: async (owner, card) => {
      const operation = Object.values(ports.store.get().operations).find(op => op.managerAppId === ports.appId && op.managerOwnerOpenId === owner && op.phase === "awaiting_confirmation");
      const identity = ports.identity();
      if (!operation?.formMessageId || !operation.formChatId || !operation.managerVerifiedAt || stopped || identity?.appId !== ports.appId ||
          identity.openId !== owner || identity.verifiedAt !== operation.managerVerifiedAt) throw new Error("Confirmation source unavailable");
      await inMessageLane(operation.formMessageId, async () => {
        const live = ports.store.get().operations[operation.id];
        if (live && operationStageRank(live) > SETUP_STAGE.AWAITING_CONFIRMATION) return;
        await ports.update(operation.formMessageId, card);
      });
      return operation.formMessageId;
    }, update: (messageId, card) => inMessageLane(messageId, () => ports.update(messageId, card)) } });
  const manager = createManagerMenu({ ...ports,
    existingNames: ports.existingNames ?? (owner => ports.management?.ownedNames(owner) ?? []),
    runInMessageLane: inMessageLane,
    isRegistrationPending: id => registration.pending(id),
    start: (id, isCurrent) => track(registration.start(id, () => !stopped && isCurrent()).finally(() => {
      if (!stopped) ports.onRegistrationSettled?.(id);
    })),
    cancel: input => track(registration.cancel(input, { deferPatchMs: 10_000 })),
    abandon: input => track(registration.abandon(input)),
    confirmationUrl: id => registration.confirmationUrl(id),
  });
  const management = ports.management ? createManagementHandler({ ...ports, service: ports.management, display: () => manager.displaySnapshot(), settings: ports.managementSettings }) : undefined;
  for (const op of Object.values(ports.store.get().operations)) {
    ports.signal?.throwIfAborted();
    if (op.managerAppId === ports.appId && op.phase === "starting") {
      await ports.store.update(state => {
        ports.signal?.throwIfAborted();
        const current = state.operations[op.id];
        if (current?.managerAppId === ports.appId && current.phase === "starting") {
          current.phase = "needs_reconciliation"; current.errorCode = "REGISTRATION_INTERRUPTED";
        }
      });
    }
    ports.signal?.throwIfAborted();
    if (op.managerAppId === ports.appId && (op.phase === "awaiting_confirmation" || op.phase === "saving_credentials" || (op.phase === "needs_reconciliation" && op.errorCode === "REGISTRATION_UNKNOWN"))) {
      await registration.recover(op.id, ports.signal);
    }
  }
  ports.signal?.throwIfAborted();
  const timer = setInterval(() => {
    if (stopped) return;
    void manager.expireForms().catch(() => logDiagnostic("INTERNAL", { operation: "bot.expireForm" }));
    for (const op of Object.values(ports.store.get().operations)) {
      if (op.managerAppId === ports.appId && !op.appId && op.phase === "needs_reconciliation" && op.errorCode === "REGISTRATION_UNKNOWN" &&
          !registration.pending(op.id) && op.expiresAt && Date.parse(op.expiresAt) <= now()) {
        void track(registration.recover(op.id, ports.signal)).catch(() => logDiagnostic("INTERNAL", { operation: "bot.recoverExpiredRegistration" }));
      } else if (op.managerAppId === ports.appId && isPendingRegistration(op) &&
          !op.confirmationClosedReason && op.expiresAt && Date.parse(op.expiresAt) <= now()) {
        void track(registration.expire(op.id)).catch(() => logDiagnostic("INTERNAL", { operation: "bot.expireRegistration" }));
      }
      const messageId = op.confirmationMessageId;
      if (op.managerAppId === ports.appId && op.confirmationClosedReason && messageId &&
          (op.confirmationNextAt ?? 0) <= now() && !registration.isWithdrawn(messageId, op.confirmationClosedReason, op.confirmationWithdrawn)) {
        void track(registration.withdrawClosed(op.id)).catch(() => {
          logDiagnostic("INTERNAL", { operation: "bot.withdrawConfirmation" });
        });
      }
    }
  }, ports.sweepIntervalMs ?? 5000);
  timer.unref();
  return {
    menu: (event: Parameters<typeof manager.menu>[0]) => stopped ? Promise.resolve() : track(event.eventKey === "list_bots" && management ? management.menu(event) : manager.menu(event)),
    action: (action: CardAction) => stopped ? Promise.resolve({}) : track(
      management && (management.owns(action.messageId, action.value) || isManagementCardAction(action.value))
        ? management.action(action)
        : manager.action(action),
    ),
    registrationPending: (id: string) => registration.pending(id),
    ownsManagementCard: (messageId: string, value?: unknown) => management?.owns(messageId, value) === true,
    async stop() { stopped = true; clearInterval(timer); await manager.stop(); while (tasks.size || messageLanes.size) await Promise.allSettled([...tasks, ...messageLanes.values()]); },
  };
}
