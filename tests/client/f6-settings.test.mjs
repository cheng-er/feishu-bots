import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import {
  f6Abandon,
  f6CreateChat,
  f6Get,
  f6Retry,
  f6StartIdentity,
} from "../../shared/contracts.ts";
import { errorCodes } from "../../shared/errors.ts";
import { en } from "../../shared/i18n/en.ts";
import { zhCN } from "../../shared/i18n/zh-CN.ts";

const require = createRequire(import.meta.url);
const rootDir = fileURLToPath(new URL("../../", import.meta.url));
const nowMs = Date.parse("2026-11-24T12:00:00.000Z");
const nowIso = "2026-11-24T12:00:00.000Z";
const verifiedIso = "2026-11-24T11:30:00.000Z";
const futureIso = "2026-11-24T12:10:00.000Z";
const pastIso = "2026-11-24T11:55:00.000Z";
const opId1 = "10000000-0000-4000-8000-000000000001";
const opId2 = "10000000-0000-4000-8000-000000000002";
const chId1 = "30000000-0000-4000-8000-000000000001";
const chId2 = "30000000-0000-4000-8000-000000000002";

function makeOp(patch = {}) {
  return {
    id: opId1,
    agentId: "agent-a",
    name: "Alpha Agent",
    chatId: null,
    currentApp: true,
    state: "creating",
    code: null,
    revision: 1,
    updatedAt: nowIso,
    retryMode: null,
    retryNotBefore: null,
    bindingPresent: false,
    ...patch,
  };
}

function makeRead(patch = {}) {
  return {
    identity: { verifiedAt: verifiedIso },
    challenge: null,
    operations: [],
    ...patch,
  };
}

let cachedPromise = null;
async function loadBundle() {
  if (!cachedPromise) {
    cachedPromise = build({
      stdin: {
        contents: [
          'export * from "./client/GroupCreation.tsx";',
          'export { Bindings } from "./client/Bindings.tsx";',
          'export { BotStatusList } from "./client/BotStatusList.tsx";',
          'export { useDashboard, useAction } from "./client/hooks.ts";',
          'export { bindingTime } from "./client/model.ts";',
        ].join("\n"),
        resolveDir: rootDir,
      },
      bundle: true,
      format: "cjs",
      jsx: "automatic",
      platform: "browser",
      external: ["@getpaseo/plugin", "@getpaseo/plugin/*", "react", "react/*", "react-native", "zod"],
      write: false,
    }).then(result => result.outputFiles[0].text);
  }
  return await cachedPromise;
}

async function createSurface(options = {}) {
  const codeText = await loadBundle();
  let locale = options.locale ?? "en";
  const rpcHandlers = options.rpcHandlers ?? {};
  const rpcCalls = [];
  const toastShows = [];
  const toastErrors = [];
  const copied = [];
  const instances = new Map();
  let currentPath = null;
  let hookCursor = 0;
  let dirty = false;
  let pendingEffects = [];

  const depsEqual = (prev, next) => {
    if (!prev || !next || prev.length !== next.length) return false;
    return prev.every((item, idx) => Object.is(item, next[idx]));
  };

  function getInstance(path) {
    let inst = instances.get(path);
    if (!inst) {
      inst = { slots: [], setters: [], effects: [], cleanups: [] };
      instances.set(path, inst);
    }
    return inst;
  }

  const hooks = {
    useState(initial) {
      const inst = getInstance(currentPath);
      const idx = hookCursor++;
      if (!(idx in inst.slots)) {
        inst.slots[idx] = typeof initial === "function" ? initial() : initial;
        inst.setters[idx] = next => {
          const computed = typeof next === "function" ? next(inst.slots[idx]) : next;
          if (!Object.is(inst.slots[idx], computed)) {
            inst.slots[idx] = computed;
            dirty = true;
          }
        };
      }
      return [inst.slots[idx], inst.setters[idx]];
    },
    useRef(initial) {
      const inst = getInstance(currentPath);
      const idx = hookCursor++;
      if (!(idx in inst.slots)) inst.slots[idx] = { current: initial };
      return inst.slots[idx];
    },
    useMemo(factory, deps) {
      const inst = getInstance(currentPath);
      const idx = hookCursor++;
      const entry = inst.slots[idx];
      if (!entry || !depsEqual(entry.deps, deps)) {
        const value = factory();
        inst.slots[idx] = { value, deps };
        return value;
      }
      return entry.value;
    },
    useCallback(fn, deps) {
      return hooks.useMemo(() => fn, deps);
    },
    useEffect(fn, deps) {
      const inst = getInstance(currentPath);
      const idx = hookCursor++;
      const prev = inst.effects[idx];
      const changed = !prev || deps === undefined || !depsEqual(prev.deps, deps);
      inst.effects[idx] = { deps };
      if (changed) {
        pendingEffects.push({ inst, idx, fn });
      }
    },
  };

  const sdk = {
    defineTranslations: value => value,
    useTranslation(bundle) {
      const dict = bundle.resources[locale];
      return {
        locale,
        t(key, params) {
          let value = dict[key];
          assert.notEqual(value, undefined, `Missing translation key: ${key}`);
          if (params) {
            for (const [k, v] of Object.entries(params)) {
              value = value.replaceAll(`{{${k}}}`, String(v));
            }
          }
          return value;
        },
      };
    },
    useRpc(contract) {
      return hooks.useCallback(async rawInput => {
        const parsedInput = contract.input.parse(rawInput);
        rpcCalls.push({ name: contract.name, input: parsedInput });
        const handler = rpcHandlers[contract.name];
        const rawOutput = handler ? await handler(parsedInput) : { ok: true };
        return contract.output.parse(rawOutput);
      }, [contract]);
    },
  };

  const Modal = Object.assign("Modal", { Content: "Modal.Content" });
  const ui = new Proxy(
    {
      Modal,
      useToast: () => ({
        show(message, opts) { toastShows.push({ message, opts }); },
        error(message) { toastErrors.push(message); },
      }),
      copyText: async text => {
        if (options.copyError) throw options.copyError;
        copied.push(text);
      },
    },
    { get: (obj, key) => (key in obj ? obj[key] : key) },
  );

  const mods = {
    "@getpaseo/plugin/client": sdk,
    "@getpaseo/plugin/client/ui": ui,
    "react-native": { Text: "Text", View: "View", Pressable: "Pressable" },
    react: hooks,
  };

  const exports = Function(
    "require",
    "const module={exports:{}};" + codeText + ";return module.exports;",
  )(name => mods[name] ?? require(name));

  let activeTree = null;
  let lastRootRender = null;

  function renderComponent(el, path, seenPaths) {
    const typeName = el.type.name || "Anon";
    const keyPart = el.key != null ? `k:${String(el.key)}` : "";
    const instancePath = `${path}:${typeName}${keyPart}`;
    seenPaths.add(instancePath);
    const prevPath = currentPath;
    const prevCursor = hookCursor;
    currentPath = instancePath;
    hookCursor = 0;
    try {
      const rendered = el.type(el.props);
      return expandTree(rendered, instancePath, seenPaths);
    } finally {
      currentPath = prevPath;
      hookCursor = prevCursor;
    }
  }

  function expandTree(node, path, seenPaths) {
    if (node == null || typeof node === "boolean" || typeof node === "string" || typeof node === "number") {
      return node;
    }
    if (Array.isArray(node)) {
      return node.map((child, idx) => expandTree(child, `${path}[${idx}]`, seenPaths));
    }
    if (typeof node.type === "function") {
      return renderComponent(node, path, seenPaths);
    }
    if (node.props && "children" in node.props) {
      return {
        ...node,
        props: {
          ...node.props,
          children: expandTree(node.props.children, `${path}.${String(node.type)}`, seenPaths),
        },
      };
    }
    return node;
  }

  function runRender(Component, props) {
    lastRootRender = { Component, props };
    for (let pass = 0; pass < 10; pass++) {
      dirty = false;
      pendingEffects = [];
      const seenPaths = new Set();
      activeTree = expandTree({ type: Component, props, key: null }, "root", seenPaths);
      for (const [path, inst] of [...instances.entries()]) {
        if (!seenPaths.has(path)) {
          for (const cleanup of inst.cleanups) {
            if (typeof cleanup === "function") cleanup();
          }
          instances.delete(path);
        }
      }
      const effectsToRun = pendingEffects;
      pendingEffects = [];
      for (const { inst, idx, fn } of effectsToRun) {
        const prevCleanup = inst.cleanups[idx];
        if (typeof prevCleanup === "function") prevCleanup();
        inst.cleanups[idx] = fn();
      }
      if (!dirty) break;
    }
    return activeTree;
  }

  function rerender() {
    assert.ok(lastRootRender, "Cannot rerender before initial render");
    return runRender(lastRootRender.Component, lastRootRender.props);
  }

  async function flush() {
    for (let i = 0; i < 10; i++) {
      await Promise.resolve();
      await Promise.resolve();
      if (dirty && lastRootRender) rerender();
    }
    await new Promise(resolve => setImmediate(resolve));
    if (dirty && lastRootRender) rerender();
  }

  function collectNodes(node = activeTree, list = []) {
    if (!node) return list;
    if (Array.isArray(node)) {
      for (const item of node) collectNodes(item, list);
      return list;
    }
    if (typeof node === "object" && "type" in node) {
      list.push(node);
      if (node.props?.children !== undefined) collectNodes(node.props.children, list);
    }
    return list;
  }

  function textOf(node) {
    if (node == null || typeof node === "boolean") return "";
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (Array.isArray(node)) return node.map(textOf).join("");
    if (typeof node === "object" && node.props?.children !== undefined) return textOf(node.props.children);
    return "";
  }

  function allTexts(node = activeTree) {
    const out = [];
    for (const n of collectNodes(node)) {
      if (n.type === "Text" || n.type === "Notice") {
        const text = textOf(n);
        if (text) out.push(text);
      } else if (n.type === "SettingsRow" || n.type === "SettingsSelect") {
        for (const prop of [n.props?.label, n.props?.hint, n.props?.error]) {
          if (typeof prop === "string" && prop) out.push(prop);
        }
      }
    }
    return out;
  }

  function findButton(label, node = activeTree) {
    return collectNodes(node).find(
      n => (n.props?.label === label || n.props?.accessibilityLabel === label) && typeof n.props?.onPress === "function",
    );
  }

  function unmount() {
    for (const inst of instances.values()) {
      for (const cleanup of inst.cleanups) {
        if (typeof cleanup === "function") cleanup();
      }
    }
    instances.clear();
    activeTree = null;
    lastRootRender = null;
  }

  return {
    exports,
    rpcCalls,
    toastShows,
    toastErrors,
    copied,
    setLocale(next) { locale = next; },
    render(Component, props) { return runRender(Component, props); },
    rerender,
    flush,
    collectNodes,
    allTexts,
    findButton,
    unmount,
  };
}

function makeDashboardData(patch = {}) {
  const f6Calls = [];
  const listCalls = [];
  return {
    connection: { value: { ok: true, state: "running", code: null, bindings: 0, pendingJobs: 0 }, error: null, refresh: async () => {} },
    credentials: { value: { ok: true, configured: true, appId: "cli_app1", secretHint: "1234", botName: "Bot 1" }, error: null, refresh: async () => {} },
    agents: { value: { ok: true, agents: [{ agentId: "agent-a", title: "Alpha Agent", cwd: "/alpha" }, { agentId: "agent-b", title: "Beta Agent", cwd: "/beta" }], truncated: false }, error: null, refresh: async () => {} },
    list: { value: { ok: true, bindings: [], pairings: [] }, error: null, refresh: async afterAction => { listCalls.push(afterAction); } },
    f6: { value: makeRead(), error: null, readId: 1, startedReadId: () => 1, refresh: async afterAction => { f6Calls.push(afterAction); } },
    revision: 0,
    refreshCalls: 0,
    refresh() {
      this.revision++;
      this.refreshCalls++;
      void this.f6.refresh(true);
      void this.list.refresh(true);
    },
    _f6RefreshCalls: f6Calls,
    _listRefreshCalls: listCalls,
    ...patch,
  };
}

