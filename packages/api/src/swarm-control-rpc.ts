import type { QueenAnt } from "@codant/core/ant";
import { swarmInterruptParamsSchema, swarmMessageParamsSchema } from "./protocol.js";

/** Existing two Queen controls, extracted unchanged to keep the connection below its size limit. */
export class SwarmControlRequests {
  constructor(
    private readonly host: {
      queen: QueenAnt | undefined;
      run(operation: () => Promise<void>, onFailure: (error: unknown) => void): void;
      send(value: unknown): boolean;
      fail(id: string, code: number, message: string): void;
      failOperation(id: string, error: unknown): void;
    },
  ) {}
  handle(id: string, method: string, params: unknown): boolean {
    const h = this.host;
    if (method === "swarm/interrupt") {
      const parsed = swarmInterruptParamsSchema.safeParse(params);
      if (!parsed.success) h.fail(id, -32602, "Invalid params");
      else {
        const queen = h.queen;
        if (queen === undefined) h.fail(id, -32601, "Queen not available");
        else
          h.run(
            async () => {
              const interrupted =
                parsed.data.antId !== undefined
                  ? (await queen.interrupt(parsed.data.antId, parsed.data.urgency)) !== undefined
                    ? 1
                    : 0
                  : await queen.interruptAll(parsed.data.urgency);
              h.send({ jsonrpc: "2.0", id, result: { interrupted } });
            },
            (error) => h.failOperation(id, error),
          );
      }
    } else if (method === "swarm/message") {
      const parsed = swarmMessageParamsSchema.safeParse(params);
      if (!parsed.success) h.fail(id, -32602, "Invalid params");
      else {
        const queen = h.queen;
        if (queen === undefined) h.fail(id, -32601, "Queen not available");
        else
          h.run(
            async () => {
              queen.sendMessage(parsed.data.antId, parsed.data.content, "trigger");
              h.send({ jsonrpc: "2.0", id, result: { ok: true } });
            },
            (error) => h.failOperation(id, error),
          );
      }
    } else return false;
    return true;
  }
}
