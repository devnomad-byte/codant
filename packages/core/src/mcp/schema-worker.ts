/** Fixed data-only computation entry; no business transport, user module or main-thread fallback. */
import { parentPort, workerData } from "node:worker_threads";
import { McpSchemaEngine } from "./schema-engine.js";
import { assertBoundedJson, protocolRecord } from "./protocol.js";
import { assertMcpSchemaTask } from "./schema-boundary.js";
import type { McpSchemaTask } from "./schema-boundary.js";

if (!parentPort || !protocolRecord(workerData) || !Number.isSafeInteger(workerData.epoch))
  throw new Error("MCP schema worker identity is invalid");
const port = parentPort,
  epoch = workerData.epoch,
  engine = new McpSchemaEngine();
port.on("message", (message: unknown) => {
  assertBoundedJson(message, 4 * 1024 * 1024 + 4096, 40, 65_536);
  if (
    !protocolRecord(message) ||
    message.epoch !== epoch ||
    !Number.isSafeInteger(message.id) ||
    !protocolRecord(message.task)
  )
    throw new Error("MCP schema worker job identity is invalid");
  const task = message.task as unknown as McpSchemaTask;
  assertMcpSchemaTask(task);
  try {
    port.postMessage({ epoch, id: message.id, reply: engine.execute(task) });
  } catch {
    // Exceptions may contain schema, parameters or Ajv generated source; never send those.
    port.postMessage({
      epoch,
      id: message.id,
      failure: "MCP schema evaluation failed; check schema and bounded data",
    });
  }
});
