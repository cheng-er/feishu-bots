import assert from "node:assert/strict";
import test from "node:test";
import * as contracts from "../../shared/contracts.ts";
import * as registration from "../../server/rpc/register.ts";

const rows = [
  { appId: "cli_Online", name: "Alpha", status: "online", profile: "Standard", cwd: "D:/alpha", generation: "gen-a" },
  { appId: "cli_Disabled", name: "Beta", status: "disabled", profile: "Standard", cwd: "D:/beta", generation: "gen-b" },
  { appId: "cli_Review", name: "Gamma", status: "repair", profile: "Standard", cwd: "D:/gamma", generation: "gen-c" },
];

test("C2-01 reads fresh shared statuses, survives reopen and refresh, and discloses only the contract fields", async () => {
  assert.equal(typeof registration.registerBotStatus, "function");
  const registrations: any[] = [];
  const source = { async list() { return structuredClone(rows); }, async disable() {} };
  const close = (registration as any).registerBotStatus({ handle: (contract: any, handler: any) => registrations.push({ contract, handler }) }, source);
  const list = registrations.find(r => r.contract.name === "bots.list");
  const result = await list.handler({});
  assert.deepEqual(result, { ok: true, bots: rows });
  assert.deepEqual((contracts as any).botsList.output.parse(result), result);
  close();
  assert.deepEqual(await list.handler({}), { ok: false, code: "STOPPED" });
  const reopened: any[] = [];
  (registration as any).registerBotStatus({ handle: (contract: any, handler: any) => reopened.push({ contract, handler }) }, source);
  assert.deepEqual(await reopened.find(r => r.contract.name === "bots.list").handler({}), result);
});

test("C2-02 disabling a selected generation changes the shared view and leaves the other connection online", async () => {
  assert.equal(typeof registration.registerBotStatus, "function");
  const state = structuredClone(rows); state[1].status = "online";
  const registrations: any[] = [];
  const source = {
    async list() { return structuredClone(state); },
    async disable(appId: string, generation: string) {
      const row = state.find(r => r.appId === appId && r.generation === generation);
      if (!row) throw new Error("stale");
      row.status = "disabled";
    },
  };
  (registration as any).registerBotStatus({ handle: (contract: any, handler: any) => registrations.push({ contract, handler }) }, source);
  const call = (name: string, input: object) => registrations.find(r => r.contract.name === name).handler(input);
  assert.deepEqual(await call("bots.disable", { appId: "cli_Online", generation: "gen-a", confirmed: true }), { ok: true });
  assert.deepEqual((await call("bots.list", {})).bots.map((r: any) => r.status), ["disabled", "online", "repair"]);
  assert.deepEqual(await call("bots.disable", { appId: "cli_Online", generation: "stale", confirmed: true }), { ok: false, code: "INTERNAL" });
  assert.equal((contracts as any).botsDisable.input.safeParse({ appId: "cli_Online", generation: "gen-a", confirmed: true, extra: 1 }).success, false);
  assert.equal((contracts as any).botsDisable.input.safeParse({ appId: "cli_Online", generation: "gen-a" }).success, false);
});

test("C2-04 status projection omits extra source fields and revocation rejects new actions", async () => {
  const registered: any[] = [];
  const source = { async list() { return [{ ...rows[0], secret: "private-marker" }]; }, async disable() { throw new Error("must not run"); } };
  const close = registration.registerBotStatus({ handle: (contract: any, handler: any) => registered.push({ contract, handler }) } as any, source);
  const list = registered.find(r => r.contract.name === "bots.list");
  const result = await list.handler({});
  assert.equal(JSON.stringify(result).includes("private-marker"), false);
  close();
  assert.deepEqual(await registered.find(r => r.contract.name === "bots.disable").handler({ appId: "cli_Online", generation: "gen-a", confirmed: true }), { ok: false, code: "STOPPED" });
});
