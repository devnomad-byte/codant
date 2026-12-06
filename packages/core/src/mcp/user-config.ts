import { isAbsolute } from "node:path";
import { z } from "zod";
import { assertBoundedJson } from "./protocol.js";
import { mcpHttpUrl } from "./http-headers.js";
import { capacityGroupsSchema } from "../model/capacity-config.js";
import type { McpConfigHintKey } from "./config-diagnostic.js";

/** One rule for explicit credential fields, including custom environment/header names. */
export const MCP_SECRET_KEY =
  /(?:^|[-_])(?:token|secret|password|passwd|credentials?|api[-_]?key|authorization|cookie|private[-_]?key)$|(?:Token|Secret|Password|Passwd|Credentials?|(?:Api|Private|Secret|Access|Auth)Key|Authorization)$/i;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const word = z
  .string()
  .max(4096)
  .refine((value) => !value.includes("\0"));
const nonempty = word.min(1).refine((value) => !/[\r\n]/.test(value));
const environment = z.record(
  z
    .string()
    .min(1)
    .refine((value) => !/[\0=\r\n]/.test(value)),
  z.string().refine((value) => !value.includes("\0")),
);
const headers = z.record(z.string(), z.string());
const variable = z.string().regex(ENV_NAME).max(4096);

export function mcpCustomHeaderName(name: string): boolean {
  return (
    HEADER_NAME.test(name) &&
    name.length <= 128 &&
    !["content-type", "accept", "authorization"].includes(name.toLowerCase()) &&
    !name.toLowerCase().startsWith("mcp-")
  );
}

/** Trusted TOML and Manager baselines share this exact shape and all validation rules. */
export const mcpUserConfigSchema = z
  .strictObject({
    command: nonempty.exactOptional(),
    args: z.array(word).max(256).exactOptional(),
    env: environment.exactOptional(),
    env_vars: z.array(variable).max(128).exactOptional(),
    cwd: nonempty.refine(isAbsolute).exactOptional(),
    url: nonempty.exactOptional(),
    bearer_token_env_var: variable.exactOptional(),
    http_headers: headers.exactOptional(),
    env_http_headers: z.record(z.string(), variable).exactOptional(),
    startup_timeout_sec: z.int().min(1).max(300).exactOptional(),
    tool_timeout_sec: z.int().min(1).max(600).exactOptional(),
    protocol_mode: z.enum(["legacy", "modern", "auto"]).exactOptional(),
    capacity_groups: capacityGroupsSchema.exactOptional(),
    enabled: z.boolean().exactOptional(),
    enabled_tools: z.array(word).max(1024).exactOptional(),
    disabled_tools: z.array(word).max(1024).exactOptional(),
  })
  .superRefine((value, ctx) => {
    const reject = (message: McpConfigHintKey): void => {
      ctx.addIssue({ code: "custom", message });
    };
    try {
      assertBoundedJson(value, 256 * 1024, 8, 4096);
    } catch {
      reject("MCP configuration exceeds its JSON bounds");
    }
    if ((value.command !== undefined) === (value.url !== undefined))
      reject("MCP command and URL must be mutually exclusive");
    if (value.url !== undefined) {
      try {
        mcpHttpUrl(value.url);
      } catch {
        reject("MCP HTTP URL is invalid");
      }
      if ([value.args, value.env, value.env_vars, value.cwd].some((field) => field !== undefined))
        reject("MCP HTTP configuration contains stdio fields");
    } else if (
      [value.http_headers, value.env_http_headers, value.bearer_token_env_var].some(
        (field) => field !== undefined,
      )
    )
      reject("MCP stdio configuration contains HTTP fields");
    if (value.env_vars && new Set(value.env_vars).size !== value.env_vars.length)
      reject("MCP environment references must be unique");
    if (Object.keys(value.env ?? {}).length + (value.env_vars?.length ?? 0) > 128)
      reject("MCP environment mapping exceeds 128 entries");
    if (Object.keys(value.env ?? {}).some((key) => MCP_SECRET_KEY.test(key)))
      reject("MCP literal credential environment values require env_vars references");
    if (value.env_vars?.some((key) => Object.hasOwn(value.env ?? {}, key)))
      reject("MCP environment reference conflicts with a literal value");
    const names = new Set<string>();
    let headerBytes = 0;
    for (const [mapping, reference] of [
      [value.http_headers, false],
      [value.env_http_headers, true],
    ] as const) {
      if (Object.keys(mapping ?? {}).length > 128) reject("MCP header mapping exceeds 128 entries");
      for (const [name, item] of Object.entries(mapping ?? {})) {
        if (!mcpCustomHeaderName(name) || names.has(name.toLowerCase()))
          reject("MCP custom header is invalid, reserved or duplicated");
        names.add(name.toLowerCase());
        if (!reference) {
          if (MCP_SECRET_KEY.test(name))
            reject("MCP literal credential header values require environment references");
          if (/[^\x09\x20-\x7e]/.test(item) || Buffer.byteLength(item) > 16 * 1024)
            reject("MCP header value is invalid");
          headerBytes += Buffer.byteLength(name) + Buffer.byteLength(item) + 4;
        }
      }
    }
    if (names.size > 128 || headerBytes > 32 * 1024)
      reject("MCP HTTP headers exceed their original bounds");
    if (
      (value.args ?? []).some((arg) =>
        /^--?[^=]*(?:token|secret|password|passwd|credential|api[-_]?key|authorization)(?:=|$)/i.test(
          arg,
        ),
      )
    )
      reject("MCP credential argv flags require the server's environment credential interface");
  });

type ParsedMcpConfig = z.infer<typeof mcpUserConfigSchema>;
export type McpUserConfig = Omit<
  ParsedMcpConfig,
  "args" | "env_vars" | "enabled_tools" | "disabled_tools" | "capacity_groups"
> & {
  readonly args?: readonly string[];
  readonly env_vars?: readonly string[];
  readonly enabled_tools?: readonly string[];
  readonly disabled_tools?: readonly string[];
  readonly capacity_groups?: readonly string[];
};
