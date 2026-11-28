import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  G_CARD_REGISTRY_FILE,
  GCardRegistryV1Schema,
  GCardTemplateV1Schema,
} from "../../../shared/g-cards.ts";
import { renderExtensionCard } from "../../../server/core/extension-card.ts";
import { renderGCard } from "../../../server/core/extension-view.ts";
import { loadGCardRegistry } from "../../../server/extensions/registry.ts";
import { loadRegistry } from "../../../server/f7/registry.ts";
import type { CardTemplateRegistryV1 } from "../../../shared/f7-cards.ts";
import { emptyState, PluginStateSchema } from "../../../shared/state.ts";
import { declaration, appId, binding, roadmapTemplate } from "./fixtures.ts";

const f7Registry: CardTemplateRegistryV1 = {
  version: 1,
  cards: [{
    id: "news.daily", appId, title: "Synthetic daily",
    binding: { agentId: binding.agentId, chatId: binding.chatId, boundAt: binding.boundAt },
    sections: [
      { key: "summary", label: "Summary", maxItems: 1 },
      { key: "highlights", label: "Highlights", maxItems: 3 },
    ],
  }],
};

async function root(t: test.TestContext) {
  const home = await mkdtemp(join(tmpdir(), "feishu-g4-registry-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const directory = join(home, "plugin-data", "feishu-bots");
  await mkdir(join(directory, "extensions"), { recursive: true });
  return directory;
}

test("G4-01 loads only its own registry so F7 v1 stays unchanged", async t => {
  const directory = await root(t);
  await writeFile(join(directory, "extensions", "cards.v1.json"), JSON.stringify(f7Registry), "utf8");
  await writeFile(join(directory, "extensions", G_CARD_REGISTRY_FILE), JSON.stringify(declaration), "utf8");
  const f7 = await loadRegistry(directory);
  const g4 = await loadGCardRegistry(directory);
  assert.deepEqual(f7.cards.map(card => card.id), ["news.daily"]);
  assert.deepEqual(g4.cards.map(card => card.id), ["coding.roadmap", "coding.plan", "coding.task"]);

  const input = {
    cardId: "news.daily", requestId: "10000000-0000-4000-8000-000000000001",
    sections: [{ key: "summary", items: ["today"] }, { key: "highlights", items: ["one item"] }],
  };
  assert.deepEqual(renderExtensionCard(f7Registry.cards[0], input), {
    ok: true,
    card: {
      schema: "2.0",
      header: { title: { tag: "plain_text", content: "Synthetic daily" }, template: "wathet" },
      body: { elements: [
        { tag: "div", text: { tag: "plain_text", content: "Summary", text_size: "notation", text_color: "grey" } }, { tag: "div", text: { tag: "plain_text", content: "• today" } },
        { tag: "div", text: { tag: "plain_text", content: "Highlights", text_size: "notation", text_color: "grey" } }, { tag: "div", text: { tag: "plain_text", content: "• one item" } },
      ] },
    },
  });
});

test("G4-01 the G4 loader ignores the F7 registry and vice versa", async t => {
  const directory = await root(t);
  await writeFile(join(directory, "extensions", "cards.v1.json"), JSON.stringify(declaration), "utf8");
  await writeFile(join(directory, "extensions", G_CARD_REGISTRY_FILE), JSON.stringify(f7Registry), "utf8");
  assert.deepEqual((await loadRegistry(directory)).cards, []);
  assert.deepEqual((await loadGCardRegistry(directory)).cards, []);
});

test("G4-02 accepts the versioned total, detail and task templates", () => {
  const parsed = GCardRegistryV1Schema.safeParse(declaration);
  assert.ok(parsed.success);
  assert.equal(parsed.data.cards.length, 3);
  assert.deepEqual(parsed.data.cards.map(card => [card.id, card.instance.view]), [
    ["coding.roadmap", "overview"],
    ["coding.plan", "detail"],
    ["coding.task", "task"],
  ]);
});

test("G4-02 rejects wrong versions, unknown fields, duplicates and dangling view references", () => {
  const base = structuredClone(declaration);
  const cases: [string, (value: any) => void][] = [
    ["version", value => { value.version = 2; }],
    ["unknown field", value => { value.cards[0].extra = true; }],
    ["unknown view field", value => { value.cards[0].views[0].extra = true; }],
    ["duplicate template", value => { value.cards[1].id = value.cards[0].id; }],
    ["duplicate view", value => { value.cards[0].views[1].key = value.cards[0].views[0].key; }],
    ["duplicate section", value => { value.cards[0].views[0].sections[1].key = value.cards[0].views[0].sections[0].key; }],
    ["duplicate command", value => { value.cards[0].commands[1].alias = value.cards[0].commands[0].alias; }],
    ["duplicate action", value => { value.cards[0].actions.push({ ...value.cards[0].actions[0] }); }],
    ["unknown command view", value => { value.cards[0].commands[0].view = "missing"; }],
    ["unknown action view", value => { value.cards[0].actions[0].view = "missing"; }],
    ["unknown instance view", value => { value.cards[0].instance.view = "missing"; }],
    ["action kind", value => { value.cards[0].actions[0].kind = "pin"; }],
    ["button flag", value => { value.cards[0].views[0].buttons = "yes"; }],
    ["label line break", value => { value.cards[0].views[0].sections[0].label = "two\nlines"; }],
    ["template id", value => { value.cards[0].id = "Coding.Roadmap"; }],
    ["app id", value => { value.cards[0].appId = "nope"; }],
  ];
  for (const [label, mutate] of cases) {
    const value = structuredClone(base);
    mutate(value);
    assert.equal(GCardRegistryV1Schema.safeParse(value).success, false, label);
  }
  const tooMany = { version: 1, cards: Array.from({ length: 33 }, (_, index) => ({ ...structuredClone(base.cards[0]), id: `card.${index}` })) };
  assert.equal(GCardRegistryV1Schema.safeParse(tooMany).success, false, "template limit");
  assert.equal(GCardTemplateV1Schema.safeParse({ ...base.cards[0], binding: { agentId: "a", chatId: "c" } }).success, false, "binding shape");
});

test("G4-02 loads at most 64 KiB and reports one sanitized diagnostic on bad input", async t => {
  const directory = await root(t);
  const path = join(directory, "extensions", G_CARD_REGISTRY_FILE);
  const json = JSON.stringify(declaration);
  const padded = json + " ".repeat(65_536 - Buffer.byteLength(json));
  await writeFile(path, padded, "utf8");
  const warn = t.mock.method(console, "warn", () => {});
  assert.equal((await loadGCardRegistry(directory)).cards.length, 3);
  assert.equal(warn.mock.calls.length, 0);

  await writeFile(path, padded + " ", "utf8");
  assert.deepEqual((await loadGCardRegistry(directory)).cards, []);
  assert.equal(warn.mock.calls.length, 1);
  assert.equal(warn.mock.calls[0].arguments[2]?.operation, "loadGCardRegistry");

  await writeFile(path, "{broken", "utf8");
  assert.deepEqual((await loadGCardRegistry(directory)).cards, []);
  assert.equal(warn.mock.calls.length, 2);
});

test("G4-02 an older state without G4 fields still loads and new states start empty", () => {
  const legacy = { version: 1, bindings: [], seen: ["event"], jobs: [] };
  const parsed = PluginStateSchema.parse(legacy);
  assert.equal(parsed.gCardInstances, undefined);
  assert.equal(parsed.gCardData, undefined);
  assert.equal(parsed.gCardPins, undefined);
  assert.equal(parsed.gCardSends, undefined);
  const fresh = emptyState();
  assert.deepEqual(fresh.gCardInstances, []);
  assert.deepEqual(fresh.gCardData, []);
  assert.deepEqual(fresh.gCardPins, []);
  assert.deepEqual(fresh.gCardSends, []);
});

test("G4-02 renders declared labels and bound callback values", () => {
  const target = { templateId: roadmapTemplate.id, instanceKey: "roadmap", viewKey: "overview", version: 7, token: "a".repeat(32) };
  const rendered = renderGCard(roadmapTemplate, roadmapTemplate.views[0], [
    { key: "goal", items: ["Ship the synthetic card"] },
    { key: "progress", items: ["Parsed", "Rendered"] },
  ], target);
  assert.ok(rendered.ok);
  const card = rendered.card as any;
  assert.equal(card.header.title.content, "Synthetic roadmap overview");
  assert.equal(card.body.elements[0].text.content, "Goal");
  assert.equal(card.body.elements[1].text.content, "• Ship the synthetic card");
  const value = card.body.elements[4].columns[0].elements[0].behaviors[0].value;
  assert.deepEqual(value, {
    gc: 1, t: "coding.roadmap", k: "roadmap", v: 7, r: "overview", a: "detail", x: "a".repeat(32),
  });
  assert.equal(card.body.elements[4].columns[0].elements[0].text.content, "Details");
});

test("G4-02 rejects undeclared, oversized and malformed view data", () => {
  const view = roadmapTemplate.views[0];
  const target = { templateId: roadmapTemplate.id, instanceKey: "roadmap", viewKey: "overview", version: 1, token: "b".repeat(32) };
  assert.equal(renderGCard(roadmapTemplate, view, [
    { key: "goal", items: ["ok"] },
  ], target).ok, false);
  assert.equal(renderGCard(roadmapTemplate, view, [
    { key: "goal", items: ["ok"] },
    { key: "progress", items: ["1", "2", "3", "4"] },
  ], target).ok, false);
  assert.equal(renderGCard(roadmapTemplate, view, [
    { key: "goal", items: ["ok"] },
    { key: "other", items: ["x"] },
  ], target).ok, false);
  assert.equal(renderGCard(roadmapTemplate, view, [
    { key: "goal", items: ["ok"] },
    { key: "progress", items: ["x".repeat(501)] },
  ], target).ok, false);
  const forged = JSON.parse(JSON.stringify(roadmapTemplate));
  forged.views[0].sections[0].label = "Forged";
  assert.equal(renderGCard(forged, view, [
    { key: "goal", items: ["ok"] },
    { key: "progress", items: ["x"] },
  ], target).ok, false);

  const wide = structuredClone(roadmapTemplate);
  wide.id = "coding.wide";
  wide.views = [{
    key: "overview", title: "Wide", buttons: false,
    sections: Array.from({ length: 5 }, (_, index) => ({ key: `s${index}`, label: `S${index}`, maxItems: 5 })),
  }];
  wide.instance = { key: "wide", view: "overview" };
  wide.commands = [];
  wide.actions = [];
  const sections = Array.from({ length: 5 }, (_, index) => ({
    key: `s${index}`,
    items: Array.from({ length: 5 }, () => "z".repeat(500)),
  }));
  assert.equal(renderGCard(wide as never, wide.views[0] as never, sections, null).ok, false);
});
