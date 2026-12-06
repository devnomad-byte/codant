// DDD12 S8: actual SessionManager append/restore and actual Store/Pipeline.
// Worker, lease supervisor, hooks, compaction and history browsing are isolated.
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { fixture } from "./memory-controls-fixture-loader.mjs";
export { fixture };

const core = new URL("../../../packages/core/src/", import.meta.url).href;
const own = new Set(
  [
    "ant/session",
    "ant/session-operations",
    "ant/history-manager",
    "ant/session-history",
    "ant/history-catalog",
    "ant/retained-context",
    "ant/compact-session",
    "ant/context-budget",
    "ant/microcompact",
    "ant/events",
    "ant/image-session",
    "model/types",
    "model/image",
    "context/estimate",
  ].map((name) => new URL(name + ".ts", core).href),
);
const bridged = new Set(
  [
    "memory/store",
    "memory/card-file",
    "memory/settings",
    "memory/search-index",
    "memory/summary",
    "memory/scoring",
    "memory/jobs",
    "memory/compaction-trace",
    "memory/pipeline",
    "memory/session-source",
    "memory/workspace",
    "memory/audit-record",
    "bus/command-draft",
    "context/history-view",
  ].map((name) => new URL(name + ".ts", core).href),
);
const key = "codant.ddd12.memory-session-source";
export const sessionFixture = { handles: new Set(), denied: [], turns: 0 };
globalThis[Symbol.for(key)] = sessionFixture;
const audit = `const audit=globalThis[Symbol.for(${JSON.stringify(key)})];
  function deny(name){audit.denied.push(name);throw new Error("Outside session-source fixture: "+name);}`;