test("F6e-01 selected agent unbound vs bound hides create button", async () => {
  const { exports } = await createSurface();
  const base = {
    f6: makeRead(),
    bindings: [],
    pairings: [],
    localPairingActive: false,
    selectedAgentId: "agent-a",
    connected: true,
    currentAppId: "cli_app1",
    localChallenge: null,
    challengeExpired: false,
    busy: false,
    now: nowMs,
  };
  const unbound = exports.buildGroupCreationView(base);
  assert.equal(unbound.create.visible, true);
  assert.equal(unbound.create.disabled, false);
  assert.equal(unbound.create.labelKey, "f6CreateChat");
  assert.equal(unbound.create.previousOperationId, null);
  assert.equal(unbound.create.boundNoticeKey, null);

  const bound = exports.buildGroupCreationView({
    ...base,
    bindings: [{ chatId: "oc_bound", agentId: "agent-a" }],
  });
  assert.equal(bound.create.visible, false);

  const staleBound = exports.buildGroupCreationView({
    ...base,
    f6: makeRead({
      operations: [makeOp({ state: "bound", chatId: "oc_old", bindingPresent: false })],
    }),
    bindings: [],
  });
  assert.equal(staleBound.create.visible, true);
  assert.equal(staleBound.create.disabled, false);
  assert.equal(staleBound.create.boundNoticeKey, null);

  const missingFromList = exports.buildGroupCreationView({
    ...base,
    f6: makeRead({
      operations: [makeOp({ state: "bound", chatId: "oc_old", bindingPresent: true })],
    }),
    bindings: [],
  });
  assert.equal(missingFromList.create.boundNoticeKey, null);

  const loadingF6 = exports.buildGroupCreationView({ ...base, f6: undefined });
  assert.equal(loadingF6.create.disabled, true);
  const loadingBindings = exports.buildGroupCreationView({ ...base, bindings: undefined });
  assert.equal(loadingBindings.create.disabled, true);
});

test("F6e-02 disconnected and unconfigured disable create and verify but keep abandon", async () => {
  const { exports } = await createSurface();
  for (const currentAppId of [null, "cli_app1"]) {
    const view = exports.buildGroupCreationView({
      f6: makeRead({
        identity: { verifiedAt: verifiedIso },
        operations: [
          makeOp({
            state: "needs_reconciliation",
            code: "F6_CREATE_UNCERTAIN",
            retryMode: "same_request",
          }),
        ],
      }),
      bindings: [],
      pairings: [],
      selectedAgentId: "agent-a",
      connected: false,
      currentAppId,
      localChallenge: null,
      challengeExpired: false,
      busy: false,
      now: nowMs,
    });
    assert.equal(view.identity.generateButton.disabled, true);
    assert.equal(view.create.disabled, true);
    assert.equal(view.operations.length, 1);
    assert.equal(view.operations[0].retryAction?.disabled, true);
    assert.equal(view.operations[0].canAbandon, true);
    assert.equal(view.operations[0].abandonDisabled, false);
  }
});

test("F6e-03 unverified vs verified identity display and re-verify", async () => {
  const { exports } = await createSurface();
  const unverified = exports.buildGroupCreationView({
    f6: makeRead({ identity: null }),
    bindings: [],
    pairings: [],
    selectedAgentId: "agent-a",
    connected: true,
    currentAppId: "cli_app1",
    localChallenge: null,
    challengeExpired: false,
    busy: false,
    now: nowMs,
  });
  assert.equal(unverified.identity.status, "unverified");
  assert.equal(unverified.identity.promptKey, "f6VerifyRequired");
  assert.equal(unverified.identity.generateButton.labelKey, "f6IdentityGenerate");
  assert.equal(unverified.identity.generateButton.disabled, false);
  assert.equal(unverified.create.disabled, true);
  assert.equal(unverified.create.reasonCode, "F6_IDENTITY_REQUIRED");

  const verified = exports.buildGroupCreationView({
    f6: makeRead({ identity: { verifiedAt: verifiedIso } }),
    bindings: [],
    pairings: [],
    selectedAgentId: "agent-a",
    connected: true,
    currentAppId: "cli_app1",
    localChallenge: null,
    challengeExpired: false,
    busy: false,
    now: nowMs,
  });
  assert.equal(verified.identity.status, "verified");
  assert.equal(verified.identity.labelKey, "f6IdentityVerified");
  assert.equal(verified.identity.verifiedAt, verifiedIso);
  assert.equal(verified.identity.generateButton.labelKey, "f6IdentityVerifyAgain");
  assert.equal(verified.identity.generateButton.disabled, false);
  assert.equal(verified.create.disabled, false);
  assert.equal(verified.create.reasonCode, null);

  const verifiedLater = exports.buildGroupCreationView({
    f6: makeRead({ identity: { verifiedAt: nowIso } }),
    bindings: [],
    pairings: [],
    selectedAgentId: "agent-a",
    connected: true,
    currentAppId: "cli_app1",
    localChallenge: null,
    challengeExpired: false,
    busy: false,
    now: nowMs,
  });
  assert.equal(verifiedLater.identity.verifiedAt, nowIso);
  assert.notEqual(
    exports.bindingTime(verifiedIso, "en", "UTC"),
    exports.bindingTime(nowIso, "en", "UTC"),
  );
});

test("F6e-04 verification code display countdown copy and stale read immunity", async () => {
  const codeText = "F6-ID 0123456789abcdef01234567";
  const expiresAt = new Date(Date.now() + 600_000).toISOString();
  const surface = await createSurface({
    rpcHandlers: {
      "f6.identity.start": () => ({
        ok: true,
        challengeId: chId1,
        codeText,
        expiresAt,
      }),
    },
  });
  const { exports } = surface;
  const data = makeDashboardData({
    f6: {
      value: makeRead({ identity: null }),
      error: null,
      readId: 2,
      startedReadId: () => 2,
      refresh: async () => {},
    },
  });
  const props = {
    data,
    colors: {
      foreground: "#111",
      foregroundMuted: "#666",
      surface1: "#fff",
      surface2: "#eee",
      border: "#ccc",
      accent: "#00f",
      accentForeground: "#fff",
      statusDanger: "#f00",
      statusWarning: "#fa0",
      statusSuccess: "#0a0",
      surface0: "#fff",
    },
    compact: false,
    selectedAgentId: "agent-a",
    agentNames: new Map([["agent-a", "Alpha Agent"]]),
    localPairingActive: false,
    externalBusy: false,
  };
  surface.render(exports.GroupCreation, props);
  surface.findButton(en.f6IdentityGenerate).props.onPress();
  await surface.flush();

  assert.equal(surface.rpcCalls.filter(c => c.name === "f6.identity.start").length, 1);
  const texts = surface.allTexts();
  assert.ok(texts.includes(codeText));
  assert.ok(texts.includes(en.f6IdentitySendDm));
  assert.ok(texts.some(line => line.startsWith("Expires in ")));

  surface.findButton(en.copy).props.onPress();
  await surface.flush();
  assert.deepEqual(surface.copied, [codeText]);

  // Earlier/stale read (readId <= baselineReadId) must NOT clear plaintext.
  data.f6 = {
    ...data.f6,
    readId: 2,
    value: makeRead({ identity: null, challenge: null }),
  };
  surface.rerender();
  await surface.flush();
  assert.ok(surface.allTexts().includes(codeText));

  // Fresh read with matching challenge.id must preserve plaintext.
  data.f6 = {
    ...data.f6,
    readId: 3,
    value: makeRead({ identity: null, challenge: { id: chId1, expiresAt } }),
  };
  surface.rerender();
  await surface.flush();
  assert.ok(surface.allTexts().includes(codeText));
  surface.unmount();
});

test("F6e-05 verification code clears on expiry replacement consumption app switch and regenerate", async () => {
  const codeText1 = "F6-ID 0123456789abcdef01234567";
  const codeText2 = "F6-ID fedcba9876543210fedcba98";
  const baselineRead = makeRead({ identity: null });
  const local = {
    challengeId: chId1,
    codeText: codeText1,
    expiresAt: futureIso,
    appId: "cli_app1",
    baselineReadId: 1,
    baselineRead,
  };

  const surface = await createSurface();
  const { exports } = surface;

  // 1) Expiry clears local challenge and marks expired: true
  const expTime = Date.parse(futureIso);
  assert.deepEqual(
    exports.reconcileLocalChallenge(local, {
      f6: makeRead({ identity: null, challenge: { id: chId1, expiresAt: futureIso } }),
      f6ReadId: 2,
      currentAppId: "cli_app1",
      now: expTime,
    }),
    { next: null, expired: true },
  );

  // 2) Fresh f6.get with challenge: null (consumed) clears without expired flag
  assert.deepEqual(
    exports.reconcileLocalChallenge(local, {
      f6: makeRead({ identity: { verifiedAt: nowIso }, challenge: null }),
      f6ReadId: 2,
      currentAppId: "cli_app1",
      now: nowMs,
    }),
    { next: null, expired: false },
  );

  // 3) Fresh f6.get with different challenge.id (replaced) clears without expired flag
  assert.deepEqual(
    exports.reconcileLocalChallenge(local, {
      f6: makeRead({ identity: null, challenge: { id: chId2, expiresAt: futureIso } }),
      f6ReadId: 2,
      currentAppId: "cli_app1",
      now: nowMs,
    }),
    { next: null, expired: false },
  );

  // 4) App ID switch clears immediately
  for (const nextApp of ["cli_app2", null]) {
    assert.deepEqual(
      exports.reconcileLocalChallenge(local, {
        f6: baselineRead,
        f6ReadId: 1,
        currentAppId: nextApp,
        now: nowMs,
      }),
      { next: null, expired: false },
    );
  }

  // 5) Component test: expiry shows f6IdentityExpired, regenerate shows new code, remount clears plaintext
  let currentStartResult = {
    ok: true,
    challengeId: chId1,
    codeText: codeText1,
    expiresAt: pastIso,
  };
  const s2 = await createSurface({
    rpcHandlers: {
      "f6.identity.start": () => currentStartResult,
    },
  });
  const data = makeDashboardData({
    f6: { value: makeRead({ identity: null }), error: null, readId: 1, startedReadId: () => 1, refresh: async () => {} },
  });
  const props = {
    data,
    colors: {
      foreground: "#111",
      foregroundMuted: "#666",
      surface1: "#fff",
      surface2: "#eee",
      border: "#ccc",
      accent: "#00f",
      accentForeground: "#fff",
      statusDanger: "#f00",
      statusWarning: "#fa0",
      statusSuccess: "#0a0",
      surface0: "#fff",
    },
    compact: false,
    selectedAgentId: "agent-a",
    agentNames: new Map([["agent-a", "Alpha Agent"]]),
    localPairingActive: false,
    externalBusy: false,
  };
  s2.render(s2.exports.GroupCreation, props);
  s2.findButton(en.f6IdentityGenerate).props.onPress();
  await s2.flush();
  assert.ok(s2.allTexts().includes(en.f6IdentityExpired));
  assert.ok(!s2.allTexts().includes(codeText1));
  assert.equal(s2.findButton(en.copy), undefined);

  currentStartResult = {
    ok: true,
    challengeId: chId2,
    codeText: codeText2,
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
  };
  s2.findButton(en.f6IdentityGenerate).props.onPress();
  await s2.flush();
  assert.ok(s2.allTexts().includes(codeText2));
  assert.ok(!s2.allTexts().includes(en.f6IdentityExpired));

  // Unmount and remount even while server challenge exists: plaintext must NOT be kept
  s2.unmount();
  data.f6 = {
    ...data.f6,
    readId: 2,
    value: makeRead({ identity: null, challenge: { id: chId2, expiresAt: currentStartResult.expiresAt } }),
  };
  s2.render(s2.exports.GroupCreation, props);
  assert.ok(!s2.allTexts().includes(codeText2));
  assert.equal(s2.findButton(en.copy), undefined);
  s2.unmount();
});

test("F6e-06 f1 active pairing blocks create and f6 in-flight blocks only that agent f1", async () => {
  const surface = await createSurface();
  const { exports } = surface;

  // F1 pairing blocks F6 create
  const blockedByServerF1 = exports.buildGroupCreationView({
    f6: makeRead(),
    bindings: [],
    pairings: [{ agentId: "agent-a", expiresAt: futureIso }],
    localPairingActive: false,
    selectedAgentId: "agent-a",
    connected: true,
    currentAppId: "cli_app1",
    localChallenge: null,
    challengeExpired: false,
    busy: false,
    now: nowMs,
  });
  assert.equal(blockedByServerF1.create.disabled, true);
  assert.equal(blockedByServerF1.create.reasonCode, "F6_PAIRING_ACTIVE");

  const blockedByLocalF1 = exports.buildGroupCreationView({
    f6: makeRead(),
    bindings: [],
    pairings: [],
    localPairingActive: true,
    selectedAgentId: "agent-a",
    connected: true,
    currentAppId: "cli_app1",
    localChallenge: null,
    challengeExpired: false,
    busy: false,
    now: nowMs,
  });
  assert.equal(blockedByLocalF1.create.disabled, true);
  assert.equal(blockedByLocalF1.create.reasonCode, "F6_PAIRING_ACTIVE");

  const expiredF1 = exports.buildGroupCreationView({
    f6: makeRead(),
    bindings: [],
    pairings: [{ agentId: "agent-a", expiresAt: pastIso }],
    localPairingActive: false,
    selectedAgentId: "agent-a",
    connected: true,
    currentAppId: "cli_app1",
    localChallenge: null,
    challengeExpired: false,
    busy: false,
    now: nowMs,
  });
  assert.equal(expiredF1.create.disabled, false);

  // Bindings component: F6 in-flight on agent-a blocks F1 only for agent-a, including old-app reconciliation
  const colors = {
    foreground: "#111",
    foregroundMuted: "#666",
    surface1: "#fff",
    surface2: "#eee",
    border: "#ccc",
    accent: "#00f",
    accentForeground: "#fff",
    statusDanger: "#f00",
    statusWarning: "#fa0",
    statusSuccess: "#0a0",
    surface0: "#fff",
  };
  for (const op of [
    makeOp({ agentId: "agent-a", state: "creating", currentApp: true }),
    makeOp({ agentId: "agent-a", state: "needs_reconciliation", currentApp: false, code: "F6_APP_CHANGED" }),
  ]) {
    const data = makeDashboardData({
      f6: { value: makeRead({ operations: [op] }), error: null, readId: 1, startedReadId: () => 1, refresh: async () => {} },
    });
    const findF1Section = () =>
      surface.collectNodes().find(n => n.type === "View" && surface.findButton(en.generate, n));
    surface.render(exports.Bindings, { data, colors, compact: false });
    assert.equal(surface.findButton(en.generate).props.disabled, true);
    assert.ok(surface.allTexts(findF1Section()).includes(en.errF6_ACTIVE));

    const select = surface.collectNodes().find(n => n.type === "SettingsSelect");
    select.props.onValueChange("agent-b");
    await surface.flush();
    assert.equal(surface.findButton(en.generate).props.disabled, false);
    assert.ok(!surface.allTexts(findF1Section()).includes(en.errF6_ACTIVE));
    if (!op.currentApp) {
      assert.ok(!surface.allTexts().includes(en.errF6_ACTIVE));
    }
    surface.unmount();
  }
});

