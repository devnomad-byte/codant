import { assertBoundedJson } from "./protocol.js";
import { MCP_SECRET_KEY } from "./user-config.js";

export interface McpRedactionReceipt {
  readonly rules: "known-credentials-and-sensitive-fields-v1";
  readonly fields: number;
  readonly values: number;
}
export interface McpProjection {
  readonly diagnosticsSafe: boolean;
  /** Internal upper-bound accounting; never contains credential values. */
  readonly retainedBytes: number;
  containsKnown(value: unknown): boolean;
  /** Detect known values in output, including up to two layers of JSON string escapes. */
  containsKnownOutput(value: string): boolean;
  text(value: string): string;
  json(value: unknown): { readonly value: unknown; readonly redaction: McpRedactionReceipt };
  jsonInspection(
    value: unknown,
    context: "configuration" | "definition" | "server",
  ): { readonly value: unknown; readonly redaction: McpRedactionReceipt };
}

/** Fixed original-connection values stay in this private closure, never in public metadata. */
export function createMcpProjection(values: readonly string[] = []): McpProjection {
  const secrets = [...new Set(values.filter((value) => value.length > 0))].sort(
    (a, b) => b.length - a.length,
  );
  if (secrets.length > 128 || secrets.some((value) => Buffer.byteLength(value) > 64 * 1024))
    throw new Error("MCP credential projection exceeds bounds");
  const replace = (input: string, count: { values: number }): string => {
    const offsets = secrets.map((secret) => input.indexOf(secret)),
      pieces: string[] = [];
    let cursor = 0,
      bytes = 0;
    while (true) {
      let next = -1;
      for (let i = 0; i < offsets.length; i++)
        if (offsets[i]! >= 0 && (next < 0 || offsets[i]! < offsets[next]!)) next = i;
      if (next < 0) break;
      const offset = offsets[next]!,
        part = input.slice(cursor, offset) + "[redacted]";
      bytes += Buffer.byteLength(part);
      if (bytes > 16 * 1024 * 1024) throw new Error("MCP credential projection exceeds 16 MiB");
      pieces.push(part);
      count.values++;
      cursor = offset + secrets[next]!.length;
      for (let i = 0; i < offsets.length; i++)
        if (offsets[i]! >= 0 && offsets[i]! < cursor)
          offsets[i] = input.indexOf(secrets[i]!, cursor);
    }
    pieces.push(input.slice(cursor));
    const result = pieces.join("");
    if (Buffer.byteLength(result) > 16 * 1024 * 1024)
      throw new Error("MCP credential projection exceeds 16 MiB");
    return result;
  };
  const containsKnown = (value: unknown): boolean => {
    assertBoundedJson(value, 16 * 1024 * 1024, 64, 65_536);
    const contains = (item: unknown): boolean =>
      typeof item === "string"
        ? secrets.some((secret) => item.includes(secret))
        : Array.isArray(item)
          ? item.some(contains)
          : item !== null && typeof item === "object"
            ? Object.entries(item).some(([key, child]) => contains(key) || contains(child))
            : false;
    return contains(value);
  };
  const projectJson = (value: unknown, context?: "configuration" | "definition" | "server") => {
    assertBoundedJson(value, 16 * 1024 * 1024, 64, 65_536);
    const count = { fields: 0, values: 0 };
    const walk = (
      item: unknown,
      mode: "ordinary" | "schema" | "schemaMap" | "reference" = "ordinary",
      root = false,
    ): unknown => {
      if (typeof item === "string") return replace(item, count);
      if (Array.isArray(item)) return Object.freeze(item.map((child) => walk(child, mode)));
      if (typeof item !== "object" || item === null) return item;
      const output: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      for (const [key, child] of Object.entries(item)) {
        const safeKey = replace(key, count);
        if (Object.hasOwn(output, safeKey))
          throw new Error("MCP redacted keys collide; original evidence retained");
        let childMode = mode;
        if (root && context === "definition" && ["inputSchema", "outputSchema"].includes(key))
          childMode = "schema";
        else if (root && context === "configuration" && key === "env_http_headers")
          childMode = "reference";
        else if (mode === "schemaMap") childMode = "schema";
        else if (
          mode === "schema" &&
          [
            "properties",
            "patternProperties",
            "$defs",
            "definitions",
            "dependentSchemas",
            "dependentRequired",
            "dependencies",
          ].includes(key)
        )
          childMode = "schemaMap";
        else if (mode === "schema" && ["default", "examples", "const", "enum"].includes(key))
          childMode = "ordinary";
        if (mode !== "schemaMap" && mode !== "reference" && MCP_SECRET_KEY.test(key)) {
          output[safeKey] = "[redacted]";
          count.fields++;
        } else output[safeKey] = walk(child, childMode);
      }
      return Object.freeze(output);
    };
    const projected = walk(value, "ordinary", true);
    assertBoundedJson(projected, 16 * 1024 * 1024, 64, 65_536);
    return Object.freeze({
      value: projected,
      redaction: Object.freeze({
        rules: "known-credentials-and-sensitive-fields-v1" as const,
        ...count,
      }),
    });
  };
  return Object.freeze({
    diagnosticsSafe: !secrets.some((value) => /[\r\n]/.test(value)),
    retainedBytes: secrets.reduce((total, value) => total + Buffer.byteLength(value), 0),
    containsKnown,
    containsKnownOutput: (value: string): boolean => {
      const decode = (input: string): string =>
        input.replace(
          /\\(?:u([0-9A-Fa-f]{4})|(["\\/bfnrt]))/gu,
          (match, hex: string | undefined) =>
            hex === undefined
              ? (JSON.parse(`"${match}"`) as string)
              : String.fromCharCode(Number.parseInt(hex, 16)),
        );
      const once = decode(value),
        twice = decode(once);
      return secrets.some(
        (secret) => value.includes(secret) || once.includes(secret) || twice.includes(secret),
      );
    },
    text: (value: string): string => replace(value, { values: 0 }),
    json: (value: unknown) => projectJson(value),
    jsonInspection: (value: unknown, context: "configuration" | "definition" | "server") =>
      projectJson(value, context),
  });
}
