// The current event protocol uses the same fixed official Zod graph as Skills fixtures.
// Capture source only; evaluation stays in the caller's explicit VM graph.
import { fixtureDependencyRoot } from "./workspace-dependencies.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export const searchZodRoot = new URL(fixtureDependencyRoot("zod").href);
export function searchSchemaSources() {
  const hash = (value) => createHash("sha256").update(value).digest("hex");
  const sources = new Map();
  const capture = (url) => {
    if (sources.has(url)) return;
    assert.ok(url.startsWith(searchZodRoot.href) && url.endsWith(".js") && sources.size < 128);
    const raw = readFileSync(new URL(url), "utf8");
    assert.ok(Buffer.byteLength(raw) < 512 * 1024);
    sources.set(url, raw);
    for (const match of raw.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s*"([^"]+)"/gm)) {
      assert.ok(match[1].startsWith("."));
      capture(new URL(match[1], url).href);
    }
  };
  assert.equal(
    JSON.parse(readFileSync(new URL("package.json", searchZodRoot), "utf8")).version,
    "4.6.5",
  );
  capture(new URL("index.js", searchZodRoot).href);
  assert.equal(sources.size, 95);
  assert.equal(
    hash(
      [...sources]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([url, raw]) => url.slice(searchZodRoot.href.length) + "\0" + hash(raw) + "\n")
        .join(""),
    ),
    "90854eeda363fe22cabc1c3de1fd41f59ca3c795a43be73a71c9c968cf830e69",
  );
  return sources;
}
