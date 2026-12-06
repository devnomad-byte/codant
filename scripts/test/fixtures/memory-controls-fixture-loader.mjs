// Closed DDD12 control fixture: real source/Markdown IO, real SQLite engine in memory.
import { fixtureDependencyRoot } from "./workspace-dependencies.mjs";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";

const core = new URL("../../../packages/core/src/", import.meta.url).href;
const api = new URL("../../../packages/api/src/", import.meta.url).href;
const sourceFiles = [
  ...[
    "store",
    "card-file",
    "settings",
    "search-index",
    "summary",
    "scoring",
    "jobs",
    "compaction-trace",
    "pipeline",
    "session-source",
    "workspace",
    "audit-record",
    "scheduler",
  ].map((name) => new URL(`memory/${name}.ts`, core).href),
  new URL("ant/memory-tools.ts", core).href,
  new URL("ant/tools.ts", core).href,
  ...[
    "ant/scout",
    "ant/events",
    "ant/file-version",
    "ant/model-step",
    "ant/context-budget",
    "model/types",
    "context/request-view",
    "context/estimate",
    "context/history-view",
  ].map((name) => new URL(name + ".ts", core).href),
  new URL("scout-memory.ts", api).href,
  new URL("memory-rpc.ts", api).href,
  new URL("protocol.ts", api).href,
];
const allowed = new Set(sourceFiles);
const critical = new URL("bus/command-draft.ts", core).href;
const stateKey = "codant.ddd12.controls";
export const fixture = { root: "", faults: new Map(), calls: [], databases: new Set() };
globalThis[Symbol.for(stateKey)] = fixture;
const shared = `
 const fixture = globalThis[Symbol.for(${JSON.stringify(stateKey)})];
 function inside(path) {
   const part = relative(resolve(fixture.root), resolve(String(path)));
   if (!fixture.root || part === ".." || part.startsWith(".." + sep) || isAbsolute(part))
     throw new Error("Control IO escapes dedicated fixture");
 }
`;
const virtual = new Map([
  [
    "codant:control-fs",
    `
    import * as fs from "node:fs/promises";
    import {relative, resolve, sep, isAbsolute, basename} from "node:path";
    ${shared}
    async function call(method, args) {
      inside(args[0]); if(method === "rename") inside(args[1]);
      const key = method + ":" + String(args[0]); fixture.calls.push(key);
      const fault = fixture.faults.get(key) ?? (method === "rename" ? fixture.faults.get(method + ":" + String(args[1])) : undefined);
      if(typeof fault === "function") return fault(...args);
      if(fault) throw fault;
      return fs[method](...args);
    }
    export const mkdir=(...a)=>call("mkdir",a), mkdtemp=(...a)=>call("mkdtemp",a);
    export const readdir=(...a)=>call("readdir",a), stat=(...a)=>call("stat",a);
    export const lstat=(...a)=>call("lstat",a), realpath=(...a)=>call("realpath",a);
    export const readFile=(...a)=>call("readFile",a), writeFile=(...a)=>call("writeFile",a);
    export const rename=(...a)=>call("rename",a);
    export function opendir(){throw new Error("File tool IO is outside control tests");}
    export async function open(path,flags){
      inside(path);if(flags!=="a+"||basename(String(path))!=="memory_changes.log")throw new Error("Only append-only audit descriptors are permitted");
      const handle=await call("open",[path,flags]);
      return {stat:(...a)=>handle.stat(...a),read:(...a)=>handle.read(...a),close:()=>handle.close(),
        async appendFile(...a){const key="appendFile:"+String(path);fixture.calls.push(key);const fault=fixture.faults.get(key);
          if(typeof fault==="function")return fault(path,...a);if(fault)throw fault;return handle.appendFile(...a);}};
    }
    export const appendFile=(...a)=>call("appendFile",a);
    export function rm(){throw new Error("Deletion is outside control tests; never invoke");}
  `,
  ],
  [
    "codant:control-sync",
    `
    import * as fs from "node:fs";
    import {relative, resolve, sep, isAbsolute} from "node:path";
    ${shared}
    export function existsSync(path){inside(path); return fs.existsSync(path);}
    export function mkdirSync(path,...args){inside(path); return fs.mkdirSync(path,...args);}
    export function readFileSync(path,...args){inside(path); return fs.readFileSync(path,...args);}
  `,
  ],
  [
    "codant:control-sqlite",
    `
    import {DatabaseSync as NativeDatabase} from "node:sqlite";
    export class DatabaseSync {
      constructor(){
        const db=new NativeDatabase(":memory:");
        globalThis[Symbol.for(${JSON.stringify(stateKey)})].databases.add(db);
        return db;
      }
    }
  `,
  ],
  ["codant:control-bus", "export class BusStorageError extends Error {}"],
  ["codant:control-config", "export async function loadProjectConfig(){return {castes:{}};}"],
  [
    "codant:control-project-doc",
    "export async function discoverProjectDoc(){return {content:'',files:[],truncated:false};}",
  ],
  [
    "codant:control-memory",
    `
    export {projectScope} from ${JSON.stringify(new URL("memory/store.ts", core).href)};
    export {MemoryPipeline} from ${JSON.stringify(new URL("memory/pipeline.ts", core).href)};
    export {MemoryScheduler} from ${JSON.stringify(new URL("memory/scheduler.ts", core).href)};
    export function rollbackMemory(){throw new Error("Rollback is outside control tests");}
  `,
  ],
  [
    "codant:control-tool-pattern",
    `
    export class ToolPatternError extends Error {}
    export function compileToolGlob(){throw new Error("File tool is outside control tests");}
    export function compileToolRegex(){throw new Error("File tool is outside control tests");}
  `,
  ],
  [
    "codant:control-tool-read",
    `
    export const MAX_TOOL_OUTPUT_BYTES=4096;
    export function readToolText(){throw new Error("File tool is outside control tests");}
    export function toolOutput(){throw new Error("File tool is outside control tests");}
  `,
  ],
]);
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (virtual.has(specifier)) return { url: specifier, shortCircuit: true };
    if (allowed.has(context.parentURL)) {
      const boundaries = {
        "node:fs/promises": "codant:control-fs",
        "node:fs": "codant:control-sync",
        "node:sqlite": "codant:control-sqlite",
        "@codant/core/bus": "codant:control-bus",
        "@codant/core/memory": "codant:control-memory",
        "./tool-pattern.js": "codant:control-tool-pattern",
        "./tool-read.js": "codant:control-tool-read",
      };
      if (boundaries[specifier]) return { url: boundaries[specifier], shortCircuit: true };
      if (
        context.parentURL === new URL("ant/scout.ts", core).href &&
        specifier === "../model/config.js"
      )
        return { url: "codant:control-config", shortCircuit: true };
      if (context.parentURL === new URL("ant/scout.ts", core).href && specifier === "./context.js")
        return { url: "codant:control-project-doc", shortCircuit: true };
      if (specifier === "zod")
        return {
          url: new URL("index.js", fixtureDependencyRoot("zod")).href,
          shortCircuit: true,
        };
      if (specifier.startsWith(".") && specifier.endsWith(".js"))
        return {
          url: new URL(specifier.slice(0, -3) + ".ts", context.parentURL).href,
          shortCircuit: true,
        };
      if (!specifier.startsWith("node:") || /child_process|net|sqlite/.test(specifier))
        throw new Error("Unaudited control fixture import: " + specifier);
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (virtual.has(url)) return { format: "module", source: virtual.get(url), shortCircuit: true };
    if (url === critical)
      return {
        format: "module",
        source: 'export {BusStorageError} from "codant:control-bus";',
        shortCircuit: true,
      };
    if (!url.startsWith(core) && !url.startsWith(api)) return nextLoad(url, context);
    if (!allowed.has(url)) throw new Error("Unaudited control source: " + url);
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
