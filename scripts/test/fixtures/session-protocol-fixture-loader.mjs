// Test-only boundaries; handler, framing, schemas, FIFO/history and event projection stay real.
import { fixtureDependencyRoot } from "./workspace-dependencies.mjs";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";

await import("./session-read-fixture-loader.mjs");
const core = new URL("../../../packages/core/src/", import.meta.url).href;
const api = new URL("../../../packages/api/src/", import.meta.url).href;
const tui = new URL("../../../packages/cli/src/tui/", import.meta.url).href;
const quoted = (path) => JSON.stringify(new URL(path, core).href);
const stateKey = "codant.ddd11.protocol-fixture";
export const fixtureState = { root: undefined, endpoint: undefined };
globalThis[Symbol.for(stateKey)] = fixtureState;
const virtual = new Map(
  Object.entries({
    ant: `export { SessionManager } from ${quoted("ant/session.ts")};
    export { contextPressure } from ${quoted("ant/context-budget.ts")};
    export { isDroppableEvent } from ${quoted("ant/events.ts")};`,
    model: `export { ConfigError, ModelFailure } from ${quoted("model/types.ts")};
    export class ModelClient { constructor() { throw new Error("Model construction is outside this fixture"); } }
    export function runSmoke() { throw new Error("Model smoke is outside this fixture"); }`,
    bus: `export { BusStorageError } from ${quoted("bus/command-draft.ts")};
    export class BusError extends Error { constructor(code, message) { super(message); this.code = code; } }
    export class PheromoneBus { constructor() { throw new Error("Real bus is outside this fixture"); } }
    export function systemClock() { return {now: () => Math.floor(Date.now() / 1000)}; }`,
    memory: `export function projectScope() { throw new Error("Memory is outside this fixture"); }
    export function rollbackMemory() { throw new Error("Memory rollback is outside this fixture"); }`,
    platform: `export function runtimePaths() {
    const state = globalThis[Symbol.for(${JSON.stringify(stateKey)})];
    if (!state.endpoint) throw new Error("Fixture endpoint is not set");
    return {endpoint: state.endpoint, directory: state.root, lock: state.root + "/unused.lock", unixSocket: process.platform !== "win32"};
  }`,
    hunt: `export function runHunt() { throw new Error("Hunt is outside this fixture"); }`,
    readline: `export function createInterface() { return {
    async question() { throw new Error("Fixture EOF"); }, close() {}
  }; }`,
  }).map(([name, source]) => [`codant:ddd11-protocol-${name}`, source]),
);
const apiFiles = [
  "connection",
  "protocol",
  "framing",
  "connection-drain",
  "daemon-lifecycle-rpc",
  "session-lifecycle-rpc",
  "bus-subscription-pump",
  "session-attach",
  "session-events",
  "event-redaction",
  "memory-rpc",
  "chat",
  "client",
  "mcp-server",
  "session-handshake",
  "protocol-initialization",
  "session-event-protocol",
  "image-input-protocol",
  "exec-protocol",
  "exec-client",
  "exec-rpc",
  "session-input-protocol",
  "session-image-client",
  "session-input-rpc",
  "session-input-transfer",
  "network-protocol",
  "network-client",
  "network-query",
  "network-rpc",
  "history-rpc",
];
const allowed = new Set([
  ...apiFiles.map((name) => new URL(`${name}.ts`, api).href),
  ...["connection", "connection-frame", "connection-memory", "daemon-handshake"].map(
    (name) => new URL(`${name}.ts`, tui).href,
  ),
]);
const zod = new URL("index.js", fixtureDependencyRoot("zod")).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    const parent = context.parentURL ?? "";
    const production = parent.startsWith(api) || parent.startsWith(tui) || parent.startsWith(core);
    if (
      production &&
      ["node:child_process", "child_process", "node:sqlite", "sqlite", "koffi"].includes(specifier)
    )
      throw new Error(`Forbidden native fixture import: ${specifier}`);
    if (specifier.startsWith("@codant/core/")) {
      const name = specifier.slice("@codant/core/".length);
      if (!["ant", "model", "bus", "memory", "platform"].includes(name))
        throw new Error(`Unaudited core facade: ${specifier}`);
      const url = `codant:ddd11-protocol-${name}`;
      return { url, shortCircuit: true };
    }
    if (specifier.startsWith("@codant/api/")) {
      const url = new URL(`${specifier.slice("@codant/api/".length)}.ts`, api).href;
      if (!allowed.has(url)) throw new Error(`Unaudited API facade: ${specifier}`);
      return { url, shortCircuit: true };
    }
    if (parent === new URL("chat.ts", api).href && specifier === "./hunt.js")
      return { url: "codant:ddd11-protocol-hunt", shortCircuit: true };
    if (parent === new URL("chat.ts", api).href && specifier === "node:readline/promises")
      return { url: "codant:ddd11-protocol-readline", shortCircuit: true };
    if (parent.startsWith(api) && specifier === "zod") return { url: zod, shortCircuit: true };
    if (
      (parent.startsWith(api) || parent.startsWith(tui)) &&
      specifier.startsWith(".") &&
      specifier.endsWith(".js")
    ) {
      const url = new URL(specifier.slice(0, -3) + ".ts", parent).href;
      if (!allowed.has(url)) throw new Error(`Unaudited relative fixture import: ${url}`);
      return { url, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (virtual.has(url)) return { format: "module", source: virtual.get(url), shortCircuit: true };
    if (!url.startsWith(api) && !url.startsWith(tui)) return nextLoad(url, context);
    if (!allowed.has(url)) throw new Error(`Unaudited production fixture import: ${url}`);
    return {
      format: "module",
      source: stripTypeScriptTypes(readFileSync(new URL(url), "utf8"), {
        mode: "transform",
        sourceUrl: url,
      }),
      shortCircuit: true,
    };
  },
});
