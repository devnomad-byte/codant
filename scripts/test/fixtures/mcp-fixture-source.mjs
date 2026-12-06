import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export function readPinned(file, pin, maximum) {
  const info = lstatSync(file);
  assert.ok(info.isFile() && !info.isSymbolicLink() && info.size <= maximum);
  const raw = readFileSync(file);
  assert.equal(raw.length, info.size);
  assert.equal(createHash("sha256").update(raw).digest("hex"), pin, String(file));
  return raw.toString("utf8");
}

export function createPinnedSourceCompiler({ repo, sourcePins, sourcePathPattern, ts, deny }) {
  const sources = new Map();
  let sourceBytes = 0;

  function compileSource(url) {
    if (sources.has(url)) return sources.get(url);
    const relative = url.slice(repo.href.length);
    if (!url.startsWith(repo.href) || !Object.hasOwn(sourcePins, relative))
      return deny("unreviewed source " + url);
    assert.match(relative, sourcePathPattern);
    const file = new URL(url);
    const raw = readPinned(file, sourcePins[relative], 128 * 1024);
    sourceBytes += Buffer.byteLength(raw);
    assert.ok(sourceBytes <= 8 * 1024 * 1024);
    const originalWrites = new Map();
    try {
      for (const name of ["writeFile", "deleteFile", "createDirectory"]) {
        originalWrites.set(name, ts.sys[name]);
        ts.sys[name] = () => deny("compiler " + name);
      }
      const output = ts.transpileModule(raw, {
        fileName: fileURLToPath(file),
        reportDiagnostics: true,
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      });
      assert.equal(
        output.diagnostics?.filter((row) => row.category === ts.DiagnosticCategory.Error).length ??
          0,
        0,
        relative,
      );
      sources.set(url, output.outputText);
      return output.outputText;
    } finally {
      for (const [name, value] of originalWrites) ts.sys[name] = value;
    }
  }

  return { sources, compileSource };
}
