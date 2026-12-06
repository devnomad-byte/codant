// DDD12 task-memory fixture: actual Worker, lease, authority and request view.
// Tool execution, native Git, sandbox and external discovery stay closed.
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";

import { fixture } from "./memory-controls-fixture-loader.mjs";
export { fixture };

const core = new URL("../../../packages/core/src/", import.meta.url).href;
const worker = new URL("ant/worker.ts", core).href;
const allowed = new Set(
  [
    "ant/worker",
    "ant/execution-lease",
    "ant/worker-write-authority",
    "ant/permission",
    "ant/safe-command",
    "ant/worker-tool-specs",
    "ant/plan",
    "bus/signals",
  ].map((name) => new URL(name + ".ts", core).href),
);
const bridged = new Set(
  [
    "ant/tools",
    "ant/scout",
    "ant/context-budget",
    "ant/events",
    "ant/model-step",
    "ant/memory-tools",
    "context/request-view",
    "bus/command-draft",
  ].map((name) => new URL(name + ".ts", core).href),
);
const key = "codant.ddd12.memory-worker";
export const workerFixture = {
  constructions: [],
  executions: 0,
  gitReads: 0,
  denied: [],
};
globalThis[Symbol.for(key)] = workerFixture;
const shared = `
  const audit = globalThis[Symbol.for(${JSON.stringify(key)})];
  function denied(name) {
    audit.denied.push(name);
    throw new Error("Outside task-memory fixture: " + name);
  }
`;
const virtual = new Map([
  [
    "codant:memory-worker-tools",
    `
    ${shared}
    export class WorkerToolExecution {
      constructor(deps) { audit.constructions.push(deps); }
      async executeWithHooksResult() { audit.executions++; denied("tool execution"); }
      async executeHook() { audit.executions++; denied("hook execution"); }
    }
  `,
  ],
  [
    "codant:memory-worker-git-info",
    `
    ${shared}
    export async function collectGitInfo() { audit.gitReads++; return undefined; }
    export function gitContextLine() { denied("git context"); }
  `,
  ],
  ["codant:memory-worker-git-tools", "export function gitToolSpecs() { return []; }"],
  ["codant:memory-worker-delegate", "export function delegateToolSpecs() { return []; }"],
  [
    "codant:memory-worker-hooks",
    `
    ${shared}
    export function hookEngine() { denied("default hook engine"); }
  `,
  ],
  [
    "codant:memory-worker-skills",
    `
    ${shared}
    export function buildSkillIndexSection() { denied("skill index"); }
    export function buildSkillInjections() { denied("skill injection"); }
    export function discoverSkills() { denied("skill discovery"); }
    export function matchSkills() { denied("skill matching"); }
  `,
  ],
  [
    "codant:memory-worker-sandbox",
    `
    ${shared}
    export class SandboxManager { constructor() { denied("sandbox construction"); } }
  `,
  ],
  [
    "codant:memory-worker-policy-manager",
    `
    ${shared}
    export class ExecPolicyManager { constructor() { denied("policy construction"); } }
  `,
  ],
  [
    "codant:memory-worker-policy",
    `
    ${shared}
    export function checkBashCommandPolicy() { denied("command policy execution"); }
  `,
  ],
  [
    "codant:memory-worker-interrupt",
    `
    ${shared}
    export class TurnInterrupted extends Error {}
    export function interruptMarker() { denied("interrupt entry"); }
  `,
  ],
]);
const boundaries = {
  "./worker-tool-execution.js": "codant:memory-worker-tools",
  "./git-info.js": "codant:memory-worker-git-info",
  "./git-tools.js": "codant:memory-worker-git-tools",
  "./delegate.js": "codant:memory-worker-delegate",
  "../hooks.js": "codant:memory-worker-hooks",
  "../skills/index.js": "codant:memory-worker-skills",
  "../sandbox/manager.js": "codant:memory-worker-sandbox",
  "../sandbox/policy-manager.js": "codant:memory-worker-policy-manager",
  "./worker-policy.js": "codant:memory-worker-policy",
  "./interrupt.js": "codant:memory-worker-interrupt",
  "../model/config.js": "codant:control-config",
  "./context.js": "codant:control-project-doc",
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (virtual.has(specifier)) return { url: specifier, shortCircuit: true };
    if (allowed.has(context.parentURL)) {
      if (context.parentURL === worker && boundaries[specifier])
        return { url: boundaries[specifier], shortCircuit: true };
      if (specifier.startsWith(".") && specifier.endsWith(".js")) {
        const url = new URL(specifier.slice(0, -3) + ".ts", context.parentURL).href;
        if (!allowed.has(url) && !bridged.has(url))
          throw new Error("Unaudited task-memory source: " + url);
        return {
          url,
          shortCircuit: true,
        };
      }
      if (specifier !== "node:path") throw new Error("Unaudited task-memory import: " + specifier);
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (virtual.has(url)) return { format: "module", source: virtual.get(url), shortCircuit: true };
    if (!allowed.has(url)) return nextLoad(url, context);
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