test("F6e-07 creating and checking_member progress stays visible across agent switch", async () => {
  const { exports } = await createSurface();
  for (const [state, statusKey] of [
    ["creating", "f6Creating"],
    ["checking_member", "f6CheckingMember"],
  ]) {
    const op = makeOp({
      agentId: "agent-a",
      state,
      chatId: state === "checking_member" ? "oc_123" : null,
    });
    const sameAgent = exports.buildGroupCreationView({
      f6: makeRead({ operations: [op] }),
      bindings: [],
      pairings: [],
      selectedAgentId: "agent-a",
      connected: true,
      currentAppId: "cli_app1",
      localChallenge: null,
      challengeExpired: false,
      busy: false,
      now: nowMs,
    });
    assert.equal(sameAgent.create.disabled, true);
    assert.equal(sameAgent.create.labelKey, statusKey);
    assert.equal(sameAgent.operations.length, 1);
    assert.equal(sameAgent.operations[0].statusKey, statusKey);
    assert.equal(sameAgent.operations[0].canAbandon, false);
    assert.equal(sameAgent.operations[0].retryAction, null);

    const otherAgent = exports.buildGroupCreationView({
      f6: makeRead({ operations: [op] }),
      bindings: [],
      pairings: [],
      selectedAgentId: "agent-b",
      connected: true,
      currentAppId: "cli_app1",
      localChallenge: null,
      challengeExpired: false,
      busy: false,
      now: nowMs,
    });
    assert.equal(otherAgent.create.disabled, true);
    assert.equal(otherAgent.create.labelKey, "f6CreateChat");
    assert.equal(otherAgent.create.reasonCode, "F6_ACTIVE");
    assert.equal(otherAgent.operations.length, 1);
    assert.equal(otherAgent.operations[0].operation.id, op.id);
  }
});

test("F6e-08 bound success requires state bound bindingPresent and bindings list with once toast", async () => {
  const surface = await createSurface();
  const { exports } = surface;
  const boundOp = makeOp({ state: "bound", chatId: "oc_bound1", bindingPresent: true });
  const bindings = [{ chatId: "oc_bound1", agentId: "agent-a" }];

  assert.equal(exports.isConfirmedBoundOperation(boundOp, bindings), true);
  assert.equal(exports.isConfirmedBoundOperation({ ...boundOp, bindingPresent: false }, bindings), false);
  assert.equal(exports.isConfirmedBoundOperation(boundOp, []), false);

  const viewBound = exports.buildGroupCreationView({
    f6: makeRead({ operations: [boundOp] }),
    bindings,
    pairings: [],
    selectedAgentId: "agent-a",
    connected: true,
    currentAppId: "cli_app1",
    localChallenge: null,
    challengeExpired: false,
    busy: false,
    now: nowMs,
  });
  assert.equal(viewBound.create.visible, false);
  assert.equal(viewBound.create.boundNoticeKey, "f6Bound");

  const colors = {
    foreground: "#111",
    foregroundMuted: "#666",
    surface1: "#fff",
    surface2: "#eee",
    border: "#ccc",
    accent: "#00f",
    accentForeground: "#fff",
    statusDanger: "#f00",
    statusWarning: "#fa0",
    statusSuccess: "#0a0",
    surface0: "#fff",
  };
  const propsBase = {
    colors,
    compact: false,
    selectedAgentId: "agent-a",
    agentNames: new Map([["agent-a", "Alpha Agent"]]),
    localPairingActive: false,
    externalBusy: false,
  };

  // Already-bound historical op at initial mount must NOT toast
  const initialBoundData = makeDashboardData({
    f6: { value: makeRead({ operations: [boundOp] }), error: null, readId: 1, startedReadId: () => 1, refresh: async () => {} },
    list: { value: { ok: true, bindings: [{ chatId: "oc_bound1", ownerOpenId: "ou_1", agentId: "agent-a", boundAt: nowIso, chatName: "Alpha" }], pairings: [] }, error: null, refresh: async () => {} },
  });
  surface.render(exports.GroupCreation, { ...propsBase, data: initialBoundData });
  await surface.flush();
  assert.equal(surface.toastShows.length, 0);
  surface.unmount();

  // Transition from checking_member -> bound + bindingPresent + bindings.list fires toast ONCE
  const liveData = makeDashboardData({
    f6: { value: makeRead({ operations: [makeOp({ state: "checking_member", chatId: "oc_bound1" })] }), error: null, readId: 1, startedReadId: () => 1, refresh: async () => {} },
  });
  surface.render(exports.GroupCreation, { ...propsBase, data: liveData });
  await surface.flush();
  assert.equal(surface.toastShows.length, 0);

  liveData.f6 = {
    ...liveData.f6,
    readId: 2,
    value: makeRead({ operations: [boundOp] }),
  };
  liveData.list = {
    ...liveData.list,
    value: { ok: true, bindings: [{ chatId: "oc_bound1", ownerOpenId: "ou_1", agentId: "agent-a", boundAt: nowIso, chatName: "Alpha" }], pairings: [] },
  };
  surface.rerender();
  await surface.flush();
  assert.deepEqual(surface.toastShows, [{ message: en.f6Bound, opts: { variant: "success" } }]);

  // Subsequent poll must not repeat toast
  liveData.f6 = { ...liveData.f6, readId: 3 };
  surface.rerender();
  await surface.flush();
  assert.equal(surface.toastShows.length, 1);
  surface.unmount();
});

test("F6e-09 known chat needs_reconciliation copies chatId checks again and omits retry when null", async () => {
  const knownOp = makeOp({
    state: "needs_reconciliation",
    chatId: "oc_1234567890abcdef",
    code: "F6_MEMBER_UNCONFIRMED",
    revision: 3,
    retryMode: "check_member",
  });
  const surface = await createSurface({
    rpcHandlers: {
      "f6.retry": input => ({ ok: true, operation: { ...knownOp, revision: input.revision + 1 } }),
    },
  });
  const { exports } = surface;
  const colors = {
    foreground: "#111",
    foregroundMuted: "#666",
    surface1: "#fff",
    surface2: "#eee",
    border: "#ccc",
    accent: "#00f",
    accentForeground: "#fff",
    statusDanger: "#f00",
    statusWarning: "#fa0",
    statusSuccess: "#0a0",
    surface0: "#fff",
  };
  const data = makeDashboardData({
    f6: { value: makeRead({ operations: [knownOp] }), error: null, readId: 1, startedReadId: () => 1, refresh: async () => {} },
  });
  surface.render(exports.GroupCreation, {
    data,
    colors,
    compact: false,
    selectedAgentId: "agent-a",
    agentNames: new Map([["agent-a", "Alpha Agent"]]),
    localPairingActive: false,
    externalBusy: false,
  });

  const texts = surface.allTexts();
  assert.ok(texts.includes(en.f6Reconciliation));
  assert.ok(texts.includes(en.errF6_MEMBER_UNCONFIRMED));
  assert.ok(texts.some(t => t.includes("oc_1234567890abcdef")));

  surface.findButton(en.copy).props.onPress();
  await surface.flush();
  assert.deepEqual(surface.copied, ["oc_1234567890abcdef"]);

  const checkAgain = surface.findButton(en.f6CheckAgain);
  assert.ok(checkAgain);
  checkAgain.props.onPress();
  await surface.flush();
  assert.deepEqual(
    surface.rpcCalls.filter(c => c.name === "f6.retry"),
    [{ name: "f6.retry", input: { operationId: opId1, revision: 3 } }],
  );

  // External chat (retryMode: null): omits retry, keeps copy chatId and abandon
  const extView = exports.buildGroupCreationView({
    f6: makeRead({
      operations: [makeOp({
        state: "needs_reconciliation",
        chatId: "oc_1234567890abcdef",
        code: "F6_EXTERNAL_CHAT",
        retryMode: null,
      })],
    }),
    bindings: [],
    pairings: [],
    selectedAgentId: "agent-a",
    connected: true,
    currentAppId: "cli_app1",
    localChallenge: null,
    challengeExpired: false,
    busy: false,
    now: nowMs,
  });
  assert.equal(extView.operations[0].canCopyChatId, true);
  assert.equal(extView.operations[0].retryAction, null);
  assert.equal(extView.operations[0].canAbandon, true);
  surface.unmount();
});

test("F6e-10 unknown chat needs_reconciliation retries same request and handles stale revision", async () => {
  const unknownOp = makeOp({
    state: "needs_reconciliation",
    chatId: null,
    code: "F6_CREATE_UNCERTAIN",
    revision: 2,
    retryMode: "same_request",
  });
  let mode = "succeed";
  const surface = await createSurface({
    rpcHandlers: {
      "f6.retry": input => {
        if (mode === "stale") return { ok: false, code: "F6_OPERATION_STALE" };
        return { ok: true, operation: { ...unknownOp, revision: input.revision + 1 } };
      },
    },
  });
  const { exports } = surface;

  const expiredView = exports.buildGroupCreationView({
    f6: makeRead({
      operations: [{ ...unknownOp, code: "F6_RETRY_EXPIRED", retryMode: null }],
    }),
    bindings: [],
    pairings: [],
    selectedAgentId: "agent-a",
    connected: true,
    currentAppId: "cli_app1",
    localChallenge: null,
    challengeExpired: false,
    busy: false,
    now: nowMs,
  });
  assert.equal(expiredView.operations[0].canCopyChatId, false);
  assert.equal(expiredView.operations[0].retryAction, null);

  const colors = {
    foreground: "#111",
    foregroundMuted: "#666",
    surface1: "#fff",
    surface2: "#eee",
    border: "#ccc",
    accent: "#00f",
    accentForeground: "#fff",
    statusDanger: "#f00",
    statusWarning: "#fa0",
    statusSuccess: "#0a0",
    surface0: "#fff",
  };
  const data = makeDashboardData({
    f6: { value: makeRead({ operations: [unknownOp] }), error: null, readId: 1, startedReadId: () => 1, refresh: async after => { data._f6RefreshCalls.push(after); } },
  });
  surface.render(exports.GroupCreation, {
    data,
    colors,
    compact: false,
    selectedAgentId: "agent-a",
    agentNames: new Map([["agent-a", "Alpha Agent"]]),
    localPairingActive: false,
    externalBusy: false,
  });
  assert.equal(surface.findButton(en.copy), undefined);

  surface.findButton(en.f6RetrySame).props.onPress();
  await surface.flush();
  assert.deepEqual(surface.rpcCalls.at(-1), { name: "f6.retry", input: { operationId: opId1, revision: 2 } });

  // Observed revision updated immediately to 3 even before next f6.get arrives
  surface.findButton(en.f6RetrySame).props.onPress();
  await surface.flush();
  assert.deepEqual(surface.rpcCalls.at(-1), { name: "f6.retry", input: { operationId: opId1, revision: 3 } });

  // Stale response triggers error display + forced refresh
  mode = "stale";
  const f6Before = data._f6RefreshCalls.length;
  const listBefore = data._listRefreshCalls.length;
  surface.findButton(en.f6RetrySame).props.onPress();
  await surface.flush();
  assert.ok(surface.allTexts().includes(en.errF6_OPERATION_STALE));
  assert.equal(data._f6RefreshCalls.length, f6Before + 1);
  assert.equal(data._f6RefreshCalls.at(-1), true);
  assert.equal(data._listRefreshCalls.length, listBefore + 1);
  assert.equal(data._listRefreshCalls.at(-1), true);
  surface.unmount();
});

