// Only the actual schema generator/protocol and the previously reviewed pure Zod runtime.
import { fixtureDependencyRoot } from "./workspace-dependencies.mjs";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";

const api = new URL("../../../packages/api/src/", import.meta.url).href;
const files = new Set(["generate.ts", "protocol.ts"].map((name) => new URL(name, api).href));
const zod = new URL("index.js", fixtureDependencyRoot("zod")).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (files.has(context.parentURL)) {
      if (specifier === "zod") return { url: zod, shortCircuit: true };
      if (specifier === "./protocol.js")
        return { url: new URL("protocol.ts", api).href, shortCircuit: true };
      if (specifier !== "node:fs/promises") throw new Error("Unaudited generator import");
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (!url.startsWith(api)) return nextLoad(url, context);
    if (!files.has(url)) throw new Error("Unaudited generator source");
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
