import { registerHooks } from "node:module";

await import("./session-fixture-loader.mjs");
const core = new URL("../../../packages/core/src/", import.meta.url).href;
const virtual = "codant:ddd11-read-only-fs-fixture";
export const faults = new Map();
export const calls = [];
globalThis[Symbol.for("codant.ddd11.read-only-fs")] = { faults, calls };
const source = `
  import * as fs from "node:fs/promises";
  export { mkdir, rename, writeFile } from "node:fs/promises";
  export function copyFile() { throw new Error("Snapshot copying is outside this read-only fixture"); }
  const {faults, calls} = globalThis[Symbol.for("codant.ddd11.read-only-fs")];
  async function read(method, args) {
    const key = method + ":" + String(args[0]);
    calls.push(key);
    const fault = faults.get(key);
    if (typeof fault === "function") return fault(...args);
    if (fault !== undefined) throw fault;
    return fs[method](...args);
  }
  export const readdir = (...args) => read("readdir", args);
  export const opendir = (...args) => read("opendir", args);
  export const stat = (...args) => read("stat", args);
  export const lstat = (...args) => read("lstat", args);
  export const realpath = (...args) => read("realpath", args);
  export const readFile = (...args) => read("readFile", args);
  export async function open(path, flags, ...args) {
    const handle = await fs.open(path, flags, ...args);
    if (flags !== "r") return handle;
    calls.push("openR:" + String(path));
    return new Proxy(handle, {
      get(target, property) {
        if (property === "close") return async (...args) => {
          const wasOpen = target.fd >= 0;
          await target.close(...args); // A fixture fault never prevents the actual close.
          const key = "closeR:" + String(path);
          calls.push((wasOpen ? "closeR:" : "closeRetry:") + String(path));
          const fault = faults.get(key);
          if (typeof fault === "function") return fault(target);
          if (fault !== undefined) throw fault;
        };
        if (property === "stat") return async (...args) => {
          const key = "readStat:" + String(path);
          calls.push(key);
          const fault = faults.get(key);
          if (typeof fault === "function") return fault(target, ...args);
          if (fault !== undefined) throw fault;
          return target.stat(...args);
        };
        if (property === "read") return async (...args) => {
          const key = "readChunk:" + String(path);
          calls.push(key);
          const fault = faults.get(key);
          if (typeof fault === "function") return fault(target, ...args);
          if (fault !== undefined) throw fault;
          return target.read(...args);
        };
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      }
    });
  }
`;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "node:fs/promises" && context.parentURL?.startsWith(core))
      return { url: virtual, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === virtual) return { format: "module", source, shortCircuit: true };
    return nextLoad(url, context);
  },
});
