import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  assertWindowsGitSourceSnapshot,
  captureWindowsGitSources,
} from "../windows-git-source-inventory.mjs";
import { requireWindowsGitSourcePin } from "../../packages/core/dist/sandbox/windows-git-source.js";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

function snapshot(job = "a".repeat(64), recordedJob = job) {
  const thread = "b".repeat(64);
  const provenance = Buffer.from(
    JSON.stringify({
      sharedSource: [
        { product: "windows-sandbox/src/job.rs", productSha256: recordedJob },
        { product: "windows-sandbox/src/proc_thread_attr.rs", productSha256: thread },
      ],
    }),
  );
  const sources = [
    ["windows-git-wasi/source-provenance.json", digest(provenance)],
    ["windows-sandbox/src/job.rs", job],
    ["windows-sandbox/src/proc_thread_attr.rs", thread],
  ];
  return { sources, provenance };
}

test("current Windows Git sources match their pinned provenance", async () => {
  const crate = fileURLToPath(
    new URL("../../packages/core/native/windows-git-wasi/", import.meta.url),
  );
  const actual = await captureWindowsGitSources(crate);
  assertWindowsGitSourceSnapshot(actual, requireWindowsGitSourcePin());
});

test("rejects stale provenance even if a new source pin is calculated", () => {
  const previous = snapshot();
  const changed = snapshot("c".repeat(64), "a".repeat(64));
  assertWindowsGitSourceSnapshot(previous, digest(JSON.stringify(previous.sources)));
  assert.throws(
    () => assertWindowsGitSourceSnapshot(changed, digest(JSON.stringify(changed.sources))),
    /shared-source provenance does not match/u,
  );
});

test("rejects source drift and provenance bytes that do not match the snapshot", () => {
  const previous = snapshot();
  const pin = digest(JSON.stringify(previous.sources));
  const changed = snapshot("c".repeat(64));
  assert.throws(() => assertWindowsGitSourceSnapshot(changed, pin), /sources changed/u);
  assert.throws(
    () => assertWindowsGitSourceSnapshot({ ...previous, provenance: Buffer.from("{}") }, pin),
    /provenance changed during capture/u,
  );
});

test("requires exactly one provenance record for each shared source", () => {
  const original = snapshot();
  const item = JSON.parse(original.provenance.toString("utf8"));
  item.sharedSource[1] = item.sharedSource[0];
  const provenance = Buffer.from(JSON.stringify(item));
  const invalid = {
    sources: [
      ["windows-git-wasi/source-provenance.json", digest(provenance)],
      ...original.sources.slice(1),
    ],
    provenance,
  };
  assert.throws(
    () => assertWindowsGitSourceSnapshot(invalid, digest(JSON.stringify(invalid.sources))),
    /shared-source provenance does not match/u,
  );
});
