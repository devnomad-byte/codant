// DDD12 S9: actual Store/Pipeline/card-file, native fixture writes and memory SQLite.
// No daemon, model adapter, process, tool or native deletion can enter this closure.
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { fixture } from "./memory-controls-fixture-loader.mjs";
export { fixture };

const core = new URL("../../../packages/core/src/", import.meta.url).href;
const api = new URL("../../../packages/api/src/", import.meta.url).href;
const cardFile = new URL("memory/card-file.ts", core).href;
const critical = new URL("bus/command-draft.ts", core).href;
const allowed = new Set(
  [
    "store",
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
    "card-file",
  ].map((name) => new URL("memory/" + name + ".ts", core).href),
);
allowed.add(critical);
allowed.add(new URL("model/types.ts", core).href);
const key = "codant.ddd12.memory-consolidation";
export const consolidationFixture = {
  writes: [],
  renames: [],
  denied: [],
  beforeWrite: undefined,
  afterWrite: undefined,
  beforeRename: undefined,
};
globalThis[Symbol.for(key)] = consolidationFixture;
const fsUrl = "codant:memory-consolidation-fs";
const fsSource = `
  import {writeFile as write,rename as move} from "codant:control-fs";
  export * from "codant:control-fs";
  const audit=globalThis[Symbol.for(${JSON.stringify(key)})];
  export async function writeFile(path,...args){
    audit.writes.push({path:String(path),args});
    await audit.beforeWrite?.(path,...args);
    const result=await write(path,...args);
    await audit.afterWrite?.(path,...args);
    return result;
  }
  export async function rename(from,to){
    audit.renames.push({from:String(from),to:String(to)});
    await audit.beforeRename?.(from,to);
    return move(from,to);
  }
  export function rm(){
    audit.denied.push("rm");
    throw new Error("Native or virtual deletion must never be attempted");
  }
`;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === fsUrl) return { url: fsUrl, shortCircuit: true };
    if (allowed.has(context.parentURL)) {
      if (specifier === "zod" && context.parentURL === new URL("memory/audit-record.ts", core).href)
        return nextResolve(specifier, context);
      if (specifier === "node:fs/promises") return { url: fsUrl, shortCircuit: true };
      if (context.parentURL === critical && specifier === "codant:control-bus")
        return nextResolve(specifier, context);
      if (specifier.startsWith(".") && specifier.endsWith(".js")) {
        const url = new URL(specifier.slice(0, -3) + ".ts", context.parentURL).href;
        if (!allowed.has(url)) throw new Error("Unaudited consolidation source: " + url);
        return { url, shortCircuit: true };
      }
      if (
        !["node:path", "node:crypto", "node:os", "node:fs", "node:module", "node:sqlite"].includes(
          specifier,
        )
      )
        throw new Error("Unaudited consolidation boundary: " + specifier);
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === fsUrl) return { format: "module", source: fsSource, shortCircuit: true };
    if (url === cardFile)
      return {
        format: "module",
        source: stripTypeScriptTypes(readFileSync(new URL(url), "utf8"), {
          mode: "transform",
          sourceUrl: url,
        }),
        shortCircuit: true,
      };
    if ((url.startsWith(core) || url.startsWith(api)) && !allowed.has(url))
      throw new Error("Unaudited consolidation load: " + url);
    return nextLoad(url, context);
  },
});
