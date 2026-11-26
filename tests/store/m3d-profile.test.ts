import { test } from "node:test";
import assert from "node:assert/strict";
import {selectionAgentConfig} from "../../server/paseo/provision-agent.ts";
test("M3d-03 provider model thinking and mode map directly to host config",()=>{
 assert.deepEqual(selectionAgentConfig({provider:"codex",model:"model",modeId:"auto",thinkingOptionId:"low"}),{provider:"codex/model",modeId:"auto",thinkingOptionId:"low"});
 assert.deepEqual(selectionAgentConfig({provider:"claude",model:"model",modeId:"bypassPermissions",thinkingOptionId:"high"}),{provider:"claude/model",modeId:"bypassPermissions",thinkingOptionId:"high"});
});
test("M3d-04 distinct stored selections produce distinct agent config",()=>{
 assert.notDeepEqual(selectionAgentConfig({provider:"codex",model:"model",modeId:"auto"}),selectionAgentConfig({provider:"codex",model:"model",modeId:"full-access"}));
});
