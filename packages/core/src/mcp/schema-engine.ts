/** Imported only by the fixed schema Worker. Each schema gets an independent Ajv resource scope. */
import { createHash } from "node:crypto";
import { Ajv } from "ajv";
import { Ajv2019 } from "ajv/dist/2019.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ErrorObject, Options, ValidateFunction } from "ajv";
import { assertMcpSchemaTask } from "./schema-boundary.js";
import type { McpSchemaTask, McpSchemaReply } from "./schema-boundary.js";

const OPTIONS: Options = {
  strict: false,
  strictNumbers: true,
  ownProperties: true,
  validateFormats: false,
  validateSchema: true,
  meta: true,
  allErrors: false,
  verbose: false,
  $data: false,
  coerceTypes: false,
  useDefaults: false,
  removeAdditional: false,
  logger: false,
  inlineRefs: false,
  loopRequired: 32,
  loopEnum: 32,
  code: { optimize: 1 },
};
interface CachedValidator {
  readonly validate: ValidateFunction;
  readonly bytes: number;
}

function diagnostic(errors: ErrorObject[] | null | undefined): string {
  const error = errors?.[0];
  if (!error) return "MCP schema validation failed";
  const keyword = error.keyword.replace(/[^A-Za-z0-9_-]/g, "?").slice(0, 64);
  // Paths are bounded structural coordinates, never validation values or generated source.
  const path = (value: string): string => value.replace(/[\x00-\x1f\x7f]/g, "?").slice(0, 160);
  return `MCP schema ${keyword} at ${path(error.instancePath)} (${path(error.schemaPath)})`;
}

export class McpSchemaEngine {
  readonly #cache = new Map<string, CachedValidator>();
  #bytes = 0;
  #compile(scope: string, schema: Record<string, unknown>): ValidateFunction {
    const source = JSON.stringify(schema);
    const key = createHash("sha256").update(scope).update("\0").update(source).digest("hex");
    const cached = this.#cache.get(key);
    if (cached) {
      this.#cache.delete(key);
      this.#cache.set(key, cached);
      return cached.validate;
    }
    const dialect =
      typeof schema.$schema === "string" ? schema.$schema.replace(/#$/, "") : schema.$schema;
    const ajv =
      dialect === undefined || dialect === "https://json-schema.org/draft/2020-12/schema"
        ? new Ajv2020(OPTIONS)
        : dialect === "https://json-schema.org/draft/2019-09/schema"
          ? new Ajv2019(OPTIONS)
          : dialect === "http://json-schema.org/draft-07/schema"
            ? new Ajv(OPTIONS)
            : undefined;
    if (!ajv)
      throw new Error("MCP schema dialect is unsupported; use 2020-12, 2019-09 or draft-07");
    if (schema.$async === true) throw new Error("MCP asynchronous schema is unsupported");
    if (ajv.validateSchema(schema) !== true) throw new Error(diagnostic(ajv.errors));
    let validate: ValidateFunction;
    try {
      // Synchronous compile resolves only resources already in this schema and fixed Ajv meta.
      validate = ajv.compile(schema);
    } catch {
      throw new Error(
        "MCP schema cannot compile; check local references and standard keyword shapes",
      );
    }
    if ("$async" in validate && validate.$async === true)
      throw new Error("MCP asynchronous schema is unsupported");
    const bytes = Buffer.byteLength(source);
    while (this.#cache.size >= 64 || this.#bytes + bytes > 4 * 1024 * 1024) {
      const first = this.#cache.keys().next().value as string | undefined;
      if (first === undefined) break;
      this.#bytes -= this.#cache.get(first)!.bytes;
      this.#cache.delete(first);
    }
    this.#cache.set(key, { validate, bytes });
    this.#bytes += bytes;
    return validate;
  }
  execute(task: McpSchemaTask): McpSchemaReply {
    assertMcpSchemaTask(task);
    if (task.kind === "prepare") {
      return {
        kind: "prepare",
        decisions: task.tools.map((tool) => {
          try {
            this.#compile(task.scope, tool.inputSchema);
            if (tool.outputSchema !== undefined) this.#compile(task.scope, tool.outputSchema);
            return { name: tool.name, accepted: true };
          } catch (error) {
            return {
              name: tool.name,
              accepted: false,
              reason:
                error instanceof Error ? error.message.slice(0, 512) : "MCP schema cannot compile",
            };
          }
        }),
      };
    }
    const validate = this.#compile(task.scope, task.schema);
    const valid = validate(task.value);
    if (typeof valid !== "boolean") throw new Error("MCP asynchronous validation is unsupported");
    return { kind: "validate", valid, ...(valid ? {} : { reason: diagnostic(validate.errors) }) };
  }
}