const replacements = new Map(
  Object.entries({
    "ant/model-view.ts": `${audit} export async function readModelView(){deny("persistent model view");}`,
    "ant/worker.ts": `${audit}
    export class WorkerAnt {
      id="session-source-worker";readFileState=new Map();
      async runMessage(input){audit.turns++;
        input.history.push({role:"user",content:input.text});
        input.history.push({role:"assistant",content:"受控记忆来源回复"});
        return {reply:"受控记忆来源回复"};
      }
      async runTask(){deny("task execution");}
    }`,
    "ant/context.ts": `export async function discoverProjectDoc(){return {content:"",files:[],truncated:false};}
    export function estimateTokens(text){return Math.ceil(text.length/4);}`,
    "ant/scout.ts": "export const DEFAULT_SCOUT_LIMITS={idleTimeoutS:3600};",
    "hooks.ts": `${audit} export function hookEngine(){deny("default hooks");}`,
    "ant/session-compaction.ts": `${audit} export class SessionCompaction {
    // Memory source fixtures do not exercise automatic context governance.
    async autoManageBeforeTurn(){return undefined;}
    clear(){} async compact(){deny("compaction");}
  }`,
    "ant/session-turn-supervisor.ts": `export class SessionTurnSupervisor {
    async run(entry,operation){return operation({taskId:"fixture-no-authority",signal:new AbortController().signal,assertCurrent(){}});}
  }`,
    "ant/session-history-reader.ts": `${audit} export class SessionHistoryReader {
    static async open(){deny("history browsing");}
  }`,
  }).map(([path, source]) => [new URL(path, core).href, source]),
);
const fsUrl = "codant:memory-session-source-fs";
const fsSource = `
  import * as fs from "node:fs/promises";
  import {relative,resolve,sep,isAbsolute,basename} from "node:path";
  const fixture=globalThis[Symbol.for("codant.ddd12.controls")];
  ${audit}
  function inside(path){const part=relative(resolve(fixture.root),resolve(String(path)));
    if(!fixture.root||part===".."||part.startsWith(".."+sep)||isAbsolute(part))deny("IO boundary");}
  function original(path){return relative(resolve(fixture.root),resolve(String(path))).split(sep)[0]==="sessions";}
  async function invoke(method,path,operation,args=[]){inside(path);
    const key=method+":"+String(path);fixture.calls.push(key);
    const fault=fixture.faults.get(key);if(typeof fault==="function")return fault(...args);
    if(fault)throw fault;return operation();}
  export const mkdir=(path,...args)=>invoke("mkdir",path,()=>fs.mkdir(path,...args),[path,...args]);
  export const mkdtemp=(path,...args)=>invoke("mkdtemp",path,()=>fs.mkdtemp(path,...args),[path,...args]);
  export const readdir=(path,...args)=>invoke("readdir",path,()=>fs.readdir(path,...args),[path,...args]);
  export const stat=(path,...args)=>invoke("stat",path,()=>fs.stat(path,...args),[path,...args]);
  export const lstat=(path,...args)=>invoke("lstat",path,()=>fs.lstat(path,...args),[path,...args]);
  export const realpath=(path,...args)=>invoke("realpath",path,()=>fs.realpath(path,...args),[path,...args]);
  export const readFile=(path,...args)=>invoke("readFile",path,()=>fs.readFile(path,...args),[path,...args]);
  export const appendFile=(path,...args)=>invoke("appendFile",path,()=>fs.appendFile(path,...args),[path,...args]);
  export function writeFile(path,...args){inside(path);if(original(path))deny("raw history rewrite");
    return invoke("writeFile",path,()=>fs.writeFile(path,...args),[path,...args]);}
  export function rename(from,to){inside(from);inside(to);if(original(from)||original(to))deny("raw history move");
    return invoke("rename",from,()=>fs.rename(from,to),[from,to]);}
  export async function open(path,flags){inside(path);
    if(!(original(path)&&basename(String(path)).endsWith(".jsonl")&&["a+","r"].includes(flags))&&!(basename(String(path))==="memory_changes.log"&&flags==="a+"))deny("unreviewed descriptor");
    const handle=await invoke("open",path,()=>fs.open(path,flags),[path,flags]);
    audit.handles.add(handle);
    return {
      stat:(...args)=>invoke("handle.stat",path,()=>handle.stat(...args),args),
      read:(...args)=>invoke("handle.read",path,()=>handle.read(...args),args),
      appendFile:(...args)=>{if(flags!=="a+")deny("read descriptor write");
        return invoke("handle.appendFile",path,()=>handle.appendFile(...args),args);},
      async close(){await handle.close();audit.handles.delete(handle);
        return invoke("handle.close",path,()=>undefined,[]);},
    };
  }
  export function opendir(){deny("directory browsing");}
  export function copyFile(){deny("raw history snapshot");}
  export function rm(){deny("deletion");}
`;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === fsUrl) return { url: fsUrl, shortCircuit: true };
    if (own.has(context.parentURL) || bridged.has(context.parentURL)) {
      if (
        [
          new URL("context/history-view.ts", core).href,
          new URL("memory/audit-record.ts", core).href,
        ].includes(context.parentURL) &&
        specifier === "zod"
      )
        return nextResolve(specifier, context);
      if (specifier === "node:fs/promises") return { url: fsUrl, shortCircuit: true };
      if (
        context.parentURL === new URL("bus/command-draft.ts", core).href &&
        specifier === "codant:control-bus"
      )
        return nextResolve(specifier, context);
      if (specifier.startsWith(".") && specifier.endsWith(".js")) {
        const url = new URL(specifier.slice(0, -3) + ".ts", context.parentURL).href;
        if (!own.has(url) && !bridged.has(url) && !replacements.has(url))
          throw new Error("Unaudited session-source import: " + url);
        return { url, shortCircuit: true };
      }
      const native = own.has(context.parentURL)
        ? ["node:path", "node:crypto", "node:os"]
        : ["node:path", "node:crypto", "node:os", "node:fs", "node:module", "node:sqlite"];
      if (!native.includes(specifier))
        throw new Error("Unaudited session-source boundary: " + specifier);
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === fsUrl) return { format: "module", source: fsSource, shortCircuit: true };
    if (replacements.has(url))
      return {
        format: "module",
        source: replacements.get(url),
        shortCircuit: true,
      };
    if (own.has(url))
      return {
        format: "module",
        source: stripTypeScriptTypes(readFileSync(new URL(url), "utf8"), {
          mode: "transform",
          sourceUrl: url,
        }),
        shortCircuit: true,
      };
    if (url.startsWith(core) && !bridged.has(url))
      throw new Error("Unaudited session-source load: " + url);
    return nextLoad(url, context);
  },
});
