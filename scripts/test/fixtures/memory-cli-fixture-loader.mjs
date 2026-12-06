// Only the actual memory command, client, framing and schemas load here.
// Startup, IPC and the command's cwd/stdout are controlled memory boundaries.
import { fixtureDependencyRoot } from "./workspace-dependencies.mjs";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";

const api = new URL("../../../packages/api/src/", import.meta.url).href;
const cli = new URL("../../../packages/cli/src/", import.meta.url).href;
const command = new URL("memory.ts", cli).href;
const client = new URL("client.ts", api).href;
const protocol = new URL("protocol.ts", api).href;
const allowed = new Set([
  command,
  client,
  protocol,
  new URL("framing.ts", api).href,
  new URL("session-handshake.ts", api).href,
  ...[
    "protocol-initialization",
    "session-event-protocol",
    "image-input-protocol",
    "exec-protocol",
    "session-input-protocol",
    "network-protocol",
    "skills-protocol",
    "mcp-protocol",
    "submission-protocol",
    "scheduler-protocol",
  ].map((name) => new URL(name + ".ts", api).href),
]);
const key = "codant.ddd12.memory-cli";
export const cliFixture = {
  cwd: "",
  stdout: undefined,
  connect: undefined,
  startup: undefined,
  starts: 0,
  endpoints: [],
  pathCalls: [],
};
globalThis[Symbol.for(key)] = cliFixture;
const state = `const fixture = globalThis[Symbol.for(${JSON.stringify(key)})];`;
const virtual = new Map([
  [
    "codant:memory-cli-net",
    `${state}
    export function createConnection(endpoint) {
      if (endpoint !== "memory-cli-fixture" || typeof fixture.connect !== "function")
        throw new Error("No native IPC fallback in memory CLI fixture");
      fixture.endpoints.push(endpoint);
      return fixture.connect(endpoint);
    }
  `,
  ],
  [
    "codant:memory-cli-platform",
    `${state}
    export function runtimePaths(dataDirectory) {
      fixture.pathCalls.push(dataDirectory);
      return { endpoint: "memory-cli-fixture", directory: fixture.cwd, lock: "fixture-unused.lock" };
    }
  `,
  ],
  [
    "codant:memory-cli-startup",
    `${state}
    export async function ensureDaemon() {
      fixture.starts++;
      if (typeof fixture.startup !== "function")
        throw new Error("No native daemon fallback in memory CLI fixture");
      return fixture.startup();
    }
  `,
  ],
]);
const zod = new URL("index.js", fixtureDependencyRoot("zod")).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (virtual.has(specifier)) return { url: specifier, shortCircuit: true };
    if (allowed.has(context.parentURL)) {
      if (context.parentURL === client && specifier === "node:net")
        return { url: "codant:memory-cli-net", shortCircuit: true };
      if (context.parentURL === client && specifier === "@codant/core/platform")
        return { url: "codant:memory-cli-platform", shortCircuit: true };
      if (context.parentURL === command && specifier === "./daemon-spawn.js")
        return { url: "codant:memory-cli-startup", shortCircuit: true };
      if (allowed.has(context.parentURL) && specifier === "zod")
        return { url: zod, shortCircuit: true };
      const facades = {
        "@codant/api/client": client,
        "@codant/api/protocol": protocol,
      };
      if (context.parentURL === command && facades[specifier])
        return { url: facades[specifier], shortCircuit: true };
      if (specifier.startsWith(".") && specifier.endsWith(".js")) {
        const url = new URL(specifier.slice(0, -3) + ".ts", context.parentURL).href;
        if (allowed.has(url)) return { url, shortCircuit: true };
      }
      throw new Error("Unaudited memory CLI import: " + specifier);
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (virtual.has(url)) return { format: "module", source: virtual.get(url), shortCircuit: true };
    if (url.startsWith(api) || url.startsWith(cli)) {
      if (!allowed.has(url)) throw new Error("Unaudited memory CLI source: " + url);
      const source = stripTypeScriptTypes(readFileSync(new URL(url), "utf8"), {
        mode: "transform",
        sourceUrl: url,
      });
      const environment =
        url === command
          ? `${state}
        const process = {
          cwd() { return fixture.cwd; },
          get stdout() { return fixture.stdout; }
        };
      `
          : "";
      return {
        format: "module",
        source: environment + source,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});
