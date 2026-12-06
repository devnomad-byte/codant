import { mkdir, readFile, writeFile } from "node:fs/promises";

import { z } from "zod";

import { protocolSchemas } from "./protocol.js";

const output = new URL("../schema/protocol.json", import.meta.url);
// These new DTOs only normalize absent JS undefined keys; their JSON input/output shape is equal.
// Reuse their original runtime transform without asking JSON Schema to encode a JS transform.
const sessionModelJsonNormalization = new Set([
  "sessionModelQueryResponse",
  "sessionModelSelectResponse",
  "sessionModelTargetResponse",
  "sessionModelChangedNotification",
]);
const content =
  JSON.stringify(
    Object.fromEntries(
      Object.entries(protocolSchemas).map(([name, schema]) => [
        name,
        z.toJSONSchema(schema, {
          io:
            name.endsWith("Params") || sessionModelJsonNormalization.has(name) ? "input" : "output",
        }),
      ]),
    ),
    null,
    2,
  ) + "\n";

if (process.argv.includes("--check")) {
  if ((await readFile(output, "utf8")) !== content) {
    throw new Error("Protocol schema drift; run pnpm -r gen");
  }
} else {
  await mkdir(new URL("../schema/", import.meta.url), { recursive: true });
  await writeFile(output, content);
}
