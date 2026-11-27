import { randomUUID } from "node:crypto";
import { ROLE_TENANT_SCOPES } from "../../shared/role-scopes.ts";
import { createWizardSnapshot, validateWizardSelection, type WizardSnapshot, type WizardSelection } from "../../shared/provision.ts";
import type { Locale } from "../../shared/settings.ts";
import type { CardAction, CardActionResponse } from "../core/types.ts";
import { messages } from "../i18n.ts";
import { logDiagnostic } from "../diag/log.ts";
import type { BotOperationsStore } from "../store/bot-operations.ts";
import { acceptProvision, discardUnstartedProvision, prepareWizardProvision } from "./provision.ts";
import { setupWithdrawnCard, setupWizardCard, setupWizardInvalidCard } from "./setup-cards.ts";
import { readWizardCatalog } from "../paseo/daemon.ts";
import { dirname } from "node:path";
import { within } from "../paseo/deadline.ts";
import type { LarkModule } from "../channel/feishu/runtime-loader.ts";
import { isPendingRegistration, ProvisionRegistration, type RegisterApp, type RegistrationPorts } from "../channel/feishu/register-app.ts";
import { createManagementHandler } from "./management-handler.ts";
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
  randomId?: () => string;
  now?: () => number;
  signal?: AbortSignal;
};
type Form = { owner:string; verifiedAt:string; messageId:string; chatId:string; snapshot:WizardSnapshot; expiresAt:number; operationId:string; step:1|2|3|4; revision:number; draft:Partial<WizardSelection>; pending:boolean; closed?:boolean; withdrawn?:boolean };
const withdrawnFormLimit = 100;
const object = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