test("F6e-11 abandon requires confirmation modal and sends observed revision", async () => {
  const reconOp = makeOp({
    state: "needs_reconciliation",
    chatId: "oc_123",
    code: "F6_MEMBER_UNCONFIRMED",
    revision: 4,
    retryMode: "check_member",
  });
  const surface = await createSurface({
    rpcHandlers: {
      "f6.abandon": input => ({
        ok: true,
        operation: { ...reconOp, state: "abandoned", revision: input.revision + 1, retryMode: null },
      }),
    },
  });
  const { exports } = surface;
  const colors = {
    foreground: "#111",
    foregroundMuted: "#666",
    surface1: "#fff",
    surface2: "#eee",
    border: "#ccc",
    accent: "#00f",
    accentForeground: "#fff",
    statusDanger: "#f00",
    statusWarning: "#fa0",
    statusSuccess: "#0a0",
    surface0: "#fff",
  };
  const data = makeDashboardData({
    f6: { value: makeRead({ operations: [reconOp] }), error: null, readId: 1, startedReadId: () => 1, refresh: async () => {} },
  });
  surface.render(exports.GroupCreation, {
    data,
    colors,
    compact: false,
    selectedAgentId: "agent-a",
    agentNames: new Map([["agent-a", "Alpha Agent"]]),
    localPairingActive: false,
    externalBusy: false,
  });

  surface.findButton(en.f6Abandon).props.onPress();
  await surface.flush();
  assert.equal(surface.rpcCalls.length, 0);
  const modal = surface.collectNodes().find(n => String(n.type) === "Modal");
  assert.ok(modal);
  assert.equal(modal.props.title, en.f6Abandon);
  assert.ok(surface.allTexts().includes(en.f6AbandonBody));

  // Cancel closes modal with 0 RPC calls
  surface.findButton(en.cancel).props.onPress();
  await surface.flush();
  assert.equal(surface.rpcCalls.length, 0);
  assert.equal(surface.collectNodes().find(n => String(n.type) === "Modal"), undefined);

  // Open again and confirm
  surface.findButton(en.f6Abandon).props.onPress();
  await surface.flush();
  const confirmModal = surface.collectNodes().find(n => String(n.type) === "Modal");
  assert.ok(confirmModal);
  const confirmBtn = surface.findButton(en.f6Abandon, confirmModal);
  assert.ok(confirmBtn);
  confirmBtn.props.onPress();
  await surface.flush();

  assert.deepEqual(surface.rpcCalls, [{ name: "f6.abandon", input: { operationId: opId1, revision: 4 } }]);
  const textsAfter = surface.allTexts();
  assert.ok(!textsAfter.includes(en.f6Reconciliation));
  assert.ok(!textsAfter.includes(en.f6Failed));
  const createBtn = surface.findButton(en.f6CreateChat);
  assert.ok(createBtn);
  assert.equal(createBtn.props.disabled, false);

  const postAbandonView = exports.buildGroupCreationView({
    f6: makeRead({ operations: [{ ...reconOp, state: "abandoned", revision: 5, retryMode: null }] }),
    bindings: [],
    pairings: [],
    selectedAgentId: "agent-a",
    connected: true,
    currentAppId: "cli_app1",
    localChallenge: null,
    challengeExpired: false,
    busy: false,
    now: nowMs,
  });
  assert.equal(postAbandonView.create.previousOperationId, opId1);
  assert.equal(postAbandonView.create.disabled, false);
  assert.equal(postAbandonView.operations.length, 0);
  surface.unmount();
});

test("F6e-12 previous app reconciliation only allows abandon and stays visible across agents", async () => {
  const { exports } = await createSurface();
  const oldAppOp = makeOp({
    agentId: "agent-a",
    currentApp: false,
    state: "needs_reconciliation",
    chatId: "oc_oldapp",
    code: "F6_APP_CHANGED",
    retryMode: "same_request",
  });
  for (const selectedAgentId of ["agent-a", "agent-b"]) {
    const view = exports.buildGroupCreationView({
      f6: makeRead({ operations: [oldAppOp] }),
      bindings: [],
      pairings: [],
      selectedAgentId,
      connected: true,
      currentAppId: "cli_app2",
      localChallenge: null,
      challengeExpired: false,
      busy: false,
      now: nowMs,
    });
    assert.equal(view.operations.length, 1);
    assert.equal(view.operations[0].previousAppKey, "f6PreviousApp");
    assert.equal(view.operations[0].statusKey, "f6Reconciliation");
    assert.equal(view.operations[0].retryAction, null);
    assert.equal(view.operations[0].canCopyChatId, true);
    assert.equal(view.operations[0].canAbandon, true);
    assert.equal(view.operations[0].abandonDisabled, false);
    if (selectedAgentId === "agent-a") {
      assert.equal(view.create.disabled, true);
      assert.equal(view.create.reasonCode, "F6_ACTIVE");
      assert.equal(view.f1Blocked, true);
    } else {
      assert.equal(view.create.disabled, false);
      assert.equal(view.f1Blocked, false);
    }
  }
});

test("F6e-13 rate limit shows retryAfter time and re-enables after deadline", async () => {
  const { exports } = await createSurface();
  const limitAt = "2026-11-24T12:05:30.000Z";
  const failedLimitOp = makeOp({
    state: "failed",
    code: "FEISHU_RATE_LIMIT",
    retryNotBefore: limitAt,
  });

  const beforeDeadline = exports.buildGroupCreationView({
    f6: makeRead({ operations: [failedLimitOp] }),
    bindings: [],
    pairings: [],
    selectedAgentId: "agent-a",
    connected: true,
    currentAppId: "cli_app1",
    localChallenge: null,
    challengeExpired: false,
    busy: false,
    now: nowMs,
  });
  assert.equal(beforeDeadline.create.disabled, true);
  assert.equal(beforeDeadline.create.retryNotBefore, limitAt);
  assert.equal(beforeDeadline.create.lastFailure?.titleKey, "f6Failed");
  assert.equal(beforeDeadline.create.lastFailure?.code, "FEISHU_RATE_LIMIT");
  assert.equal(beforeDeadline.create.lastFailure?.retryNotBefore, limitAt);
  assert.equal(
    en.f6RetryAfter.replace("{{time}}", exports.retryTime(limitAt, "en", "UTC")).replace(/[\u202f\u00a0]/g, " "),
    "Try again after 12:05:30 PM",
  );
  assert.equal(
    zhCN.f6RetryAfter.replace("{{time}}", exports.retryTime(limitAt, "zh-CN", "UTC")),
    "请在 12:05:30 后再试",
  );

  const afterDeadline = exports.buildGroupCreationView({
    f6: makeRead({ operations: [failedLimitOp] }),
    bindings: [],
    pairings: [],
    selectedAgentId: "agent-a",
    connected: true,
    currentAppId: "cli_app1",
    localChallenge: null,
    challengeExpired: false,
    busy: false,
    now: Date.parse(limitAt),
  });
  assert.equal(afterDeadline.create.disabled, false);
  assert.equal(afterDeadline.create.retryNotBefore, null);
  assert.equal(afterDeadline.create.lastFailure?.retryNotBefore, null);

  for (const retryMode of ["same_request", null]) {
    const reconRate = exports.buildGroupCreationView({
      f6: makeRead({
        operations: [
          makeOp({
            state: "needs_reconciliation",
            code: "FEISHU_RATE_LIMIT",
            retryMode,
            retryNotBefore: limitAt,
          }),
        ],
      }),
      bindings: [],
      pairings: [],
      selectedAgentId: "agent-a",
      connected: true,
      currentAppId: "cli_app1",
      localChallenge: null,
      challengeExpired: false,
      busy: false,
      now: nowMs,
    });
    assert.equal(reconRate.operations[0].retryNotBefore, limitAt);
    assert.equal(reconRate.operations[0].abandonDisabled, false);
    if (retryMode !== null) {
      assert.equal(reconRate.operations[0].retryAction?.disabled, true);
    } else {
      assert.equal(reconRate.operations[0].retryAction, null);
    }

    const reconAfter = exports.buildGroupCreationView({
      f6: makeRead({
        operations: [
          makeOp({
            state: "needs_reconciliation",
            code: "FEISHU_RATE_LIMIT",
            retryMode,
            retryNotBefore: limitAt,
          }),
        ],
      }),
      bindings: [],
      pairings: [],
      selectedAgentId: "agent-a",
      connected: true,
      currentAppId: "cli_app1",
      localChallenge: null,
      challengeExpired: false,
      busy: false,
      now: Date.parse(limitAt),
    });
    assert.equal(reconAfter.operations[0].retryNotBefore, null);
    if (retryMode !== null) {
      assert.equal(reconAfter.operations[0].retryAction?.disabled, false);
    }
  }
});

test("F6e-14 bilingual messages and compact layout stack actions cleanly", async () => {
  const f6Keys = [
    "f6VerifyRequired",
    "f6IdentityGenerate",
    "f6IdentitySendDm",
    "f6IdentityExpired",
    "f6IdentityVerified",
    "f6IdentityVerifyAgain",
    "f6CreateChat",
    "f6Creating",
    "f6CheckingMember",
    "f6Bound",
    "f6Reconciliation",
    "f6CheckAgain",
    "f6RetrySame",
    "f6Abandon",
    "f6AbandonBody",
    "f6Failed",
    "f6RetryAfter",
    "f6PreviousApp",
  ];
  const f6ErrKeys = errorCodes.filter(c => c.startsWith("F6_")).map(c => "err" + c);
  assert.equal(f6Keys.length, 18);
  assert.equal(f6ErrKeys.length, 16);
  for (const key of [...f6Keys, ...f6ErrKeys]) {
    assert.ok(en[key] && en[key].trim(), "en." + key);
    assert.ok(zhCN[key] && zhCN[key].trim(), "zhCN." + key);
  }
  assert.equal(en.f6CreateChat, "Create Feishu group");
  assert.equal(zhCN.f6CreateChat, "创建飞书群");
  assert.equal(en.f6RetryAfter.replace("{{time}}", "12:00:00"), "Try again after 12:00:00");
  assert.equal(zhCN.f6RetryAfter.replace("{{time}}", "12:00:00"), "请在 12:00:00 后再试");

  const surface = await createSurface();
  const { exports } = surface;
  const colors = {
    foreground: "#111",
    foregroundMuted: "#666",
    surface1: "#fff",
    surface2: "#eee",
    border: "#ccc",
    accent: "#00f",
    accentForeground: "#fff",
    statusDanger: "#f00",
    statusWarning: "#fa0",
    statusSuccess: "#0a0",
    surface0: "#fff",
  };
  const data = makeDashboardData({
    f6: {
      value: makeRead({
        operations: [
          makeOp({
            state: "needs_reconciliation",
            chatId: "oc_compact",
            code: "F6_MEMBER_UNCONFIRMED",
            retryMode: "check_member",
          }),
        ],
      }),
      error: null,
      readId: 1,
      startedReadId: () => 1,
      refresh: async () => {},
    },
  });

  for (const locale of ["en", "zh-CN"]) {
    surface.setLocale(locale);
    surface.render(exports.GroupCreation, {
      data,
      colors,
      compact: true,
      selectedAgentId: "agent-a",
      agentNames: new Map([["agent-a", "Alpha Agent"]]),
      localPairingActive: false,
      externalBusy: false,
    });
    const dict = locale === "en" ? en : zhCN;
    const texts = surface.allTexts();
    assert.ok(texts.includes(dict.f6Reconciliation));
    assert.ok(texts.includes(dict.errF6_MEMBER_UNCONFIRMED));

    const actionRows = surface.collectNodes().filter(
      n => n.type === "View" && (n.props?.style?.flexDirection === "column" || n.props?.style?.flexDirection === "row"),
    );
    assert.ok(actionRows.length > 0);
    assert.ok(actionRows.every(n => n.props.style.flexDirection === "column"));
    assert.ok(actionRows.some(n => n.props.style.alignItems === "stretch"));

    surface.render(exports.GroupCreation, {
      data,
      colors,
      compact: false,
      selectedAgentId: "agent-a",
      agentNames: new Map([["agent-a", "Alpha Agent"]]),
      localPairingActive: false,
      externalBusy: false,
    });
    const wideRows = surface.collectNodes().filter(
      n => n.type === "View" && n.props?.style?.flexDirection === "row",
    );
    assert.ok(wideRows.length > 0);
    surface.unmount();
  }
});

