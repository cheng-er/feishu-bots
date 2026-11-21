import assert from "node:assert/strict";
import test from "node:test";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
import {build} from "esbuild";
import {createReader} from "../../client/refresh.ts";
import * as model from "../../client/model.ts";

test("F2-B-R1-G6-interface-locale-minute", () => {
  const date = "2026-01-02T11:35:47Z";
  for (const locale of ["en", "zh-CN"]) {
    const expected = new Intl.DateTimeFormat(locale, {year:"numeric", month:"numeric", day:"numeric", hour:"numeric", minute:"2-digit"}).format(new Date(date));
    assert.equal(model.bindingTime(date, locale), expected);
  }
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
test("F2-B-R1-G9-truncation-notice", () => {
  const {render,data} = surface(); const shown = () => render("Bindings").some(props=>props.children==="agentLimit");
  assert.ok(shown()); data.agents.value.truncated=false; assert.ok(!shown());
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