export function createManagerMenu(ports: Ports) {
  const forms = new Map<string, Form>(Object.entries(ports.store.get().wizardForms ?? {})
    .filter(([, form]) => form.appId === ports.appId)
    .map(([id, { appId: _appId, ...form }]) => [id, form]));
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
  const denied = (): CardActionResponse => ({toast:{type:"error",content:texts.m3FailedBody}});
  const checking = (): CardActionResponse => ({toast:{type:"info",content:texts.b6Checking}});
  const closedCard = () => ({schema:"2.0",body:{elements:[{tag:"markdown",content:texts.m3ConfirmationClosed}]}});
  const authorized = (owner:string,verifiedAt?:string) => { const identity=ports.identity();return identity?.appId===ports.appId&&identity.openId===owner&&!!identity.verifiedAt&&(verifiedAt===undefined||identity.verifiedAt===verifiedAt); };
  const isCurrent = (form: Form) => !isStopped() && authorized(form.owner, form.verifiedAt) && now() < form.expiresAt;
  const card = (id:string,form:Form) => setupWizardCard({locale:ports.locale,formId:id,revision:form.revision,step:form.step as 1|2|3,snapshot:form.snapshot,draft:form.draft});
  const closeForm = async (id:string, form:Form):Promise<CardActionResponse> => {
    if(!form.closed){form.closed=true;form.pending=false;await save(id,form,true);}
    return {card:{type:"raw",data:closedCard()}};
  };
  async function menu(event:{eventKey:string;operatorOpenId:string}):Promise<void> {
    if(stopped||event.eventKey!=="new_bot"||!authorized(event.operatorOpenId)) return;
    const verifiedAt=ports.identity()!.verifiedAt; let data:WizardSnapshot;
    try { data=await snapshot(); if(!data.providers.length||(!data.directories.directories.length&&!data.directories.autoCreateRoot)) throw new Error("Setup options unavailable"); }
    catch { logDiagnostic("INTERNAL",{operation:"bot.setupConfig"}); if(!stopped&&authorized(event.operatorOpenId,verifiedAt)) await ports.send(event.operatorOpenId,{schema:"2.0",header:{title:{tag:"plain_text",content:texts.m3Failed},template:"red"},body:{elements:[{tag:"markdown",content:texts.m3SetupUnavailable}]}});return; }
    const formId=randomId();if(forms.has(formId)) throw new Error("Duplicate form identity");
    const form:Form={owner:event.operatorOpenId,verifiedAt,messageId:"",chatId:"",snapshot:data,expiresAt:now()+30*60_000,operationId:randomId(),step:1,revision:0,draft:{},pending:false};
    if(stopped||!authorized(form.owner,verifiedAt)) return;
    const delivery=await ports.send(form.owner,card(formId,form));
    if(!delivery.messageId||!delivery.chatId||stopped||!authorized(form.owner,verifiedAt)) throw new Error("Form delivery unavailable");
    form.messageId=delivery.messageId;form.chatId=delivery.chatId;await save(formId,form);forms.set(formId,form);
  }
  async function handleAction(input:CardAction):Promise<CardActionResponse> {
    if(stopped||!object(input.value)||!authorized(input.operatorOpenId)) return denied();
    if(input.value.action==="new_bot_cancel"&&typeof input.value.operationId==="string") {
      const op=ports.store.get().operations[input.value.operationId];
      if(!op||op.managerAppId!==ports.appId||op.managerOwnerOpenId!==input.operatorOpenId||!op.managerVerifiedAt||!authorized(input.operatorOpenId,op.managerVerifiedAt)||op.formChatId!==input.chatId||op.confirmationMessageId!==input.messageId) return denied();
      try { await ports.cancel({operationId:op.id,managerAppId:ports.appId,ownerOpenId:input.operatorOpenId,messageId:input.messageId});return {toast:{type:"info",content:texts.m3ConfirmationClosed},card:{type:"raw",data:setupWithdrawnCard({locale:ports.locale,reason:"cancelled"})}}; }
      catch {logDiagnostic("INTERNAL",{operation:"bot.cancelRegistration"});return denied();}
    }
    if(input.value.action!=="new_bot_submit"||typeof input.value.formId!=="string") return denied();
    const id=input.value.formId, storedForm=forms.get(id), form=storedForm && structuredClone(storedForm);
    const existing=Object.values(ports.store.get().operations).find(op=>op.managerAppId===ports.appId&&op.managerOwnerOpenId===input.operatorOpenId&&op.formMessageId===input.messageId);
    if(existing) return existing.managerVerifiedAt&&authorized(input.operatorOpenId,existing.managerVerifiedAt)&&existing.formChatId===input.chatId?checking():denied();
    if(!form||form.owner!==input.operatorOpenId||!authorized(form.owner,form.verifiedAt)||form.messageId!==input.messageId||form.chatId!==input.chatId) return denied();
    if(form.closed||form.expiresAt<=now()) {
      return closeForm(id,form);
    }
    if(form.pending&&form.step===4&&input.value.direction==="next"&&input.value.revision===form.revision-1) {
      if (validating.has(id)) return checking();
      form.pending=false;form.revision++;await save(id,form);
      return {card:{type:"raw",data:setupWizardInvalidCard({locale:ports.locale,formId:id,revision:form.revision})}};
    }
    if(input.value.revision!==form.revision||form.pending) return denied();
    const raw=object(input.formValue)?input.formValue:{};
    const direction=input.value.direction;
    const shown=form.snapshot;
    if ((direction==="next" && form.step<3) || direction==="restart" || direction==="back") {
      let latest: WizardSnapshot;
      try { latest=await within(snapshot(),1200,abort.signal); }
      catch { return denied(); }
      if(stopped||!authorized(form.owner,form.verifiedAt)) return denied();
      if(now()>=form.expiresAt) return closeForm(id,form);
      if(direction!=="restart" && (JSON.stringify(latest.directories)!==JSON.stringify(form.snapshot.directories) ||
          (direction==="back" && form.step===3 && !latest.providers.some(p=>p.id===form.draft.provider)))) {
        form.snapshot=latest;form.revision++;await save(id,form);
        return {card:{type:"raw",data:setupWizardInvalidCard({locale:ports.locale,formId:id,revision:form.revision})}};
      }
      form.snapshot=latest;
    }
    if(direction==="restart") {form.step=1;form.draft={};form.revision++;await save(id,form);return {card:{type:"raw",data:card(id,form)}};}
    if(direction==="back"&&form.step>1&&form.step<4) {form.step=(form.step-1) as 1|2;form.revision++;await save(id,form);return {card:{type:"raw",data:card(id,form)}};}
    if(direction!=="next"||form.step===4) return denied();
    const fail=async():Promise<CardActionResponse>=>{form.revision++;await save(id,form);return {card:{type:"raw",data:setupWizardInvalidCard({locale:ports.locale,formId:id,revision:form.revision})}};};
    if(form.step===1) {
      if(typeof raw.role!=="string"||!raw.role.trim()||raw.role.trim().length>200||/[\u0000-\u001f\u007f]/.test(raw.role)||typeof raw.directoryKey!=="string"||typeof raw.provider!=="string") return fail();
      const directory=form.snapshot.directories.directories.some(d=>d.key===raw.directoryKey)||(raw.directoryKey==="__auto__"&&!!form.snapshot.directories.autoCreateRoot);
      const provider=form.snapshot.providers.find(p=>p.id===raw.provider);
      if(!directory||!provider||!provider.models.length||!shown.providers.some(p=>p.id===raw.provider)) return fail();
      form.draft={role:raw.role.trim(),directoryKey:raw.directoryKey,provider:raw.provider};form.step=2;form.revision++;await save(id,form);
      return {card:{type:"raw",data:card(id,form)}};
    }
    if(form.step===2) {
      const provider=form.snapshot.providers.find(p=>p.id===form.draft.provider);
      if(typeof raw.model!=="string"||!provider?.models.some(m=>m.id===raw.model)||!shown.providers.find(p=>p.id===form.draft.provider)?.models.some(m=>m.id===raw.model)) return fail();
      form.draft={...form.draft,model:raw.model,thinkingOptionId:undefined,modeId:undefined};form.step=3;form.revision++;await save(id,form);
      return {card:{type:"raw",data:card(id,form)}};
    }
    const selection={...form.draft,...(typeof raw.thinkingOptionId==="string"?{thinkingOptionId:raw.thinkingOptionId}:{}),...(typeof raw.modeId==="string"?{modeId:raw.modeId}:{})};
    if(!validateWizardSelection(selection,form.snapshot).ok) return fail();
    form.pending=true;form.step=4;form.revision++;await save(id,form);
    validating.add(id);
    const current = () => isCurrent(form);
    const assertCurrent = () => {
      if (!current()) throw new Error("Form expired or authorization changed");
    };
    const work=(async()=>{
      try {
        const latest=await snapshot();
        assertCurrent();
        const valid=validateWizardSelection(selection,latest);
        if(!valid.ok||JSON.stringify(latest.directories)!==JSON.stringify(form.snapshot.directories)) {
          form.snapshot=latest;form.pending=false;
          const delivery=await ports.send(form.owner,setupWizardInvalidCard({locale:ports.locale,formId:id,revision:form.revision}));
          if(delivery.chatId===form.chatId&&current()) {form.messageId=delivery.messageId;await save(id,form);}
          return;
        }
        const data=await prepareWizardProvision(selection,latest,form.operationId);
        assertCurrent();
        const result=await acceptProvision(ports.store,{id:form.operationId,managerAppId:ports.appId,managerOwnerOpenId:form.owner,managerVerifiedAt:form.verifiedAt,formMessageId:form.messageId,formChatId:form.chatId,description:"",...data},assertCurrent);
        try { assertCurrent(); }
        catch (error) {
          if(result.kind==="accepted") await discardUnstartedProvision(ports.store,result.operation.id,"starting");
          throw error;
        }
        if(result.kind==="busy") {
          form.pending=false;
          const op=result.operation;
          const remaining=op.phase === "awaiting_confirmation" && !op.confirmationClosedReason && op.expiresAt
            ? Math.max(0, Math.ceil((Date.parse(op.expiresAt)-now())/1000)) : undefined;
          const reason=remaining !== undefined && Number.isFinite(remaining)
            ? `${texts.m3Busy}\n${texts.m3BusyRemaining}: ${remaining}` : texts.m3Busy;
          const delivery=await ports.send(form.owner,setupWizardInvalidCard({locale:ports.locale,formId:id,revision:form.revision,reason}));
          if(delivery.chatId===form.chatId&&current()) {form.messageId=delivery.messageId;await save(id,form);}
          return;
        }
        if(result.kind==="accepted") await ports.start(result.operation.id,current);
      } catch {
        logDiagnostic("INTERNAL",{operation:"bot.setupAcceptance"});
        form.pending=false;
        if(!isStopped()&&authorized(form.owner,form.verifiedAt)) {
          if(now()>=form.expiresAt) {
            await inFormLane(id, async () => {
              if(!isStopped()&&authorized(form.owner,form.verifiedAt)&&now()>=form.expiresAt&&!forms.get(id)?.closed) {
                await closeForm(id,form);
              }
            });
            return;
          }
          try { const delivery=await ports.send(form.owner,setupWizardInvalidCard({locale:ports.locale,formId:id,revision:form.revision,reason:texts.m3FailedBody})); if(delivery.chatId===form.chatId&&current()) {form.messageId=delivery.messageId;await save(id,form);} }
          catch {logDiagnostic("INTERNAL",{operation:"bot.setupFeedback"});}
        }
      }
    })();
    tasks.add(work);void work.then(()=>{tasks.delete(work);validating.delete(id);},()=>{tasks.delete(work);validating.delete(id);});
    return { ...checking(), card: { type: "raw", data: { schema: "2.0", body: { elements: [
      { tag: "markdown", content: texts.b6Checking },
    ] } } } };
  }
  const lanes = new Map<string, Promise<unknown>>();
  function inFormLane<T>(key: string, run: () => Promise<T>): Promise<T> {
    const previous = lanes.get(key) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(run);
    lanes.set(key, current);
    void current.finally(() => { if (lanes.get(key) === current) lanes.delete(key); }).catch(() => {});
    return current;
  }
  function action(input: CardAction): Promise<CardActionResponse> {
    const key = object(input.value) && typeof input.value.formId === "string" ? input.value.formId : "";
    return inFormLane(key, () => handleAction(input));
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
          if (!form.closed) {
            form.closed = true;
            form.pending = false;
            await save(id, form, true);
          }
          if (isStopped() || !ports.update) return;
          await ports.update(form.messageId, closedCard());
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
  return {menu,action,expireForms,async stop(){stopped=true;abort.abort();await Promise.allSettled([...lanes.values(),...tasks,sweep]);}};
}
type SetupServicePorts = Omit<Ports, "start" | "cancel"> & {
  management?: ManagementService;
  registerApp: RegisterApp;
  secrets: RegistrationPorts["secrets"];
  withIdentityLock?: RegistrationPorts["withIdentityLock"];
  assertAppAvailable?: RegistrationPorts["assertAppAvailable"];
  update(messageId: string, card: object): Promise<void>;
  sweepIntervalMs?: number;
};

export async function createSetupService(ports: SetupServicePorts) {
  let stopped = false;
  const tasks = new Set<Promise<unknown>>();
  const withdrawn = new Set<string>();
  const updating = new Set<string>();
  const track = <T>(promise: Promise<T>): Promise<T> => {
    tasks.add(promise);
    void promise.then(() => tasks.delete(promise), () => tasks.delete(promise));
    return promise;
  };
  const registration = new ProvisionRegistration({ store: ports.store, locale: ports.locale,
    registerApp: ports.registerApp, secrets: ports.secrets,
    withIdentityLock: ports.withIdentityLock, assertAppAvailable: ports.assertAppAvailable,
    cards: { send: async (owner, card) => {
      const operation = Object.values(ports.store.get().operations).find(op => op.managerAppId === ports.appId && op.managerOwnerOpenId === owner && op.phase === "awaiting_confirmation");
      const identity = ports.identity();
      if (!operation?.formChatId || !operation.managerVerifiedAt || stopped || identity?.appId !== ports.appId ||
          identity.openId !== owner || identity.verifiedAt !== operation.managerVerifiedAt) throw new Error("Confirmation source unavailable");
      const result = await ports.send(owner, card);
      if (result.chatId !== operation.formChatId) throw new Error("Confirmation chat changed");
      return result.messageId;
    }, update: async (messageId, card) => {
      updating.add(messageId);
      try {
        await ports.update(messageId, card);
        const operation = Object.values(ports.store.get().operations).find(op => op.confirmationMessageId === messageId && op.managerAppId === ports.appId);
        if (operation?.confirmationClosedReason) withdrawn.add(messageId);
      } finally { updating.delete(messageId); }
    } } });
  const manager = createManagerMenu({ ...ports,
    start: (id, isCurrent) => track(registration.start(id, () => !stopped && isCurrent())),
    cancel: input => track((async () => {
      const startedAt = Date.now();
      const op = await registration.cancel(input, { withdraw: false });
      // Suppress the sweep patch only when cancel settles comfortably inside cardActionHandler's 2500ms response budget.
      if (Date.now() - startedAt < 2000) withdrawn.add(input.messageId);
      return op;
    })()),
  });
  const management = ports.management ? createManagementHandler({ ...ports, service: ports.management }) : undefined;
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
      if (op.managerAppId === ports.appId && op.phase === "needs_reconciliation" && op.errorCode === "REGISTRATION_UNKNOWN" &&
          !registration.pending(op.id) && op.expiresAt && Date.parse(op.expiresAt) <= Date.now()) {
        void track(registration.recover(op.id, ports.signal)).catch(() => logDiagnostic("INTERNAL", { operation: "bot.recoverExpiredRegistration" }));
      } else if (op.managerAppId === ports.appId && isPendingRegistration(op) &&
          !op.confirmationClosedReason && op.expiresAt && Date.parse(op.expiresAt) <= Date.now()) {
        void track(registration.expire(op.id)).catch(() => logDiagnostic("INTERNAL", { operation: "bot.expireRegistration" }));
      }
      const messageId = op.confirmationMessageId;
      if (op.managerAppId === ports.appId && op.confirmationClosedReason && messageId && !withdrawn.has(messageId) && !updating.has(messageId)) {
        updating.add(messageId);
        const reason = op.confirmationClosedReason === "expired" ? "expired" : "cancelled";
        const card = setupWithdrawnCard({ locale: ports.locale, reason });
        void track(ports.update(messageId, card)).then(() => withdrawn.add(messageId), () => {
          logDiagnostic("INTERNAL", { operation: "bot.withdrawConfirmation" });
        }).finally(() => updating.delete(messageId));
      }
    }
  }, ports.sweepIntervalMs ?? 5000);
  timer.unref();
  return {
    menu: (event: Parameters<typeof manager.menu>[0]) => stopped ? Promise.resolve() : track(event.eventKey === "list_bots" && management ? management.menu(event) : manager.menu(event)),
    action: (action: CardAction) => stopped ? Promise.resolve({}) : track(management?.owns(action.messageId) ? management.action(action) : manager.action(action)),
    registrationPending: (id: string) => registration.pending(id),
    ownsManagementCard: (messageId: string) => management?.owns(messageId) === true,
    async stop() { stopped = true; clearInterval(timer); await manager.stop(); while (tasks.size) await Promise.allSettled([...tasks]); },
  };
}