test("F6e-15 useDashboard wires f6.get into 5s polling and post-action refresh without Feishu write RPC", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const pendingF6 = [];
  const surface = await createSurface({
    rpcHandlers: {
      status: () => ({ ok: true, state: "running", code: null, bindings: 0, pendingJobs: 0 }),
      "credentials.get": () => ({ ok: true, configured: true, appId: "cli_app1", secretHint: "1234", botName: "Bot" }),
      "agents.list": () => ({ ok: true, agents: [], truncated: false }),
      "bindings.list": () => ({ ok: true, bindings: [], pairings: [] }),
      "f6.get": () => new Promise(resolve => pendingF6.push(resolve)),
    },
  });

  let dashboard;
  function Host() {
    dashboard = surface.exports.useDashboard();
    return null;
  }

  surface.render(Host, {});
  assert.deepEqual(
    surface.rpcCalls.map(c => c.name).sort(),
    ["agents.list", "bindings.list", "credentials.get", "f6.get", "status"],
  );
  for (const writeName of [
    f6StartIdentity.name,
    f6CreateChat.name,
    f6Retry.name,
    f6Abandon.name,
  ]) {
    assert.equal(surface.rpcCalls.some(c => c.name === writeName), false);
  }

  pendingF6[0]({ ok: true, ...makeRead({ identity: { verifiedAt: verifiedIso } }) });
  await surface.flush();
  assert.equal(dashboard.f6.readId, 1);
  assert.equal(dashboard.f6.value?.identity?.verifiedAt, verifiedIso);

  // Advance 5s -> triggers second f6.get poll
  t.mock.timers.tick(5000);
  await Promise.resolve();
  assert.equal(pendingF6.length, 2);

  // While poll #2 hangs, call refresh() -> queues poll #3, ignores stale poll #2 result
  dashboard.refresh();
  pendingF6[1]({ ok: true, ...makeRead({ identity: null }) });
  await surface.flush();
  assert.equal(dashboard.f6.value?.identity?.verifiedAt, verifiedIso);
  assert.equal(pendingF6.length, 3);

  pendingF6[2]({ ok: true, ...makeRead({ identity: { verifiedAt: nowIso } }) });
  await surface.flush();
  assert.equal(dashboard.f6.readId, 3);
  assert.equal(dashboard.f6.value?.identity?.verifiedAt, nowIso);
  surface.unmount();
});

test("F6e-16 create RPC passes observed previousOperationId prevents double click and never infers success", async () => {
  const failedOp = makeOp({
    id: opId2,
    state: "failed",
    code: "FEISHU_REJECTED",
    retryNotBefore: null,
  });
  let resolveCreate;
  const surface = await createSurface({
    rpcHandlers: {
      "f6.create": () => new Promise(resolve => { resolveCreate = resolve; }),
    },
  });
  const { exports } = surface;
  const colors = {
    foreground: "#111",
    foregroundMuted: "#666",
    surface1: "#fff",
    surface2: "#eee",
    border: "#ccc",
    accent: "#00f",
    accentForeground: "#fff",
    statusDanger: "#f00",
    statusWarning: "#fa0",
    statusSuccess: "#0a0",
    surface0: "#fff",
  };
  const data = makeDashboardData({
    f6: { value: makeRead({ operations: [failedOp] }), error: null, readId: 1, startedReadId: () => 1, refresh: async () => {} },
  });
  surface.render(exports.GroupCreation, {
    data,
    colors,
    compact: false,
    selectedAgentId: "agent-a",
    agentNames: new Map([["agent-a", "Alpha Agent"]]),
    localPairingActive: false,
    externalBusy: false,
  });

  const btn1 = surface.findButton(en.f6CreateChat);
  assert.equal(btn1.props.disabled, false);
  btn1.props.onPress();
  surface.rerender();

  const btnWhilePending = surface.findButton(en.f6CreateChat);
  assert.equal(btnWhilePending.props.disabled, true);
  btnWhilePending.props.onPress();
  assert.equal(surface.rpcCalls.filter(c => c.name === "f6.create").length, 1);
  assert.deepEqual(surface.rpcCalls[0], {
    name: "f6.create",
    input: { agentId: "agent-a", previousOperationId: opId2 },
  });

  resolveCreate({
    ok: true,
    operation: makeOp({ id: opId1, state: "creating", chatId: null, bindingPresent: false }),
  });
  await surface.flush();

  assert.equal(surface.toastShows.length, 0);
  const texts = surface.allTexts();
  assert.ok(texts.includes(en.f6Creating));
  assert.ok(!texts.includes(en.f6Bound));
  surface.unmount();
});

test("F6e-17 app switch hides stale verified identity and executable retry until fresh f6 read", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const surface = await createSurface();
  const { exports } = surface;
  const colors = {
    foreground: "#111",
    foregroundMuted: "#666",
    surface1: "#fff",
    surface2: "#eee",
    border: "#ccc",
    accent: "#00f",
    accentForeground: "#fff",
    statusDanger: "#f00",
    statusWarning: "#fa0",
    statusSuccess: "#0a0",
    surface0: "#fff",
  };
  const staleOp = makeOp({
    state: "needs_reconciliation",
    currentApp: true,
    retryMode: "same_request",
    code: "F6_CREATE_UNCERTAIN",
    revision: 1,
  });
  const data = makeDashboardData({
    f6: {
      value: makeRead({ identity: { verifiedAt: verifiedIso }, operations: [staleOp] }),
      error: null,
      readId: 1,
      startedReadId: () => 1,
      refresh: async after => { data._f6RefreshCalls.push(after); },
    },
  });
  surface.render(exports.GroupCreation, {
    data,
    colors,
    compact: false,
    selectedAgentId: "agent-a",
    agentNames: new Map([["agent-a", "Alpha Agent"]]),
    localPairingActive: false,
    externalBusy: false,
  });
  assert.ok(surface.findButton(en.f6IdentityVerifyAgain));
  assert.ok(surface.findButton(en.f6RetrySame));
  assert.equal(surface.findButton(en.f6RetrySame).props.disabled, false);

  // Switch App ID while keeping stale App A f6 snapshot
  data.credentials = {
    ...data.credentials,
    value: { ok: true, configured: true, appId: "cli_appB", secretHint: "5678", botName: "Bot 2" },
  };
  surface.rerender();
  await surface.flush();

  const pendingTexts = surface.allTexts();
  assert.ok(!pendingTexts.some(line => line.includes(en.f6IdentityVerified)));
  assert.equal(surface.findButton(en.f6IdentityVerifyAgain), undefined);
  assert.equal(surface.findButton(en.f6RetrySame), undefined);
  assert.equal(surface.findButton(en.f6CheckAgain), undefined);
  assert.equal(surface.findButton(en.f6CreateChat).props.disabled, true);

  // Deliver fresh App B snapshot
  data.f6 = {
    ...data.f6,
    readId: 2,
    startedReadId: () => 2,
    value: makeRead({
      identity: null,
      operations: [{ ...staleOp, currentApp: false, code: "F6_APP_CHANGED", retryMode: null, revision: 2 }],
    }),
  };
  surface.rerender();
  await surface.flush();

  const freshTexts = surface.allTexts();
  assert.ok(freshTexts.includes(en.f6VerifyRequired));
  assert.equal(surface.findButton(en.f6IdentityGenerate).props.disabled, false);
  assert.ok(freshTexts.includes(en.f6PreviousApp));
  assert.ok(freshTexts.includes(en.f6Reconciliation));
  assert.ok(freshTexts.includes(en.errF6_APP_CHANGED));
  assert.equal(surface.findButton(en.f6RetrySame), undefined);
  assert.equal(surface.findButton(en.f6Abandon).props.disabled, false);
  surface.unmount();

  // useDashboard automatically refreshes f6.get when credentials.get changes appId
  let currentApp = "cli_appA";
  let f6Gets = 0;
  const dashSurface = await createSurface({
    rpcHandlers: {
      status: () => ({ ok: true, state: "running", code: null, bindings: 0, pendingJobs: 0 }),
      "credentials.get": () => ({ ok: true, configured: true, appId: currentApp, secretHint: "1234", botName: "Bot" }),
      "agents.list": () => ({ ok: true, agents: [], truncated: false }),
      "bindings.list": () => ({ ok: true, bindings: [], pairings: [] }),
      "f6.get": () => {
        f6Gets++;
        return { ok: true, ...makeRead({ identity: currentApp === "cli_appA" ? { verifiedAt: verifiedIso } : null }) };
      },
    },
  });
  let dashboard;
  function Host() {
    dashboard = dashSurface.exports.useDashboard();
    return null;
  }
  dashSurface.render(Host, {});
  await dashSurface.flush();
  assert.equal(f6Gets, 1);

  currentApp = "cli_appB";
  void dashboard.credentials.refresh(true);
  await dashSurface.flush();
  assert.equal(f6Gets, 2);
  dashSurface.unmount();
});

test("F6e-18 f6 bound with bindingPresent disables create until bindings list converges", async () => {
  const surface = await createSurface();
  const { exports } = surface;
  const boundOp = makeOp({ state: "bound", chatId: "oc_new", bindingPresent: true });
  const staggeredView = exports.buildGroupCreationView({
    f6: makeRead({ operations: [boundOp] }),
    bindings: [],
    pairings: [],
    selectedAgentId: "agent-a",
    connected: true,
    currentAppId: "cli_app1",
    localChallenge: null,
    challengeExpired: false,
    busy: false,
    now: nowMs,
  });
  assert.equal(staggeredView.create.visible, true);
  assert.equal(staggeredView.create.disabled, true);
  assert.equal(staggeredView.create.boundNoticeKey, null);

  const colors = {
    foreground: "#111",
    foregroundMuted: "#666",
    surface1: "#fff",
    surface2: "#eee",
    border: "#ccc",
    accent: "#00f",
    accentForeground: "#fff",
    statusDanger: "#f00",
    statusWarning: "#fa0",
    statusSuccess: "#0a0",
    surface0: "#fff",
  };
  const data = makeDashboardData();
  surface.render(exports.GroupCreation, {
    data,
    colors,
    compact: false,
    selectedAgentId: "agent-a",
    agentNames: new Map([["agent-a", "Alpha Agent"]]),
    localPairingActive: false,
    externalBusy: false,
  });
  assert.equal(surface.findButton(en.f6CreateChat).props.disabled, false);

  // Only F6 view arrives first (bound + bindingPresent); bindings.list still empty
  data.f6 = {
    ...data.f6,
    readId: 2,
    value: makeRead({ operations: [boundOp] }),
  };
  surface.rerender();
  await surface.flush();

  const btn = surface.findButton(en.f6CreateChat);
  assert.ok(btn);
  assert.equal(btn.props.disabled, true);
  assert.ok(!surface.allTexts().includes(en.f6Bound));
  assert.equal(surface.toastShows.length, 0);

  // bindings.list converges
  data.list = {
    ...data.list,
    value: {
      ok: true,
      bindings: [{ chatId: "oc_new", ownerOpenId: "ou_1", agentId: "agent-a", boundAt: nowIso, chatName: "New Group" }],
      pairings: [],
    },
  };
  surface.rerender();
  await surface.flush();

  assert.equal(surface.findButton(en.f6CreateChat), undefined);
  assert.ok(surface.allTexts().includes(en.f6Bound));
  surface.unmount();
});

test("F6e-19 create rpc returning creating blocks same agent f1 immediately before f6.get refreshes", async () => {
  const surface = await createSurface({
    rpcHandlers: {
      "f6.create": () => ({
        ok: true,
        operation: makeOp({ agentId: "agent-a", state: "creating", currentApp: true }),
      }),
    },
  });
  const { exports } = surface;
  const colors = {
    foreground: "#111",
    foregroundMuted: "#666",
    surface1: "#fff",
    surface2: "#eee",
    border: "#ccc",
    accent: "#00f",
    accentForeground: "#fff",
    statusDanger: "#f00",
    statusWarning: "#fa0",
    statusSuccess: "#0a0",
    surface0: "#fff",
  };
  // f6.refresh intentionally leaves data.f6.value at empty operations (delayed poll)
  const data = makeDashboardData({
    f6: { value: makeRead({ operations: [] }), error: null, readId: 1, startedReadId: () => 1, refresh: async () => {} },
  });
  const findF1Section = () =>
    surface.collectNodes().find(n => n.type === "View" && surface.findButton(en.generate, n));

  surface.render(exports.Bindings, { data, colors, compact: false });
  assert.equal(surface.findButton(en.generate).props.disabled, false);

  surface.findButton(en.f6CreateChat).props.onPress();
  await surface.flush();

  assert.ok(surface.allTexts().includes(en.f6Creating));
  assert.equal(surface.findButton(en.generate).props.disabled, true);
  assert.ok(surface.allTexts(findF1Section()).includes(en.errF6_ACTIVE));

  const select = surface.collectNodes().find(n => n.type === "SettingsSelect");
  select.props.onValueChange("agent-b");
  await surface.flush();
  assert.equal(surface.findButton(en.generate).props.disabled, false);
  assert.ok(!surface.allTexts(findF1Section()).includes(en.errF6_ACTIVE));
  surface.unmount();
});

