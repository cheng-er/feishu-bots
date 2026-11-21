import assert from "node:assert/strict";
import { preferences, type Locale } from "../../shared/settings.ts";
import type { PreferenceSource } from "../../server/settings/preferences.ts";

type State = Awaited<ReturnType<PreferenceSource["read"]>>;
export class FakeSettings {
  state: State;
  readError?: Error;
  readGate?: Promise<State>;
  listeners = new Set<(state: State) => void>();
  constructor(locale: Locale = "en") {
    this.state = { status: "ready", revision: "1", values: { locale } };
  }
  registerSettings = (definition: typeof preferences): PreferenceSource => {
    assert.equal(definition.id, preferences.id);
    assert.equal(definition.scope, "host");
    return {
      read: async () => {
        if (this.readError) throw this.readError;
        return this.readGate ?? this.state;
      },
      subscribe: listener => {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
      },
    };
  };
  change(state: State) {
    this.state = state;
    for (const listener of this.listeners) listener(state);
  }
}
