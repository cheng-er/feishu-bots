import assert from "node:assert/strict";
import test from "node:test";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
import {build} from "esbuild";
import {createReader} from "../../client/refresh.ts";
import * as model from "../../client/model.ts";

test("F2-C-C4-interface-locale-minute", () => {
  const date = "2026-01-02T11:35:47Z";
  const format = locale => model.bindingTime(date, locale, "Asia/Tokyo").replace(/[\u202f\u00a0]/g, " ");
  assert.equal(format("en"), "1/2/2026, 8:35 PM");
  assert.equal(format("zh-CN"), "2026/1/2 20:35");
});

test("F2-C-C5-timeout-recovery-late-result-and-invalidate", async t => {
  t.mock.timers.enable({apis:["setTimeout"]});
  const requests = [], results = [];
  const reader = createReader(() => {
    const request = Promise.withResolvers();
    requests.push(request);
    return request.promise;
  }, value => results.push(value));
  const expired = reader.refresh();
  t.mock.timers.tick(9999);
  assert.deepEqual(results, []);
  t.mock.timers.tick(1);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(results, [{ok:false,code:"PASEO_UNAVAILABLE"}]);
  await expired;
  const fresh = reader.refresh();
  requests[1].resolve({ok:true, id:2});
  await fresh;
  requests[0].resolve({ok:true, id:1});
  const cancelled = reader.refresh();
  reader.invalidate();
  await cancelled;
  t.mock.timers.tick(10000);
  requests[2].resolve({ok:true, id:3});
  assert.deepEqual(results, [{ok:false,code:"PASEO_UNAVAILABLE"},{ok:true,id:2}]);
});
test("F2-C-C5-invalidate-clears-live-timer", async () => {
  const timers = () => process.getActiveResourcesInfo().filter(name => name === "Timeout").length;
  const before = timers();
  const reader = createReader(() => new Promise(() => {}), () => assert.fail("published after invalidate"));
  const pending = reader.refresh();
  assert.equal(timers(), before + 1);
  reader.invalidate();
  assert.equal(timers(), before);
  await pending;
});
test("F2-C-G2-successful-read-clears-live-timer", async () => {
  const timers = () => process.getActiveResourcesInfo().filter(name => name === "Timeout").length;
  const before = timers();
  const read = Promise.withResolvers();
  const results = [];
  const reader = createReader(() => read.promise, value => results.push(value));
  const pending = reader.refresh();
  assert.equal(timers(), before + 1);
  read.resolve({ok:true});
  await pending;
  assert.deepEqual(results, [{ok:true}]);
  assert.equal(timers(), before);
});
test("F2-C-U2-pairing-hint-by-connection-and-credentials", () => {
  assert.equal(model.pairingHint(false, true), "pairWhenConnected");
  assert.equal(model.pairingHint(false, false), "connectFirst");
  assert.equal(model.pairingHint(true, true), null);
});
test("F2-C-C6-host-palettes", () => {
  const light = {statusDanger:"#9d433b",accentForeground:"#ffffff",surface0:"#ffffff",foreground:"#1a1a1e"};
  const dark = {statusDanger:"#d8847b",accentForeground:"#ffffff",surface0:"#181B1A",foreground:"#fafafa"};
  assert.equal(model.destructiveText(light), light.accentForeground);
  assert.equal(model.destructiveText(dark), dark.surface0);
  assert.equal(model.destructiveText({...dark, foreground:"#000000"}), "#000000");
});
test("F2-B-R1-G8-skip-busy-poll", async () => {
  let calls = 0;
  const gate = Promise.withResolvers();
  const reader = createReader(() => { calls++; return gate.promise; }, () => {});
  const first = reader.refresh(); void reader.refresh(); void reader.refresh();
  assert.equal(calls, 1); gate.resolve({ok:true}); await first; await reader.refresh(); assert.equal(calls, 2);
});

const require = createRequire(import.meta.url);
const { outputFiles } = await build({stdin:{contents:'export { Connection } from "./client/Connection.tsx"; export { Bindings } from "./client/Bindings.tsx";',
  resolveDir:fileURLToPath(new URL("../../",import.meta.url))},bundle:true,format:"cjs",jsx:"automatic",platform:"browser",
  external:["@getpaseo/plugin","@getpaseo/plugin/*","react","react/*","react-native","zod"],write:false});