test("F6e-20 active f1 pairing drives group creation clock and re-enables create on expiry", async t => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: nowMs });
  const surface = await createSurface();
  const { exports } = surface;
  const colors = {
    foreground: "#111",
    foregroundMuted: "#666",
    surface1: "#fff",
    surface2: "#eee",
    border: "#ccc",
    accent: "#00f",
    accentForeground: "#fff",
    statusDanger: "#f00",
    statusWarning: "#fa0",
    statusSuccess: "#0a0",
    surface0: "#fff",
  };
  const data = makeDashboardData({
    list: {
      value: { ok: true, bindings: [], pairings: [{ agentId: "agent-a", expiresAt: new Date(nowMs + 1000).toISOString() }] },
      error: null,
      refresh: async () => {},
    },
  });

  surface.render(exports.Bindings, { data, colors, compact: false });
  await surface.flush();
  assert.equal(surface.findButton(en.f6CreateChat).props.disabled, true);
  assert.ok(surface.allTexts().includes(en.errF6_PAIRING_ACTIVE));
  assert.ok(surface.findButton(en.revoke));

  // Advance clock past pairing expiry without changing data.list.value
  t.mock.timers.tick(2000);
  await surface.flush();

  assert.equal(surface.findButton(en.revoke), undefined);
  assert.equal(surface.findButton(en.f6CreateChat).props.disabled, false);
  assert.ok(!surface.allTexts().includes(en.errF6_PAIRING_ACTIVE));
  surface.unmount();
});

test("F6e-21 mounted bindings hides create button for bound agent and shows it for unbound agent", async () => {
  const surface = await createSurface();
  const { exports } = surface;
  const colors = {
    foreground: "#111",
    foregroundMuted: "#666",
    surface1: "#fff",
    surface2: "#eee",
    border: "#ccc",
    accent: "#00f",
    accentForeground: "#fff",
    statusDanger: "#f00",
    statusWarning: "#fa0",
    statusSuccess: "#0a0",
    surface0: "#fff",
  };
  const data = makeDashboardData({
    list: {
      value: {
        ok: true,
        bindings: [{ chatId: "oc_alpha", ownerOpenId: "ou_1", agentId: "agent-a", boundAt: verifiedIso, chatName: "Alpha Group" }],
        pairings: [],
      },
      error: null,
      refresh: async () => {},
    },
  });

  surface.render(exports.Bindings, { data, colors, compact: false });
  await surface.flush();

  assert.ok(surface.allTexts().includes("Alpha Group"));
  const unbindBtn = surface.findButton(en.unbind);
  assert.ok(unbindBtn);
  assert.ok(!unbindBtn.props.disabled);
  assert.equal(surface.findButton(en.f6CreateChat), undefined);

  const select = surface.collectNodes().find(n => n.type === "SettingsSelect");
  select.props.onValueChange("agent-b");
  await surface.flush();

  assert.ok(surface.allTexts().includes("Alpha Group"));
  assert.ok(surface.findButton(en.unbind));
  const createBtn = surface.findButton(en.f6CreateChat);
  assert.ok(createBtn);
  assert.equal(createBtn.props.disabled, false);

  select.props.onValueChange("agent-a");
  await surface.flush();
  assert.equal(surface.findButton(en.f6CreateChat), undefined);
  surface.unmount();
});

test("F6e-22 unverified identity with active f1 pairing shows both identity prompt and errF6_PAIRING_ACTIVE", async t => {
  const surface = await createSurface();
  t.after(() => surface.unmount());
  const { exports } = surface;
  const view = exports.buildGroupCreationView({
    f6: makeRead({ identity: null }),
    bindings: [],
    pairings: [{ agentId: "agent-a", expiresAt: futureIso }],
    selectedAgentId: "agent-a",
    connected: true,
    currentAppId: "cli_app1",
    localChallenge: null,
    challengeExpired: false,
    busy: false,
    now: nowMs,
  });
  assert.equal(view.create.disabled, true);
  assert.deepEqual(view.create.reasonCodes, ["F6_IDENTITY_REQUIRED", "F6_PAIRING_ACTIVE"]);

  const colors = {
    foreground: "#111",
    foregroundMuted: "#666",
    surface1: "#fff",
    surface2: "#eee",
    border: "#ccc",
    accent: "#00f",
    accentForeground: "#fff",
    statusDanger: "#f00",
    statusWarning: "#fa0",
    statusSuccess: "#0a0",
    surface0: "#fff",
  };
  const liveFutureIso = new Date(Date.now() + 600_000).toISOString();
  const data = makeDashboardData({
    f6: { value: makeRead({ identity: null }), error: null, readId: 1, startedReadId: () => 1, refresh: async () => {} },
    list: {
      value: { ok: true, bindings: [], pairings: [{ agentId: "agent-a", expiresAt: liveFutureIso }] },
      error: null,
      refresh: async () => {},
    },
  });

  surface.render(exports.Bindings, { data, colors, compact: false });
  await surface.flush();

  const texts = surface.allTexts();
  assert.ok(texts.includes(en.f6VerifyRequired));
  assert.ok(texts.includes(en.errF6_IDENTITY_REQUIRED));
  assert.ok(texts.includes(en.errF6_PAIRING_ACTIVE));
  assert.ok(surface.findButton(en.revoke));
  assert.equal(surface.findButton(en.f6CreateChat).props.disabled, true);
});

test("F6e-23 app switch first f6 read failure shows error keeps gates and recovers on success", async t => {
  const surface = await createSurface();
  t.after(() => surface.unmount());
  const { exports } = surface;
  const staleOp = makeOp({
    state: "needs_reconciliation",
    currentApp: true,
    retryMode: "same_request",
    code: "F6_CREATE_UNCERTAIN",
    revision: 1,
  });

  const pureError = exports.buildGroupCreationView({
    f6: makeRead({ identity: { verifiedAt: verifiedIso }, operations: [staleOp] }),
    f6Error: "STORE_CORRUPT",
    bindings: [],
    pairings: [],
    selectedAgentId: "agent-a",
    connected: true,
    currentAppId: "cli_appB",
    appSwitchPending: true,
    localChallenge: null,
    challengeExpired: false,
    busy: false,
    now: nowMs,
  });
  assert.equal(pureError.identity.status, "error");
  assert.equal(pureError.identity.labelKey, null);
  assert.equal(pureError.identity.verifiedAt, null);
  assert.equal(pureError.identity.generateButton.disabled, true);
  assert.equal(pureError.create.disabled, true);
  assert.equal(pureError.operations[0].retryAction, null);
  assert.equal(pureError.operations[0].abandonDisabled, true);

  const colors = {
    foreground: "#111",
    foregroundMuted: "#666",
    surface1: "#fff",
    surface2: "#eee",
    border: "#ccc",
    accent: "#00f",
    accentForeground: "#fff",
    statusDanger: "#f00",
    statusWarning: "#fa0",
    statusSuccess: "#0a0",
    surface0: "#fff",
  };
  for (const [locale, dict] of [["en", en], ["zh-CN", zhCN]]) {
    surface.setLocale(locale);
    const data = makeDashboardData({
      credentials: {
        value: { ok: true, configured: true, appId: "cli_appA", secretHint: "1234", botName: "Bot 1" },
        error: null,
        refresh: async () => {},
      },
      f6: {
        value: makeRead({ identity: { verifiedAt: verifiedIso }, operations: [staleOp] }),
        error: null,
        readId: 1,
        startedReadId: () => 1,
        refresh: async () => {},
      },
    });
    surface.render(exports.GroupCreation, {
      data,
      colors,
      compact: false,
      selectedAgentId: "agent-a",
      agentNames: new Map([["agent-a", "Alpha Agent"]]),
      localPairingActive: false,
      externalBusy: false,
    });
    assert.ok(surface.findButton(dict.f6IdentityVerifyAgain));
    assert.ok(surface.findButton(dict.f6RetrySame));

    // Switch to cli_appB and first f6.get fails with STORE_CORRUPT (retaining old value & readId)
    data.credentials = {
      ...data.credentials,
      value: { ok: true, configured: true, appId: "cli_appB", secretHint: "5678", botName: "Bot 2" },
    };
    data.f6 = {
      ...data.f6,
      error: "STORE_CORRUPT",
    };
    surface.rerender();
    await surface.flush();

    const failTexts = surface.allTexts();
    assert.ok(failTexts.includes(dict.errSTORE_CORRUPT));
    assert.ok(!failTexts.some(line => line.includes(dict.f6IdentityVerified)));
    assert.equal(surface.findButton(dict.f6IdentityVerifyAgain), undefined);
    assert.equal(surface.findButton(dict.f6RetrySame), undefined);
    assert.equal(surface.findButton(dict.f6CheckAgain), undefined);
    assert.equal(surface.findButton(dict.f6CreateChat).props.disabled, true);
    assert.equal(surface.findButton(dict.f6IdentityGenerate).props.disabled, true);

    // Subsequent fresh f6.get succeeds
    data.f6 = {
      ...data.f6,
      error: null,
      readId: 2,
      startedReadId: () => 2,
      value: makeRead({
        identity: null,
        operations: [{ ...staleOp, currentApp: false, code: "F6_APP_CHANGED", retryMode: null, revision: 2 }],
      }),
    };
    surface.rerender();
    await surface.flush();

    const okTexts = surface.allTexts();
    assert.ok(!okTexts.includes(dict.errSTORE_CORRUPT));
    assert.ok(okTexts.includes(dict.f6VerifyRequired));
    assert.equal(surface.findButton(dict.f6IdentityGenerate).props.disabled, false);
    assert.equal(surface.findButton(dict.f6RetrySame), undefined);
    assert.equal(surface.findButton(dict.f6Abandon).props.disabled, false);
    surface.unmount();
  }
});

test("F6e-24 late create retry and abandon responses from previous app are ignored after switch", async t => {
  const colors = {
    foreground: "#111",
    foregroundMuted: "#666",
    surface1: "#fff",
    surface2: "#eee",
    border: "#ccc",
    accent: "#00f",
    accentForeground: "#fff",
    statusDanger: "#f00",
    statusWarning: "#fa0",
    statusSuccess: "#0a0",
    surface0: "#fff",
  };
  const findF1Section = surface =>
    surface.collectNodes().find(n => n.type === "View" && surface.findButton(en.generate, n));

  // Case 1: late f6.create response after switching app and settling new app read
  let resolveCreate;
  const s1 = await createSurface({
    rpcHandlers: {
      "f6.create": () => new Promise(resolve => { resolveCreate = resolve; }),
    },
  });
  t.after(() => s1.unmount());
  const d1 = makeDashboardData({
    credentials: {
      value: { ok: true, configured: true, appId: "cli_appA", secretHint: "1234", botName: "Bot 1" },
      error: null,
      refresh: async () => {},
    },
    f6: { value: makeRead({ operations: [] }), error: null, readId: 1, startedReadId: () => 1, refresh: async () => {} },
  });
  s1.render(s1.exports.Bindings, { data: d1, colors, compact: false });
  s1.findButton(en.f6CreateChat).props.onPress();
  s1.rerender();

  d1.credentials = {
    ...d1.credentials,
    value: { ok: true, configured: true, appId: "cli_appB", secretHint: "5678", botName: "Bot 2" },
  };
  d1.f6 = {
    ...d1.f6,
    readId: 2,
    startedReadId: () => 2,
    value: makeRead({
      identity: null,
      operations: [makeOp({ id: opId1, agentId: "agent-a", state: "needs_reconciliation", currentApp: false, code: "F6_APP_CHANGED" })],
    }),
  };
  s1.rerender();
  await s1.flush();

  d1.f6 = {
    ...d1.f6,
    readId: 3,
    startedReadId: () => 3,
    value: makeRead({ identity: { verifiedAt: nowIso }, operations: [] }),
  };
  s1.rerender();
  await s1.flush();

  resolveCreate({
    ok: true,
    operation: makeOp({ id: opId1, agentId: "agent-a", state: "creating", currentApp: true }),
  });
  await s1.flush();

  assert.ok(!s1.allTexts().includes(en.f6Creating));
  assert.equal(s1.findButton(en.generate).props.disabled, false);
  assert.ok(!s1.allTexts(findF1Section(s1)).includes(en.errF6_ACTIVE));
  assert.equal(s1.findButton(en.f6CreateChat).props.disabled, false);
  s1.unmount();

  // Case 2: late f6.retry response after switching app
  let resolveRetry;
  const s2 = await createSurface({
    rpcHandlers: {
      "f6.retry": () => new Promise(resolve => { resolveRetry = resolve; }),
    },
  });
  t.after(() => s2.unmount());
  const d2 = makeDashboardData({
    credentials: {
      value: { ok: true, configured: true, appId: "cli_appA", secretHint: "1234", botName: "Bot 1" },
      error: null,
      refresh: async () => {},
    },
    f6: {
      value: makeRead({
        operations: [makeOp({ id: opId1, agentId: "agent-a", state: "needs_reconciliation", currentApp: true, retryMode: "same_request", code: "F6_CREATE_UNCERTAIN" })],
      }),
      error: null,
      readId: 1,
      startedReadId: () => 1,
      refresh: async () => {},
    },
  });
  s2.render(s2.exports.Bindings, { data: d2, colors, compact: false });
  s2.findButton(en.f6RetrySame).props.onPress();
  s2.rerender();

  d2.credentials = {
    ...d2.credentials,
    value: { ok: true, configured: true, appId: "cli_appB", secretHint: "5678", botName: "Bot 2" },
  };
  d2.f6 = {
    ...d2.f6,
    readId: 2,
    startedReadId: () => 2,
    value: makeRead({ identity: { verifiedAt: nowIso }, operations: [] }),
  };
  s2.rerender();
  await s2.flush();

  resolveRetry({
    ok: true,
    operation: makeOp({ id: opId1, agentId: "agent-a", state: "checking_member", chatId: "oc_old", currentApp: true, revision: 2 }),
  });
  await s2.flush();

  assert.ok(!s2.allTexts().includes(en.f6CheckingMember));
  assert.equal(s2.findButton(en.generate).props.disabled, false);
  assert.ok(!s2.allTexts(findF1Section(s2)).includes(en.errF6_ACTIVE));
  s2.unmount();

  // Case 3: late f6.abandon response from A must not erase B's old-app needs_reconciliation row
  let resolveAbandon;
  const s3 = await createSurface({
    rpcHandlers: {
      "f6.abandon": () => new Promise(resolve => { resolveAbandon = resolve; }),
    },
  });
  t.after(() => s3.unmount());
  const d3 = makeDashboardData({
    credentials: {
      value: { ok: true, configured: true, appId: "cli_appA", secretHint: "1234", botName: "Bot 1" },
      error: null,
      refresh: async () => {},
    },
    f6: {
      value: makeRead({
        operations: [makeOp({ id: opId1, agentId: "agent-a", state: "needs_reconciliation", currentApp: true, retryMode: "same_request", code: "F6_CREATE_UNCERTAIN", revision: 1 })],
      }),
      error: null,
      readId: 1,
      startedReadId: () => 1,
      refresh: async () => {},
    },
  });
  s3.render(s3.exports.Bindings, { data: d3, colors, compact: false });
  s3.findButton(en.f6Abandon).props.onPress();
  await s3.flush();
  const modal = s3.collectNodes().find(n => String(n.type) === "Modal");
  s3.findButton(en.f6Abandon, modal).props.onPress();
  s3.rerender();

  d3.credentials = {
    ...d3.credentials,
    value: { ok: true, configured: true, appId: "cli_appB", secretHint: "5678", botName: "Bot 2" },
  };
  d3.f6 = {
    ...d3.f6,
    readId: 2,
    startedReadId: () => 2,
    value: makeRead({
      identity: null,
      operations: [makeOp({ id: opId1, agentId: "agent-a", state: "needs_reconciliation", currentApp: false, code: "F6_APP_CHANGED", revision: 2 })],
    }),
  };
  s3.rerender();
  await s3.flush();

  resolveAbandon({
    ok: true,
    operation: makeOp({ id: opId1, agentId: "agent-a", state: "abandoned", currentApp: true, revision: 2 }),
  });
  await s3.flush();

  const texts3 = s3.allTexts();
  assert.ok(texts3.includes(en.f6Reconciliation));
  assert.ok(texts3.includes(en.f6PreviousApp));
  assert.equal(s3.findButton(en.generate).props.disabled, true);
  s3.unmount();
});

