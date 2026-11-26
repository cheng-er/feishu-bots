import { createWizardSnapshot } from "../../shared/provision.ts";
export function wizardFixture(profile: {config:{provider:string;model:string;modeId?:string;thinkingOptionId?:string}}, directories: unknown) {
  const p=profile.config;
  return createWizardSnapshot([{provider:p.provider,label:p.provider,enabled:true,status:"ready",modes:p.modeId?[{id:p.modeId,label:p.modeId}]:[],models:[{id:p.model,label:p.model,thinkingOptions:p.thinkingOptionId?[{id:p.thinkingOptionId,label:p.thinkingOptionId}]:[]}]}],directories);
}
export function wizardSelection(profile: {config:{provider:string;model:string;modeId?:string;thinkingOptionId?:string}}, directoryKey:string) {
  const {provider,model,modeId,thinkingOptionId}=profile.config;
  return {role:"Bot",directoryKey,provider,model,...(modeId?{modeId}:{}),...(thinkingOptionId?{thinkingOptionId}:{})};
}
