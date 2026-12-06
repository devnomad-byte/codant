// Path admission for the two existing MapFS fixtures; no real filesystem calls.
import assert from "node:assert/strict";
import path from "node:path";

export function feedbackHistory(state, directory, sessionId) {
  const id = () => sessionId();
  const relative = (name) => path.relative(directory, name).split(path.sep);
  const sessionName = (value) =>
    value === id() ||
    (value.startsWith(id() + ".arc-") && /^[1-9]\d*$/.test(value.slice(id().length + 5)));
  const segmentName = (value) => value === "index" || /^\d{10}-\d{4}-\d{2}-\d{2}$/.test(value);
  function directoryAllowed(name) {
    const p = relative(name);
    if (p[0] !== ".segments") return false;
    return (
      p.length === 1 ||
      (sessionName(p[1]) &&
        (p.length === 2 ||
          (p[2] === ".writes" && (p.length === 3 || (p.length === 4 && segmentName(p[3]))))))
    );
  }
  function fileAllowed(name) {
    const p = relative(name);
    if (p.length === 1 && p[0].endsWith(".jsonl") && sessionName(p[0].slice(0, -6))) {
      state.allowed.add(name);
      return true;
    }
    const accepted =
      p[0] === ".segments" &&
      sessionName(p[1] ?? "") &&
      ((p.length === 3 && p[2].endsWith(".jsonl") && segmentName(p[2].slice(0, -6))) ||
        (p.length === 5 &&
          p[2] === ".writes" &&
          segmentName(p[3]) &&
          /^[0-9a-f-]{36}\.(?:json|done)$/.test(p[4])));
    if (accepted) state.allowed.add(name);
    return accepted;
  }
  function kind(name, fallback) {
    if (!fileAllowed(name)) return fallback;
    const parts = relative(name);
    if (parts.length === 1) return parts[0] === id() + ".jsonl" ? "raw" : "archive";
    if (parts.length === 3) return parts[2] === "index.jsonl" ? "index" : "raw";
    // Index transactions are independent of the original message transaction fault injection.
    if (parts[3] === "index") return "index";
    return name.endsWith(".done") ? "done" : "intent";
  }
  function bytes() {
    const base = path.join(directory, id() + ".jsonl");
    const segments = path.join(directory, ".segments", id());
    const rows = [...state.files]
      .filter(([name]) => path.dirname(name) === segments && /^\d{10}-/.test(path.basename(name)))
      .sort(([a], [b]) => a.localeCompare(b));
    const parts = [
      state.files.get(base)?.bytes ?? Buffer.alloc(0),
      ...rows.map(([, cell]) => cell.bytes),
    ];
    assert.ok(parts.reduce((total, part) => total + part.length, 0) <= 4 * 1024 * 1024);
    return Buffer.concat(parts);
  }
  return { directoryAllowed, fileAllowed, kind, bytes };
}
