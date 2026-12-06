import assert from "node:assert/strict";
import { withImageSessionRuntime } from "./image-session-loader.mjs";
import { imageSubmissionSourcePins, imageSubmissionFixturePins } from "./image-submission-pins.mjs";

// The shared sealed VM remains one implementation; this profile has its own admission pins.
export async function withImageSubmissionRuntime(operation, options = {}) {
  assert.ok(
    Object.keys(imageSubmissionSourcePins).length > 0,
    "DDD26 C source closure is not frozen",
  );
  assert.ok(
    Object.keys(imageSubmissionFixturePins).length > 0,
    "DDD26 C fixture closure is not frozen",
  );
  assert.equal(typeof operation, "function");
  assert.ok(
    Object.keys(options).every((name) => name === "generatorCheck" || name === "protocolArtifact"),
  );
  assert.ok(options.generatorCheck === undefined || typeof options.generatorCheck === "boolean");
  assert.ok(
    options.protocolArtifact === undefined ||
      (typeof options.protocolArtifact === "string" &&
        Buffer.byteLength(options.protocolArtifact) <= 512 * 1024),
  );
  return withImageSessionRuntime(operation, {
    sourcePins: imageSubmissionSourcePins,
    fixturePins: imageSubmissionFixturePins,
    ...options,
  });
}

// Observe the original cause chain without replacing, swallowing or reclassifying a failure.
export function diagnosticImageSubmissionError(t, error) {
  const rows = [],
    seen = new Set();
  const visit = (value, depth) => {
    if (rows.length >= 16 || depth > 4 || seen.has(value)) return;
    if (value && typeof value === "object") seen.add(value);
    const text = typeof value?.stack === "string" ? value.stack : String(value);
    rows.push(text.slice(0, 4096));
    if (value?.cause !== undefined) visit(value.cause, depth + 1);
    if (Array.isArray(value?.errors))
      for (const child of value.errors.slice(0, 16)) visit(child, depth + 1);
  };
  visit(error, 0);
  t.diagnostic("DDD26 C original failure causes:\n" + rows.join("\n---\n"));
  throw error;
}
