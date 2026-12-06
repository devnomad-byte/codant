// Test-only isolation: no model, tools, project discovery, hooks or task execution.
// SessionManager, FIFO, history reads/appends, pairing and retained state stay real.
import { readFileSync } from "node:fs";
import { createRequire, registerHooks, stripTypeScriptTypes } from "node:module";
import { pathToFileURL } from "node:url";

await import("./history-parser-fixture-loader.mjs");

const core = new URL("../../../packages/core/src/", import.meta.url).href;
const require = createRequire(new URL("../../../packages/core/package.json", import.meta.url));
const zod = new URL("./", pathToFileURL(require.resolve("zod/package.json")));
if (JSON.parse(readFileSync(new URL("package.json", zod), "utf8")).version !== "4.6.5")
  throw new Error("History view fixture requires reviewed Zod 4.6.5");
const replacements = new Map(
  Object.entries({
    "ant/model-view.ts": `export async function readModelView(){throw new Error("Persistent view outside legacy fixture");}`,
    "ant/worker.ts": `export class WorkerAnt {
      id = "history-test-worker"; readFileState = new Map();
      async runMessage(input) {
        input.history.push({role: "user", content: input.text});
        input.history.push({role: "assistant", content: "测试回复"});
        return {reply: "测试回复"};
      }
    }`,
    "ant/context.ts": `export async function discoverProjectDoc() {
      return {content: "", files: [], truncated: false};
    } export function estimateTokens(text) { return Math.ceil(text.length / 4); }`,
    "ant/scout.ts": `export const DEFAULT_SCOUT_LIMITS = {idleTimeoutS: 3600};`,
    "hooks.ts": `export function hookEngine() { throw new Error("Provide isolated hooks"); }`,
    "bus/command-draft.ts": `export class BusStorageError extends Error {}`,
    "ant/session-compaction.ts": `export class SessionCompaction {
      // History fixtures do not exercise automatic context governance.
      async autoManageBeforeTurn() { return undefined; }
      clear() {} async compact() { throw new Error("Compaction is outside this fixture"); }
    }`,
    "ant/session-turn-supervisor.ts": `export class SessionTurnSupervisor {
      async run(entry, operation) {
        return operation({taskId: "test-only", signal: new AbortController().signal,
          assertCurrent() {}});
      }
    }`,
  }).map(([path, source]) => [new URL(path, core).href, source]),
);
const allowed = new Set(
  [
    "ant/session.ts",
    "ant/session-operations.ts",
    "ant/history-manager.ts",
    "ant/session-history.ts",
    "ant/history-catalog.ts",
    "ant/history-jsonl-filter.ts",
    "ant/history-attachment-filter.ts",
    "ant/history-source.ts",
    "ant/session-history-reader.ts",
    "ant/retained-context.ts",
    "ant/compact-session.ts", // Only summaryAsMessage is called; no snapshot/LLM.
    "ant/context-budget.ts",
    "ant/microcompact.ts",
    "ant/events.ts",
    "ant/image-session.ts", // No images are sent, so no attachment writes/hydrate.
    "model/types.ts",
    "model/image.ts",
    "context/estimate.ts",
    "context/history-view.ts",
    "context/history-attachment-schema.ts",
    "context/history-segment-schema.ts",
  ].map((path) => new URL(path, core).href),
);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.startsWith(core) && specifier === "zod")
      return { url: new URL("index.js", zod).href, shortCircuit: true };
    if (
      context.parentURL?.startsWith(core) &&
      specifier.startsWith(".") &&
      specifier.endsWith(".js")
    ) {
      return {
        url: new URL(specifier.slice(0, -3) + ".ts", context.parentURL).href,
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (!url.startsWith(core)) return nextLoad(url, context);
    const replacement = replacements.get(url);
    if (replacement !== undefined)
      return { format: "module", source: replacement, shortCircuit: true };
    if (!allowed.has(url)) throw new Error(`Unaudited fixture import: ${url}`);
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
