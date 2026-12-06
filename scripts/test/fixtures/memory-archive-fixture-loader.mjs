// Actual memory code and Markdown IO; SQLite uses the real engine in memory only.
import { fixtureDependencyRoot } from "./workspace-dependencies.mjs";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";

const core = new URL("../../../packages/core/src/", import.meta.url).href;
const allowed = new Set(
  [
    "memory/store.ts",
    "memory/card-file.ts",
    "memory/settings.ts",
    "memory/search-index.ts",
    "memory/summary.ts",
    "memory/scoring.ts",
    "memory/jobs.ts",
    "memory/compaction-trace.ts",
    "memory/pipeline.ts",
    "memory/session-source.ts",
    "memory/workspace.ts",
    "memory/audit-record.ts",
    "model/types.ts",
  ].map((file) => new URL(file, core).href),
);
const critical = new URL("bus/command-draft.ts", core).href;
export const fixture = { root: "", faults: new Map(), calls: [], databases: new Set() };
globalThis[Symbol.for("codant.ddd12.archive-fixture")] = fixture;
const shared = `
 const fixture = globalThis[Symbol.for("codant.ddd12.archive-fixture")];
 function inside(path) {
   const part = relative(resolve(fixture.root), resolve(String(path)));
   if (!fixture.root || part === ".." || part.startsWith(".." + sep) || isAbsolute(part))
     throw new Error("Fixture path escapes dedicated root");
 }
`;
const promises = `
 import * as fs from "node:fs/promises";
 import {relative, resolve, sep, isAbsolute} from "node:path";
 ${shared}
 async function call(method, args) {
   inside(args[0]); if(method === "rename") inside(args[1]);
   const key = method + ":" + String(args[0]); fixture.calls.push(key);
   const fault = fixture.faults.get(key);
   if(typeof fault === "function") return fault(...args);
   if(fault) throw fault;
   return fs[method](...args);
 }
 export const mkdir=(...a)=>call("mkdir",a), mkdtemp=(...a)=>call("mkdtemp",a);
 export const readdir=(...a)=>call("readdir",a), stat=(...a)=>call("stat",a);
 export const lstat=(...a)=>call("lstat",a), realpath=(...a)=>call("realpath",a);
 export const readFile=(...a)=>call("readFile",a), writeFile=(...a)=>call("writeFile",a);
 export const rename=(...a)=>call("rename",a);
 export function appendFile(){throw new Error("Audit writes are outside these five archive cases");}
 export function open(){throw new Error("Audit descriptors are outside these archive cases");}
 export function rm(){throw new Error("Deletion is outside this fixture; never invoke it");}
`;
const sync = `
 import * as fs from "node:fs";
 import {relative, resolve, sep, isAbsolute} from "node:path";
 ${shared}
 export function existsSync(path){inside(path); return fs.existsSync(path);}
 export function mkdirSync(path,...args){inside(path); return fs.mkdirSync(path,...args);}
 export function readFileSync(path,...args){inside(path); return fs.readFileSync(path,...args);}
`;
const sqlite = `
 import {DatabaseSync as NativeDatabase} from "node:sqlite";
 const fixture=globalThis[Symbol.for("codant.ddd12.archive-fixture")];
 export class DatabaseSync {
   constructor() {
     const db=new NativeDatabase(":memory:"); fixture.databases.add(db);
     return new Proxy(db,{get(target,key){
       if(key === "prepare") return sql => {
         const statement=target.prepare(sql);
         return new Proxy(statement,{get(stmt,method){
           const value=Reflect.get(stmt,method,stmt);
           if(method === "run") return (...args) => {
             const fault=fixture.faults.get("sql:"+sql); if(fault) throw fault;
             return value.apply(stmt,args);
           };
           return typeof value === "function" ? value.bind(stmt) : value;
         }});
       };
       const value=Reflect.get(target,key,target);
       return typeof value === "function" ? value.bind(target) : value;
     }});
   }
 }
`;
const sources = new Map([
  ["codant:ddd12-fs-promises", promises],
  ["codant:ddd12-fs-sync", sync],
  ["codant:ddd12-memory-sqlite", sqlite],
]);
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (allowed.has(context.parentURL)) {
      if (specifier === "zod" && context.parentURL === new URL("memory/audit-record.ts", core).href)
        return {
          url: new URL("index.js", fixtureDependencyRoot("zod")).href,
          shortCircuit: true,
        };
      if (specifier === "node:fs/promises")
        return { url: "codant:ddd12-fs-promises", shortCircuit: true };
      if (specifier === "node:fs") return { url: "codant:ddd12-fs-sync", shortCircuit: true };
      if (specifier === "node:sqlite")
        return { url: "codant:ddd12-memory-sqlite", shortCircuit: true };
      if (specifier.startsWith(".") && specifier.endsWith(".js"))
        return {
          url: new URL(specifier.slice(0, -3) + ".ts", context.parentURL).href,
          shortCircuit: true,
        };
      if (!specifier.startsWith("node:")) throw new Error("Unaudited memory fixture import");
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (sources.has(url)) return { format: "module", source: sources.get(url), shortCircuit: true };
    if (url === critical)
      return {
        format: "module",
        source: "export class BusStorageError extends Error {}",
        shortCircuit: true,
      };
    if (!url.startsWith(core)) return nextLoad(url, context);
    if (!allowed.has(url)) throw new Error("Unaudited memory fixture source");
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
