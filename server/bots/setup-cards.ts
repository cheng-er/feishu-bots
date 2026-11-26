import { AUTO_DIRECTORY_KEY, type SetupSnapshot } from "../../shared/provision.ts";
import type { Locale } from "../../shared/settings.ts";
import { messages } from "../i18n.ts";

const plain = (content: string) => ({ tag: "plain_text", content });
const option = (name: string, value: string) => ({ text: plain(name), value });
function id(value: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 128) throw new Error("Invalid card identity");
  return value;
}

export function setupFormCard({ locale, formId, snapshot }: { locale: Locale; formId: string; snapshot: SetupSnapshot }) {
  const m = messages(locale);
  const directories = snapshot.directories.directories.map((entry) => option(entry.name, entry.key));
  if (snapshot.directories.autoCreateRoot) directories.push(option(m.m3Auto, AUTO_DIRECTORY_KEY));
  return { schema: "2.0", header: { title: plain(m.m3Title), template: "blue" }, body: { elements: [{
    tag: "form", name: "new_bot_form", elements: [
      { tag: "input", name: "role", required: true, placeholder: plain(m.m3Role) },
      { tag: "select_static", name: "profile", required: true, placeholder: plain(m.m3Profile),
        options: snapshot.profiles.map((profile) => option(profile.name, profile.id)) },
      { tag: "select_static", name: "cwd", required: true, placeholder: plain(m.m3Directory), options: directories },
      { tag: "button", name: "submit_btn", type: "primary", form_action_type: "submit", text: plain(m.m3Submit),
        behaviors: [{ type: "callback", value: { action: "new_bot_submit", formId: id(formId) } }] },
    ],
  }] } };
}

export function setupConfirmationCard({ locale, operationId, url, expiresInSeconds }: {
  locale: Locale; operationId: string; url: string; expiresInSeconds: number;
}) {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || !Number.isSafeInteger(expiresInSeconds) || expiresInSeconds <= 0) {
    throw new Error("Invalid confirmation link or expiry");
  }
  const m = messages(locale);
  return { schema: "2.0", header: { title: plain(m.m3ConfirmTitle), template: "orange" }, body: { elements: [
    { tag: "markdown", content: `${m.m3ConfirmBody}\n${m.m3Expires}: ${expiresInSeconds}` },
    { tag: "button", type: "primary", text: plain(m.m3Confirm), behaviors: [{ type: "open_url",
      default_url: url, pc_url: url, android_url: url, ios_url: url }] },
    { tag: "button", type: "default", text: plain(m.m3Cancel), behaviors: [{ type: "callback",
      value: { action: "new_bot_cancel", operationId: id(operationId) } }] },
  ] } };
}

export function setupResultCard({ locale, state }: { locale: Locale; state: "created" | "failed" }) {
  const m = messages(locale);
  return { schema: "2.0", header: { title: plain(state === "created" ? m.m3Created : m.m3Failed),
    template: state === "created" ? "green" : "red" }, body: { elements: [
    { tag: "markdown", content: state === "created" ? m.m3CreatedBody : m.m3FailedBody },
  ] } };
}

const OPEN_MODE: Record<string, string> = { codex:"full-access", claude:"bypassPermissions", antigravity:"full-access", opencode:"build" };
export function setupWizardCard({locale,formId,revision,step,snapshot,draft}:{ locale: Locale; formId:string; revision:number; step:1|2|3; snapshot:import("../../shared/provision.ts").WizardSnapshot; draft:Partial<import("../../shared/provision.ts").WizardSelection> }) {
  const m=messages(locale); const provider=snapshot.providers.find(p=>p.id===draft.provider); const model=provider?.models.find(x=>x.id===draft.model);
  const select=(name:string,label:string,items:{id:string;label:string}[],initial?:string) => ({tag:"select_static",name,required:true,placeholder:plain(label),options:items.map(o=>option(o.label,o.id)),...(initial && items.some(o=>o.id===initial)?{initial_option:initial}:{})});
  const next=(label:string,direction:string,submit:boolean) => ({tag:"button",name:direction,type:direction==="next"?"primary":"default",...(submit?{form_action_type:"submit"}:{}),text:plain(label),behaviors:[{type:"callback",value:{action:"new_bot_submit",formId:id(formId),revision,direction}}]});
  let elements: object[];
  if(step===1) {
    const directories=snapshot.directories.directories.map(d=>({id:d.key,label:d.name})); if(snapshot.directories.autoCreateRoot) directories.push({id:AUTO_DIRECTORY_KEY,label:m.m3Auto});
    elements=[{tag:"input",name:"role",required:true,placeholder:plain(m.m3Role),...(draft.role?{default_value:draft.role}:{})},select("directoryKey",m.m3Directory,directories,draft.directoryKey),select("provider",m.b6Provider,snapshot.providers,draft.provider),next(m.b6Next,"next",true)];
  } else if(step===2) {
    if(!provider) throw new Error("Provider unavailable");
    elements=[select("model",m.b6Model,provider.models,draft.model ?? provider.models.find(x=>x.isDefault)?.id),next(m.b6Back,"back",false),next(m.b6Next,"next",true)];
  } else {
    if(!provider || !model) throw new Error("Model unavailable");
    elements=[]; if(model.thinkingOptions.length) elements.push(select("thinkingOptionId",m.b6Thinking,model.thinkingOptions,draft.thinkingOptionId ?? model.defaultThinkingOptionId ?? undefined));
    if(provider.modes.length) elements.push(select("modeId",m.b6Mode,provider.modes,draft.modeId ?? OPEN_MODE[provider.id]));
    elements.push(next(m.b6Back,"back",false),next(m.b6Create,"next",true));
  }
  return {schema:"2.0",header:{title:plain(m.m3Title),template:"blue"},body:{elements:[{tag:"form",name:"new_bot_form",elements}]}};
}

export function setupWizardInvalidCard({locale,formId,revision}:{locale:Locale;formId:string;revision:number}) {
  const m=messages(locale);
  return {schema:"2.0",header:{title:plain(m.m3Failed),template:"red"},body:{elements:[
    {tag:"markdown",content:m.b6Invalid},
    {tag:"button",type:"primary",text:plain(m.b6Restart),behaviors:[{type:"callback",value:{action:"new_bot_submit",formId:id(formId),revision,direction:"restart"}}]},
  ]}};
}
