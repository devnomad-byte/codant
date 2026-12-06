// Eight real memory modules; every product filesystem operation is an in-memory operation.
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";

export function install(state) {
  const packages = new URL("../../../packages/", import.meta.url);
  const core = new URL("core/src/", packages);
  const allowed = new Set(
    [
      "store",
      "card-file",
      "settings",
      "search-index",
      "summary",
      "scoring",
      "jobs",
      "compaction-trace",
      "scheduler",
    ].map((name) => new URL(`memory/${name}.ts`, core).href),
  );
  const key = Symbol.for("codant.ddd14.usage-retention");
  const previous = globalThis[key];
  const shared = `const s=globalThis[Symbol.for("codant.ddd14.usage-retention")];
    const deny=()=>{s.denied++;throw new Error("Outside usage-retention fixture");};`;
  const replacements = new Map([
    [
      "node:fs/promises",
      `${shared}
      export const mkdir=(...a)=>s.fs.mkdir(...a),mkdtemp=(...a)=>s.fs.mkdtemp(...a);
      export const readdir=(...a)=>s.fs.readdir(...a),stat=(...a)=>s.fs.stat(...a),lstat=stat;
      export const realpath=(...a)=>s.fs.realpath(...a),readFile=(...a)=>s.fs.readFile(...a);
      export const writeFile=(...a)=>s.fs.writeFile(...a),rename=(...a)=>s.fs.rename(...a);
      export const rm=deny,unlink=deny,rmdir=deny,copyFile=deny,appendFile=deny;`,
    ],
    [
      "node:fs",
      `${shared}
      export const existsSync=(...a)=>s.fs.exists(...a),mkdirSync=(...a)=>s.fs.mkdir(...a);
      export const readFileSync=(...a)=>s.fs.readSync(...a);`,
    ],
    [
      "node:module",
      `${shared}
      export const createRequire=()=>specifier=>{
        if(specifier!=="node:sqlite") return deny();
        return {DatabaseSync:s.DatabaseSync};
      };`,
    ],
    ["node:os", `${shared} export const homedir=deny;`],
    ["../bus/command-draft.js", "export class BusStorageError extends Error {}"],
  ]);
  const virtual = new Map(
    [...replacements].map(([name, source], index) => [
      name,
      { url: `codant:usage-retention:${index}`, source },
    ]),
  );
  const sources = new Map([...virtual.values()].map(({ url, source }) => [url, source]));
  globalThis[key] = state;
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (allowed.has(context.parentURL)) {
        const replacement = virtual.get(specifier);
        if (replacement) return { url: replacement.url, shortCircuit: true };
        if (specifier.startsWith(".") && specifier.endsWith(".js")) {
          const url = new URL(specifier.slice(0, -3) + ".ts", context.parentURL).href;
          if (allowed.has(url)) return { url, shortCircuit: true };
        }
        if (specifier !== "node:path" && specifier !== "node:crypto")
          throw new Error("Unaudited usage-retention import: " + specifier);
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (sources.has(url))
        return { format: "module", source: sources.get(url), shortCircuit: true };
      if (!url.startsWith(packages.href)) return nextLoad(url, context);
      if (!allowed.has(url)) throw new Error("Unaudited usage-retention source: " + url);
      state.loaded.add(url);
      return {
        format: "module",
        shortCircuit: true,
        source: stripTypeScriptTypes(readFileSync(new URL(url), "utf8"), {
          mode: "transform",
          sourceUrl: url,
        }),
      };
    },
  });
  return {
    core,
    allowed,
    restore() {
      hook.deregister();
      if (previous === undefined) delete globalThis[key];
      else globalThis[key] = previous;
    },
  };
}
