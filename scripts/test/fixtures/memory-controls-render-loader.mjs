// Actual Root/useDaemon/TuiClient/View/Ink. Bootstrap and RPC transport are controlled boundaries.
import { compilerEntry } from "./workspace-dependencies.mjs";
import { readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
await import("./session-feedback-render-loader.mjs");
const tui = new URL("../../../packages/cli/src/tui/", import.meta.url).href;
const ts = createRequire(import.meta.url)(compilerEntry);
const names = [
  "root",
  "root-approval-draft",
  "root-screen",
  "root-submit",
  "useDaemon",
  "daemon-messages",
  "daemon-draft",
  "daemon-sender",
  "daemon-submit",
  "daemon-submit-shared",
  "daemon-state",
  "daemon-sessions",
  "daemon-session-events",
  "daemon-saved-queries",
  "daemon-context",
  "daemon-approvals",
  "daemon-controls",
  "daemon-inventory",
  "daemon-recovery",
  "daemon-history",
  "mention",
  "init-prompt",
  "inventory-commands",
  "palette",
  "selectable-list",
  "view",
];
const allowed = new Map(
  names.map((name) => [
    name,
    new URL(name + (name === "root" || name === "view" ? ".tsx" : ".ts"), tui).href,
  ]),
);
const key = "codant.ddd12.control-render";
export const ui = {
  client: undefined,
  connected: true,
  transport: undefined,
  calls: [],
  props: undefined,
  model: undefined,
};
globalThis[Symbol.for(key)] = ui;
const virtual = new Map([
  [
    "codant:control-bootstrap",
    `import { memoryReader } from ${JSON.stringify(new URL("connection-memory.ts", tui).href)};
    export async function bootstrapDaemon(options){
    const ui=globalThis[Symbol.for(${JSON.stringify(key)})];
    ui.client=options.client;
    Object.defineProperty(ui.client,"connected",{get:()=>ui.connected});
    Object.defineProperty(ui.client,"memory",{get:()=>memoryReader(ui.client,true,()=>ui.connected)});
    ui.client.call=async (method,params,_timeout,readResult)=>{
      if(!["memory/set","memory/list","memory/forget","memory/catalog","memory/read","memory/save"].includes(method))throw new Error("RPC outside memory controls: "+method);
      ui.calls.push({method,params});const result=await ui.transport(params,method);
      return readResult?readResult(result):result;
    };
    options.updateState({status:"connected",sessionId:"fixture",model:"fixture"});
  }`,
  ],
  [
    "codant:control-client",
    `export function daemonEndpoint(){return "controlled-fixture";}
    export async function pingDaemon(){return {instanceId:"fixture"};}`,
  ],
  [
    "codant:control-diff",
    "export function getWorkspaceDiff(){throw new Error('Diff outside control fixture');}",
  ],
  [
    "codant:control-image",
    "export function inferImageMime(){throw new Error('Images outside control fixture');}",
  ],
  [
    "codant:control-index",
    "export function scanWorkspaceFiles(){return {files:[],truncated:false};}",
  ],
  [
    "codant:control-ui-fs",
    "export function existsSync(){return false;} export function readFileSync(){throw new Error('Content IO outside control render');}",
  ],
  [
    "codant:control-ui-promises",
    "export function readFile(){throw new Error('Content IO outside control render');}",
  ],
]);
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (virtual.has(specifier)) return { url: specifier, shortCircuit: true };
    if ([...allowed.values()].includes(context.parentURL)) {
      const boundaries = {
        "./daemon-bootstrap.js": "codant:control-bootstrap",
        "@codant/api/client": "codant:control-client",
        "@codant/api/workspace-diff": "codant:control-diff",
        "@codant/core/model": "codant:control-image",
        "./file-index.js": "codant:control-index",
        "node:fs": "codant:control-ui-fs",
        "node:fs/promises": "codant:control-ui-promises",
      };
      if (boundaries[specifier]) return { url: boundaries[specifier], shortCircuit: true };
      if (specifier.startsWith(".") && specifier.endsWith(".js")) {
        const name = new URL(specifier, context.parentURL).pathname.split("/").at(-1).slice(0, -3);
        if (allowed.has(name)) return { url: allowed.get(name), shortCircuit: true };
        if (name === "connection")
          return { url: new URL("connection.ts", tui).href, shortCircuit: true };
        // Reviewed pure View dependencies remain behind the existing closed render loader.
        return nextResolve(specifier, { ...context, parentURL: new URL("view.tsx", tui).href });
      }
      if (specifier.startsWith("node:") && !/crypto|path/.test(specifier))
        throw new Error("Native IO outside control UI: " + specifier);
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (virtual.has(url)) return { format: "module", source: virtual.get(url), shortCircuit: true };
    if (![...allowed.values()].includes(url)) return nextLoad(url, context);
    const output = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      fileName: fileURLToPath(url),
      reportDiagnostics: true,
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
      },
    });
    if (output.diagnostics?.some((d) => d.category === ts.DiagnosticCategory.Error))
      throw new Error("Control UI transpilation failed");
    let source = output.outputText;
    if (url === allowed.get("view"))
      source += `\nconst originalFit=fitScreenModel;fitScreenModel=props=>{
      const ui=globalThis[Symbol.for(${JSON.stringify(key)})];ui.props=props;ui.model=originalFit(props);return ui.model;};`;
    return { format: "module", source, shortCircuit: true };
  },
});
