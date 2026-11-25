import { createAgentPort, type AgentPort } from "../../../server/paseo/agents.ts";
import type { TimerClock } from "../../../server/paseo/deadline.ts";
import { FakePaseo } from "../../fakes/fake-paseo.ts";

// FakePaseo predates G3 and only implements the text job path. This subclass adds the
// transfer operation through the real AgentPort implementation, so the vertical test
// exercises the actual Paseo call shape against the fake timeline.
export class TransferPaseo extends FakePaseo {
  readonly inner: AgentPort;

  constructor(clock?: TimerClock) {
    super(clock);
    this.inner = createAgentPort({
      api: this.api,
      receiptsSupported: () => this.receipts,
    }, { clock });
  }

  transfer(agentId: string, text: string, requestKey: string, sourceAgentId: string, signal?: AbortSignal) {
    return this.inner.transfer!(agentId, text, requestKey, sourceAgentId, signal);
  }
}
