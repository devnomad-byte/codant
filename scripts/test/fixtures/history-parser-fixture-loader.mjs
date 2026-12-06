// Exact reviewed tokenizer closure. No model, tools, native IO or package scripts.
import { readFileSync } from "node:fs";
import { createRequire, registerHooks, stripTypeScriptTypes } from "node:module";
import { pathToFileURL } from "node:url";

const core = new URL("../../../packages/core/src/", import.meta.url).href;
const require = createRequire(new URL("../../../packages/core/package.json", import.meta.url));
const json = new URL("../../", pathToFileURL(require.resolve("stream-json/core/parser.js")));
const chain = new URL("../", pathToFileURL(require.resolve("stream-chain/defs.js")));
const zod = new URL("./", pathToFileURL(require.resolve("zod/package.json")));
for (const [root, name, version] of [
  [json, "stream-json", "3.7.0"],
  [chain, "stream-chain", "4.2.5"],
  [zod, "zod", "4.6.5"],
])
  if (JSON.parse(readFileSync(new URL("package.json", root), "utf8")).version !== version)
    throw new Error("Tokenizer fixture requires the reviewed exact version: " + name);
const allowed = new Set(
  [
    "stream-json/src/core/parser.js",
    "stream-chain/src/core/index.js",
    "stream-chain/src/defs.js",
    "stream-chain/src/gen.js",
    "stream-chain/src/fun.js",
    "stream-chain/src/exec.js",
    "stream-chain/src/dataSource.js",
    "stream-chain/src/utils/fixUtf8Stream.js",
  ].map(
    (path) =>
      new URL(path.slice(path.indexOf("/") + 1), path.startsWith("stream-json/") ? json : chain)
        .href,
  ),
);
const coreSources = new Set(
  [
    "ant/history-jsonl-filter.ts",
    "ant/history-attachment-filter.ts",
    "context/history-attachment-schema.ts",
  ].map((path) => new URL(path, core).href),
);
const inRuntime = (url) => url?.startsWith(json.href) || url?.startsWith(chain.href);
const exports = new Map(
  [
    ["stream-json/core/parser.js", "stream-json/src/core/parser.js"],
    ["stream-chain/core", "stream-chain/src/core/index.js"],
    ["stream-chain/defs.js", "stream-chain/src/defs.js"],
    ["stream-chain/utils/fixUtf8Stream.js", "stream-chain/src/utils/fixUtf8Stream.js"],
  ].map(([name, path]) => [
    name,
    new URL(path.slice(path.indexOf("/") + 1), path.startsWith("stream-json/") ? json : chain).href,
  ]),
);
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (inRuntime(context.parentURL) || coreSources.has(context.parentURL)) {
      if (exports.has(specifier)) return { url: exports.get(specifier), shortCircuit: true };
      if (specifier === "node:string_decoder" && inRuntime(context.parentURL))
        return nextResolve(specifier, context);
      if (specifier === "zod" && coreSources.has(context.parentURL))
        return { url: new URL("index.js", zod).href, shortCircuit: true };
      if (
        context.parentURL.startsWith(core) &&
        (specifier === "node:crypto" || specifier === "node:path")
      )
        return nextResolve(specifier, context);
      if (specifier.startsWith(".")) {
        const url = new URL(
          coreSources.has(context.parentURL) && specifier.endsWith(".js")
            ? specifier.slice(0, -3) + ".ts"
            : specifier,
          context.parentURL,
        ).href;
        if (allowed.has(url) || coreSources.has(url)) return { url, shortCircuit: true };
      }
      throw new Error("Unaudited tokenizer import: " + specifier);
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (coreSources.has(url))
      return {
        format: "module",
        source: stripTypeScriptTypes(readFileSync(new URL(url), "utf8"), {
          mode: "transform",
          sourceUrl: url,
        }),
        shortCircuit: true,
      };
    if (url.startsWith(core)) throw new Error("Unaudited core parser fixture: " + url);
    if (inRuntime(url)) {
      if (!allowed.has(url)) throw new Error("Unaudited tokenizer source: " + url);
      return { format: "module", source: readFileSync(new URL(url), "utf8"), shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});
