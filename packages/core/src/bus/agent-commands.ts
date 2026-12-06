import type { Clock } from "./clock.js";
import type { BusCommands } from "./command-draft.js";
import { BusError } from "./signals.js";
import type { AgentRecord } from "./views.js";

/** Agent registry facts use the same durable command boundary as task commands. */
export class AgentCommands {
  constructor(
    private readonly commands: BusCommands,
    private readonly clock: Clock,
  ) {}

  register(input: { id: string; caste: string }): void {
    const draft = this.commands.draft("agent.register");
    if (draft.read("agent", input.id))
      throw new BusError("invalidTaskState", "Agent already registered");
    draft.add({
      kind: "agent.register",
      agent: {
        id: input.id,
        caste: input.caste,
        status: "idle",
        heartbeatAt: draft.sample(this.clock.now()),
      },
    });
    draft.emit({
      kind: "agent/registered",
      emittedAt: this.clock.now(),
      agentId: input.id,
      note: input.caste,
    });
    this.commands.commit(draft);
  }

  setStatus(agentId: string, status: AgentRecord["status"], currentTaskId?: string): void {
    const draft = this.commands.draft("agent.patch");
    const agent = draft.read("agent", agentId);
    if (agent?.kind !== "agent")
      throw new BusError("invalidTaskState", `Unknown agent '${agentId}'`);
    draft.add({
      kind: "agent.patch",
      id: agentId,
      set: {
        status,
        ...(currentTaskId !== undefined ? { currentTaskId } : {}),
        heartbeatAt: draft.sample(this.clock.now()),
      },
      ...(currentTaskId === undefined ? { clear: ["currentTaskId"] } : {}),
    });
    draft.emit({
      kind: "agent/statusChanged",
      emittedAt: this.clock.now(),
      agentId,
      note: status,
    });
    this.commands.commit(draft);
  }
}
