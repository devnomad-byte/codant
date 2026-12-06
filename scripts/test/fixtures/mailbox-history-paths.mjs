// Names belong only to the two registered RAM sessions; no host filesystem access.
import assert from "node:assert/strict";
import * as path from "node:path";
export function mailboxHistoryPaths(root, storage) {
  const classify = (name) => {
    const relative = path.relative(root, name).replaceAll(path.sep, "/");
    if (relative.startsWith("../") || path.isAbsolute(relative)) return undefined;
    const parts = relative.split("/");
    if (parts[0] !== ".segments") return undefined;
    if (parts.length === 1) return "directory";
    if (!storage.has(parts[1])) return undefined;
    if (parts.length === 2) return "directory";
    const physical = (part) => part === "index" || /^\d{10}-\d{4}-\d{2}-\d{2}$/.test(part);
    if (parts.length === 3 && parts[2].endsWith(".jsonl") && physical(parts[2].slice(0, -6)))
      return "file";
    if (parts[2] !== ".writes") return undefined;
    if (parts.length === 3 || (parts.length === 4 && physical(parts[3]))) return "directory";
    if (parts.length === 5 && physical(parts[3]) && /^[0-9a-f-]{36}\.(json|done)$/.test(parts[4]))
      return "file";
    return undefined;
  };
  return {
    classify,
    read(files, id) {
      const stored = storage.get(id);
      assert.ok(stored);
      const index = files.get(path.join(root, ".segments", id, "index.jsonl"));
      if (!index) return files.get(stored.raw)?.bytes.toString("utf8") ?? "";
      const segments = new Map();
      for (const line of index.bytes.toString("utf8").trimEnd().split("\n")) {
        const segment = JSON.parse(line);
        assert.equal(segment.kind, "segment");
        segments.set(segment.sequence, segment);
      }
      assert.ok(segments.size <= 8);
      return [...segments]
        .sort(([a], [b]) => a - b)
        .map(([sequence, part]) => {
          const name =
            sequence === 0
              ? stored.raw
              : path.join(
                  root,
                  ".segments",
                  id,
                  String(sequence).padStart(10, "0") + "-" + part.day + ".jsonl",
                );
          const data = files.get(name)?.bytes;
          assert.ok(data && data.length >= part.bytes);
          return data.subarray(0, part.bytes).toString("utf8");
        })
        .join("");
    },
  };
}