function surface() {
  const slots = [], calls = [];
  let cursor = 0;
  const hooks = {
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
      return [slots[index], value => { slots[index] = typeof value === "function" ? value(slots[index]) : value; }];
    },
    useRef(initial) { const index = cursor++; return slots[index] ??= {current:initial}; }, useEffect() {},
  };
  const sdk = { defineTranslations: value => value, useTranslation: () => ({locale:"en",t:key=>key}),
    useRpc: contract => async input => { calls.push([contract.name,input]); return {ok:true}; } };
  const ui = new Proxy({useToast:()=>({show(){}})}, {get:(obj,key)=>obj[key] ?? key});
  const mods = {"@getpaseo/plugin/client":sdk,"@getpaseo/plugin/client/ui":ui,"react-native":{Text:"Text",View:"View"},react:hooks};
  const entry = Function("require","const module={exports:{}};" + outputFiles[0].text + ";return module.exports;")(name=>mods[name] ?? require(name));
  const data = {credentials:{value:{configured:false}},connection:{value:{state:"not_configured"}},list:{value:{bindings:[],pairings:[]}},
    agents:{value:{agents:[{agentId:"one",title:"One",cwd:null}],truncated:true}},refresh(){}};
  function render(name) {
    cursor = 0;
    const nodes = [];
    function visit(value) { if (Array.isArray(value)) return value.forEach(visit); if (!value?.props) return;
      nodes.push(value); visit(value.props.children); }
    visit(entry[name]({data,compact:false,colors:{}})); return nodes.map(node=>node.props);
  }
  return {render,data,calls};
}
test("F2-B-R1-G3-generate-requires-connection", () => {
  const {render,data} = surface();
  const generate = () => render("Bindings").find(props=>props.label === "generate");
  assert.equal(generate().disabled,true); data.connection.value.state="running"; assert.equal(generate().disabled,false);
});
test("F2-C-U2-bindings-show-saved-credentials-hint", () => {
  const {render, data} = surface();
  const hints = () => render("Bindings").map(props => props.children)
    .filter(text => text === "connectFirst" || text === "pairWhenConnected");
  assert.deepEqual(hints(), ["connectFirst"]);
  data.credentials.value.configured = true;
  data.connection.value.state = "starting";
  assert.deepEqual(hints(), ["pairWhenConnected"]);
  data.connection.value.state = "running";
  assert.deepEqual(hints(), []);
});
test("F2-B-R1-G9-truncation-notice", () => {
  const {render,data} = surface(); const shown = () => render("Bindings").some(props=>props.children==="agentLimit");
  assert.ok(shown()); data.agents.value.truncated=false; assert.ok(!shown());
});
test("工具补完-返工1-R2 注入状态和生效说明在设置页可见", () => {
  const {render, data} = surface();
  for (const state of ["disabled", "unknown", "enabled"]) {
    data.connection.value.toolInjection = state;
    const rows = render("Connection");
    assert.equal(rows.some(props => props.children === "toolInjectionDisabled"), state === "disabled", state);
    const injectionRows = rows.filter(props => props.label === "toolInjectionLabel");
    assert.equal(injectionRows.length, 1, state);
    assert.equal(injectionRows[0].hint.includes("toolInjectionUnknown"), state === "unknown", state);
    assert.ok(injectionRows[0].hint.includes("toolInjectionRestartHint"), state);
  }
});
test("F2-B-R1-repair-corrupt-credentials", async () => {
  const {render,data,calls} = surface();
  for (const code of ["STORE_CORRUPT","PASEO_UNAVAILABLE"]) {
    data.credentials={error:code}; const rows = render("Connection");
    assert.ok(rows.some(props=>props.children==="err"+code));
    rows.find(props=>props.label==="removeCredentials").onPress();
    assert.equal(calls.length,0); render("Connection").find(props=>props.confirm==="removeCredentials").onConfirm();
    await new Promise(resolve=>setImmediate(resolve)); assert.equal(calls.pop()[0],"credentials.clear");
  }
});
test("F2-B-R1-G9-save-clears-secret-state-and-field", async () => {
  const {render,calls} = surface();
  const rows = render("Connection");
  rows.find(props=>props.label==="appId").onChangeText("cli_preview");
  const secret = rows.find(props=>props.secureTextEntry);
  let display="previewOnly";
  secret.ref.current={replaceText(value){display=value;}};
  secret.onChangeText(display);
  render("Connection").find(props=>props.label==="save").onPress();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls[0][0],"credentials.save"); assert.equal(display,"");
  assert.equal(render("Connection").find(props=>props.label==="save").disabled,true);
});

test("X2-02 settings renders the complete role scope list", () => {
  const {render} = surface();
  render("Connection").find(p => p.accessibilityRole === "button" && p.accessibilityState)?.onPress();
  const row = render("Connection").find(p => p.label === "permissions");
  assert.equal(row?.hint, "im:message.group_msg · im:message.p2p_msg:readonly · im:message:send_as_bot · im:chat:readonly · im:resource · im:chat:create");
});
