import { z } from "zod";

import { BUS_EVENT_KINDS } from "./events.js";
import type { BusEvent } from "./events.js";
import { BUS_ERROR_CODES, PHEROMONE_TYPES } from "./signals.js";
import { TASK_STATUSES } from "./task.js";

const id = z.string().min(1);
const envelope = z.strictObject({
  kind: z.enum(BUS_EVENT_KINDS),
  emittedAt: z.int().min(0),
  taskId: id.exactOptional(),
  rootTaskId: id.exactOptional(),
  agentId: id.exactOptional(),
  status: z.enum(TASK_STATUSES).exactOptional(),
  generation: z.int().min(1).exactOptional(),
  signalId: id.exactOptional(),
  signalType: z.enum(PHEROMONE_TYPES).exactOptional(),
  // Rejected deposits retain finite attempted amounts, including zero and fractions.
  amount: z.number().exactOptional(),
  note: z.string().exactOptional(),
  reason: z.enum(BUS_ERROR_CODES).exactOptional(),
  message: z.string().exactOptional(),
});
const event = envelope.extend({ seq: z.int().min(1) });

export function parseAuditEnvelope(value: unknown): Omit<BusEvent, "seq"> {
  return envelope.parse(value);
}

export function parseAuditEvent(value: unknown): BusEvent {
  return event.parse(value);
}