test("F6e-25 mounted dashboard and bindings refresh f6 once per app switch", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  let currentApp = "cli_appA";
  let f6Calls = 0;
  const surface = await createSurface({
    rpcHandlers: {
      status: () => ({ ok: true, state: "running", code: null, bindings: 0, pendingJobs: 0 }),
      "credentials.get": () => ({ ok: true, configured: true, appId: currentApp, secretHint: "1234", botName: "Bot" }),
      "agents.list": () => ({ ok: true, agents: [{ agentId: "agent-a", title: "Alpha Agent", cwd: null }], truncated: false }),
      "bindings.list": () => ({ ok: true, bindings: [], pairings: [] }),
      "f6.get": () => {
        f6Calls++;
        return {
          ok: true,
          ...makeRead({
            identity: currentApp === "cli_appA" ? { verifiedAt: verifiedIso } : null,
          }),
        };
      },
    },
  });
  t.after(() => surface.unmount());

  const colors = {
    foreground: "#111",
    foregroundMuted: "#666",
    surface1: "#fff",
    surface2: "#eee",
    border: "#ccc",
    accent: "#00f",
    accentForeground: "#fff",
    statusDanger: "#f00",
    statusWarning: "#fa0",
    statusSuccess: "#0a0",
    surface0: "#fff",
  };
  let dashboard;
  function Host() {
    dashboard = surface.exports.useDashboard();
    return {
      type: surface.exports.Bindings,
      key: null,
      props: { data: dashboard, colors, compact: false },
    };
  }

  surface.render(Host, {});
  await surface.flush();
  const counts = [f6Calls];
  assert.ok(surface.allTexts().some(line => line.includes(en.f6IdentityVerified)));

  currentApp = "cli_appB";
  void dashboard.credentials.refresh(true);
  await surface.flush();
  counts.push(f6Calls);
  assert.ok(surface.allTexts().includes(en.f6VerifyRequired));

  t.mock.timers.tick(4999);
  await surface.flush();
  counts.push(f6Calls);

  t.mock.timers.tick(1);
  await surface.flush();
  counts.push(f6Calls);

  t.mock.timers.tick(5000);
  await surface.flush();
  counts.push(f6Calls);

  assert.deepEqual(counts, [1, 2, 2, 3, 4]);
});

test("F6e-26 late ok false error from previous app is discarded without setting error or refresh", async t => {
  const colors = {
    foreground: "#111",
    foregroundMuted: "#666",
    surface1: "#fff",
    surface2: "#eee",
    border: "#ccc",
    accent: "#00f",
    accentForeground: "#fff",
    statusDanger: "#f00",
    statusWarning: "#fa0",
    statusSuccess: "#0a0",
    surface0: "#fff",
  };
  let resolveCreate;
  const surface = await createSurface({
    rpcHandlers: {
      "f6.create": () => new Promise(resolve => { resolveCreate = resolve; }),
    },
  });
  t.after(() => surface.unmount());

  const data = makeDashboardData({
    credentials: {
      value: { ok: true, configured: true, appId: "cli_appA", secretHint: "1234", botName: "Bot 1" },
      error: null,
      refresh: async () => {},
    },
    f6: {
      value: makeRead({ operations: [] }),
      error: null,
      readId: 1,
      startedReadId: () => 1,
      refresh: async after => { data._f6RefreshCalls.push(after); },
    },
  });

  surface.render(surface.exports.Bindings, { data, colors, compact: false });
  surface.findButton(en.f6CreateChat).props.onPress();
  surface.rerender();

  data.credentials = {
    ...data.credentials,
    value: { ok: true, configured: true, appId: "cli_appB", secretHint: "5678", botName: "Bot 2" },
  };
  surface.rerender();
  await surface.flush();

  data.f6 = {
    ...data.f6,
    readId: 2,
    startedReadId: () => 2,
    value: makeRead({ identity: { verifiedAt: nowIso }, operations: [] }),
  };
  surface.rerender();
  await surface.flush();

  const f6RefreshBefore = data._f6RefreshCalls.length;
  const listRefreshBefore = data._listRefreshCalls.length;

  resolveCreate({ ok: false, code: "F6_OPERATION_STALE" });
  await surface.flush();

  assert.ok(!surface.allTexts().includes(en.errF6_OPERATION_STALE));
  assert.equal(data._f6RefreshCalls.length, f6RefreshBefore);
  assert.equal(data._listRefreshCalls.length, listRefreshBefore);
  assert.equal(surface.findButton(en.f6CreateChat).props.disabled, false);
  assert.equal(surface.findButton(en.generate).props.disabled, false);
});

test("F6e-27 late thrown error from previous app is discarded without showing errPASEO_UNAVAILABLE", async t => {
  const colors = {
    foreground: "#111",
    foregroundMuted: "#666",
    surface1: "#fff",
    surface2: "#eee",
    border: "#ccc",
    accent: "#00f",
    accentForeground: "#fff",
    statusDanger: "#f00",
    statusWarning: "#fa0",
    statusSuccess: "#0a0",
    surface0: "#fff",
  };
  let rejectCreate;
  const surface = await createSurface({
    rpcHandlers: {
      "f6.create": () => new Promise((_, reject) => { rejectCreate = reject; }),
    },
  });
  t.after(() => surface.unmount());

  const data = makeDashboardData({
    credentials: {
      value: { ok: true, configured: true, appId: "cli_appA", secretHint: "1234", botName: "Bot 1" },
      error: null,
      refresh: async () => {},
    },
    f6: {
      value: makeRead({ operations: [] }),
      error: null,
      readId: 1,
      startedReadId: () => 1,
      refresh: async () => {},
    },
  });

  surface.render(surface.exports.Bindings, { data, colors, compact: false });
  surface.findButton(en.f6CreateChat).props.onPress();
  surface.rerender();

  data.credentials = {
    ...data.credentials,
    value: { ok: true, configured: true, appId: "cli_appB", secretHint: "5678", botName: "Bot 2" },
  };
  surface.rerender();
  await surface.flush();

  data.f6 = {
    ...data.f6,
    readId: 2,
    startedReadId: () => 2,
    value: makeRead({ identity: { verifiedAt: nowIso }, operations: [] }),
  };
  surface.rerender();
  await surface.flush();

  rejectCreate(new Error("transport failed"));
  await surface.flush();

  assert.ok(!surface.allTexts().includes(en.errPASEO_UNAVAILABLE));
  assert.equal(surface.findButton(en.f6CreateChat).props.disabled, false);
  assert.equal(surface.findButton(en.generate).props.disabled, false);
});

test("F6e-28 actions stay disabled until initial credentials arrive then accept current app response", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const initSurface = await createSurface();
  t.after(() => initSurface.unmount());

  const pendingCredsView = initSurface.exports.buildGroupCreationView({
    f6: makeRead({
      identity: { verifiedAt: verifiedIso },
      operations: [
        makeOp({
          state: "needs_reconciliation",
          currentApp: true,
          retryMode: "same_request",
          code: "F6_CREATE_UNCERTAIN",
        }),
      ],
    }),
    bindings: [],
    pairings: [],
    selectedAgentId: "agent-a",
    connected: true,
    credentialsLoaded: false,
    currentAppId: null,
    localChallenge: null,
    challengeExpired: false,
    busy: false,
    now: nowMs,
  });
  assert.equal(pendingCredsView.identity.generateButton.disabled, true);
  assert.equal(pendingCredsView.create.disabled, true);
  assert.equal(pendingCredsView.operations[0].retryAction?.disabled, true);
  assert.equal(pendingCredsView.operations[0].abandonDisabled, true);
  initSurface.unmount();

  let resolveCredentials;
  let f6Calls = 0;
  let holdNextF6 = false;
  let resolveNextF6;
  const surface = await createSurface({
    rpcHandlers: {
      status: () => ({ ok: true, state: "running", code: null, bindings: 0, pendingJobs: 0 }),
      "credentials.get": () => new Promise(resolve => { resolveCredentials = resolve; }),
      "agents.list": () => ({ ok: true, agents: [{ agentId: "agent-a", title: "Alpha Agent", cwd: null }], truncated: false }),
      "bindings.list": () => ({ ok: true, bindings: [], pairings: [] }),
      "f6.get": () => {
        f6Calls++;
        if (holdNextF6) {
          return new Promise(resolve => { resolveNextF6 = resolve; });
        }
        return { ok: true, ...makeRead({ identity: { verifiedAt: verifiedIso }, operations: [] }) };
      },
      "f6.create": () => ({
        ok: true,
        operation: makeOp({ agentId: "agent-a", state: "creating", currentApp: true }),
      }),
    },
  });
  t.after(() => surface.unmount());

  const colors = {
    foreground: "#111",
    foregroundMuted: "#666",
    surface1: "#fff",
    surface2: "#eee",
    border: "#ccc",
    accent: "#00f",
    accentForeground: "#fff",
    statusDanger: "#f00",
    statusWarning: "#fa0",
    statusSuccess: "#0a0",
    surface0: "#fff",
  };
  let dashboard;
  function Host() {
    dashboard = surface.exports.useDashboard();
    return {
      type: surface.exports.Bindings,
      key: null,
      props: { data: dashboard, colors, compact: false },
    };
  }
  const findF1Section = () =>
    surface.collectNodes().find(n => n.type === "View" && surface.findButton(en.generate, n));

  surface.render(Host, {});
  await surface.flush();

  // Initial credentials.get is still pending -> all F6 actions disabled
  assert.equal(surface.findButton(en.f6CreateChat).props.disabled, true);
  assert.equal(surface.findButton(en.f6IdentityVerifyAgain).props.disabled, true);

  resolveCredentials({ ok: true, configured: true, appId: "cli_appA", secretHint: "1234", botName: "Bot A" });
  await surface.flush();

  assert.equal(surface.findButton(en.f6CreateChat).props.disabled, false);
  assert.equal(surface.findButton(en.f6IdentityVerifyAgain).props.disabled, false);
  assert.equal(f6Calls, 1);

  // Hold post-action f6.get pending, then click f6CreateChat -> must accept current app creating result
  holdNextF6 = true;
  surface.findButton(en.f6CreateChat).props.onPress();
  await surface.flush();

  assert.ok(surface.allTexts().includes(en.f6Creating));
  assert.equal(surface.findButton(en.generate).props.disabled, true);
  assert.ok(surface.allTexts(findF1Section()).includes(en.errF6_ACTIVE));

  if (resolveNextF6) {
    resolveNextF6({
      ok: true,
      ...makeRead({
        identity: { verifiedAt: verifiedIso },
        operations: [makeOp({ agentId: "agent-a", state: "creating", currentApp: true })],
      }),
    });
    await surface.flush();
  }
});

test("C2-03 status list refreshes, confirms disable, retains other bot and shows failure", async () => {
  const bots = [
    { appId: "cli_One", name: "Alpha", status: "online", profile: "P", cwd: "/alpha", generation: "a" },
    { appId: "cli_Two", name: "Beta", status: "online", profile: "P", cwd: "/beta", generation: "b" },
    { appId: "cli_Three", name: "Gamma", status: "repair", profile: "P", cwd: "/gamma", generation: "c" },
  ];
  let reject = false;
  const surface = await createSurface({ rpcHandlers: {
    "bots.list": async () => ({ ok: true, bots: structuredClone(bots) }),
    "bots.disable": async ({ appId }) => {
      if (reject) return { ok: false, code: "STOPPED" };
      bots.find(row => row.appId === appId).status = "disabled";
      return { ok: true };
    },
  } });
  const colors = { foreground: "#111", foregroundMuted: "#666", surface1: "#fff", surface2: "#eee", border: "#ccc", accent: "#00f", accentForeground: "#fff", statusDanger: "#f00", statusWarning: "#fa0", statusSuccess: "#0a0", surface0: "#fff" };
  const props = { colors, compact: false };
  surface.render(surface.exports.BotStatusList, props);
  await surface.flush();
  assert.ok(surface.allTexts().includes("Alpha"));
  assert.ok(surface.allTexts().some(text => text.includes(en.botRepair)));
  surface.findButton(en.botRefresh).props.onPress(); await surface.flush();
  assert.equal(surface.rpcCalls.filter(call => call.name === "bots.list").length, 2);
  surface.findButton(en.botDisable).props.onPress(); await surface.flush();
  assert.equal(surface.rpcCalls.filter(call => call.name === "bots.disable").length, 0);
  const modal = surface.collectNodes().find(n => String(n.type) === "Modal");
  surface.findButton(en.botDisable, modal).props.onPress(); await surface.flush();
  assert.deepEqual(surface.rpcCalls.find(call => call.name === "bots.disable").input, { appId: "cli_One", generation: "a", confirmed: true });
  assert.ok(surface.allTexts().some(text => text.includes(en.botDisabled)));
  assert.ok(surface.allTexts().some(text => text.includes(en.botOnline)));
  assert.equal(surface.collectNodes().find(n => n.type === "SettingsRow" && n.props.label === "Alpha")?.props.hint, `${en.botDisabled} · P · /alpha`);
  assert.equal(surface.collectNodes().find(n => n.type === "SettingsRow" && n.props.label === "Beta")?.props.hint, `${en.botOnline} · P · /beta`);
  reject = true;
  surface.findButton(en.botDisable).props.onPress(); await surface.flush();
  surface.findButton(en.botDisable, surface.collectNodes().find(n => String(n.type) === "Modal")).props.onPress(); await surface.flush();
  assert.ok(surface.allTexts().includes(en.errSTOPPED));
  surface.unmount();
  surface.render(surface.exports.BotStatusList, props); await surface.flush();
  assert.ok(surface.allTexts().some(text => text.includes(en.botDisabled)));
  assert.equal(surface.collectNodes().find(n => n.type === "SettingsRow" && n.props.label === "Alpha")?.props.hint, `${en.botDisabled} · P · /alpha`);
  assert.equal(surface.collectNodes().find(n => n.type === "SettingsRow" && n.props.label === "Beta")?.props.hint, `${en.botOnline} · P · /beta`);
  surface.unmount();
});

test("C2-返工1-R1 overlapping refresh cannot erase a disable failure and next action replaces it", async () => {
  const bots = [{ appId: "cli_One", name: "Alpha", status: "online", profile: "P", cwd: "/alpha", generation: "a" }];
  let reads = 0, reject = true, failRead = false, resolveRefresh, resolveSecond;
  const delayed = new Promise(resolve => { resolveRefresh = resolve; });
  const secondAction = new Promise(resolve => { resolveSecond = resolve; });
  const surface = await createSurface({ rpcHandlers: {
    "bots.list": async () => { if (++reads === 2) await delayed; return failRead ? { ok: false, code: "PASEO_UNAVAILABLE" } : { ok: true, bots: structuredClone(bots) }; },
    "bots.disable": async () => { if (reject) return { ok: false, code: "STOPPED" }; await secondAction; return { ok: true }; },
  } });
  const colors = { foreground: "#111", foregroundMuted: "#666", surface1: "#fff", surface2: "#eee", border: "#ccc", accent: "#00f", accentForeground: "#fff", statusDanger: "#f00", statusWarning: "#fa0", statusSuccess: "#0a0", surface0: "#fff" };
  try {
    surface.render(surface.exports.BotStatusList, { colors, compact: false }); await surface.flush();
    surface.findButton(en.botRefresh).props.onPress(); await surface.flush(); assert.equal(reads, 2);
    surface.findButton(en.botDisable).props.onPress(); await surface.flush();
    surface.findButton(en.botDisable, surface.collectNodes().find(n => String(n.type) === "Modal")).props.onPress(); await surface.flush();
    assert.ok(surface.allTexts().includes(en.errSTOPPED), "failure displayed before list settles");
    resolveRefresh(); await surface.flush(); assert.equal(reads, 3);
    assert.ok(surface.allTexts().includes(en.errSTOPPED), "failure remains after queued list succeeds");
    surface.findButton(en.botRefresh).props.onPress(); await surface.flush();
    assert.ok(surface.allTexts().includes(en.errSTOPPED), "manual refresh also retains action failure");
    failRead = true; surface.findButton(en.botRefresh).props.onPress(); await surface.flush();
    assert.ok(surface.allTexts().includes(en.errSTOPPED), "failed read retains action failure");
    assert.ok(surface.allTexts().includes(en.errPASEO_UNAVAILABLE), "read failure is separately shown");
    failRead = false; surface.findButton(en.botRefresh).props.onPress(); await surface.flush();
    assert.ok(surface.allTexts().includes(en.errSTOPPED));
    assert.ok(!surface.allTexts().includes(en.errPASEO_UNAVAILABLE), "successful read clears only read error");
    reject = false;
    surface.findButton(en.botDisable).props.onPress(); await surface.flush();
    surface.findButton(en.botDisable, surface.collectNodes().find(n => String(n.type) === "Modal")).props.onPress(); await surface.flush();
    assert.ok(surface.allTexts().includes(en.errSTOPPED), "previous failure stays while next action is pending");
    resolveSecond(); await surface.flush();
    assert.ok(!surface.allTexts().includes(en.errSTOPPED), "next successful disable clears action failure");
  } finally { resolveRefresh(); resolveSecond(); surface.unmount(); }
});

test('C4-14 settings confirmation shows task count and submits its snapshot', async () => {
  const row = { appId:'cli_One', name:'Alpha', status:'online', profile:'P', cwd:'/alpha', generation:'gen', inFlightCount:3, inFlightGeneration:'tasks-hash' };
  const surface = await createSurface({rpcHandlers:{'bots.list':async()=>({ok:true,bots:[row]}),'bots.disable':async()=>({ok:true})}});
  const colors = { foreground:'#111', foregroundMuted:'#666', surface1:'#fff', surface2:'#eee', border:'#ccc', accent:'#00f', accentForeground:'#fff', statusDanger:'#f00', statusWarning:'#fa0', statusSuccess:'#0a0', surface0:'#fff' };
  try {
    surface.render(surface.exports.BotStatusList,{colors,compact:false}); await surface.flush();
    surface.findButton(en.botDisable).props.onPress(); await surface.flush();
    assert.ok(surface.allTexts().some(text=>text.includes('3') && text.includes('tasks in progress')));
    assert.equal(surface.rpcCalls.filter(call=>call.name==='bots.disable').length,0);
    surface.findButton(en.botDisable,surface.collectNodes().find(n=>String(n.type)==='Modal')).props.onPress(); await surface.flush();
    assert.deepEqual(surface.rpcCalls.find(call=>call.name==='bots.disable').input,{appId:'cli_One',generation:'gen',confirmed:true,inFlightGeneration:'tasks-hash'});
  } finally { surface.unmount(); }
});

test("M5b-F6-06 settings select a role and call its own identity and creation APIs", async () => {
  const rows=[{appId:"cli_One",name:"Alpha",status:"online",profile:"P",cwd:"/alpha",generation:"a"},
    {appId:"cli_Two",name:"Beta",status:"online",profile:"P",cwd:"/beta",generation:"b"}];
  const challengeId="30000000-0000-4000-8000-000000000001", codeText="F6-ID 0123456789abcdef01234567";
  let challenged=false;
  const surface=await createSurface({rpcHandlers:{
    "bots.list":async()=>({ok:true,bots:rows}),
    "f6.get":async({appId})=>({ok:true,agentId:appId==="cli_Two"?"agent-b":"agent-a",identity:{verifiedAt:verifiedIso},
      challenge:challenged?{id:challengeId,expiresAt:futureIso}:null,operations:[]}),
    "f6.identity.start":async()=>{challenged=true;return {ok:true,challengeId,codeText,expiresAt:futureIso};},
    "f6.create":async({agentId})=>({ok:true,operation:makeOp({agentId})}),
  }});
  const colors={foreground:"#111",foregroundMuted:"#666",surface1:"#fff",surface2:"#eee",border:"#ccc",accent:"#00f",accentForeground:"#fff",statusDanger:"#f00",statusWarning:"#fa0",statusSuccess:"#0a0",surface0:"#fff"};
  try {
    surface.render(surface.exports.BotStatusList,{colors,compact:false});await surface.flush();
    const beta=surface.collectNodes().find(n=>n.type==="SettingsRow" && n.props.label==="Beta");
    surface.findButton(en.f6CreateChat,beta).props.onPress();await surface.flush();
    assert.deepEqual(surface.rpcCalls.filter(call=>call.name==="f6.get").map(call=>call.input),[{appId:"cli_Two"}]);
    surface.findButton(en.f6IdentityGenerate).props.onPress();await surface.flush();
    assert.ok(surface.allTexts().includes(codeText));
    assert.deepEqual(surface.rpcCalls.find(call=>call.name==="f6.identity.start").input,{appId:"cli_Two"});
    const buttons=surface.collectNodes().filter(n=>n.props?.accessibilityLabel===en.f6CreateChat && typeof n.props.onPress==="function");
    buttons.at(-1).props.onPress();await surface.flush();
    assert.deepEqual(surface.rpcCalls.find(call=>call.name==="f6.create").input,{appId:"cli_Two",agentId:"agent-b",previousOperationId:null});
  } finally {surface.unmount();}
});

test("M5b-R1-05 settings show pin configuration only for the selected affected app", async () => {
  const rows=[{appId:"cli_One",name:"Alpha",status:"online",profile:"P",cwd:"/alpha",generation:"a"},
    {appId:"cli_Two",name:"Beta",status:"online",profile:"P",cwd:"/beta",generation:"b"}];
  const surface=await createSurface({rpcHandlers:{
    "bots.list":async()=>({ok:true,bots:rows}),
    "f6.get":async({appId})=>({ok:true,agentId:"agent",identity:{verifiedAt:verifiedIso},challenge:null,operations:[],pinNeedsConfiguration:appId==="cli_One"}),
  }});
  const colors={foreground:"#111",foregroundMuted:"#666",surface1:"#fff",surface2:"#eee",border:"#ccc",accent:"#00f",accentForeground:"#fff",statusDanger:"#f00",statusWarning:"#fa0",statusSuccess:"#0a0",surface0:"#fff"};
  try {
    surface.render(surface.exports.BotStatusList,{colors,compact:false});await surface.flush();
    const alpha=surface.collectNodes().find(n=>n.type==="SettingsRow" && n.props.label==="Alpha");
    surface.findButton(en.f6CreateChat,alpha).props.onPress();await surface.flush();
    assert.ok(surface.allTexts().includes(en.g4PinNeedsConfiguration));
    const beta=surface.collectNodes().find(n=>n.type==="SettingsRow" && n.props.label==="Beta");
    surface.findButton(en.f6CreateChat,beta).props.onPress();await surface.flush();
    assert.ok(!surface.allTexts().includes(en.g4PinNeedsConfiguration));
  } finally {surface.unmount();}
});
