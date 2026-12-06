/** DDD31 S5: explicit create-only local delivery, never overwrite a dist folder or invoke vsce. */
import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { prepareDeliveryAssets } from "./delivery-assets.mjs";
import { bundleExtensionSources } from "./delivery-bundle.mjs";
import { DeliveryOutputError, writeNewDelivery } from "./delivery-output.mjs";
import { createLocalVsix } from "./delivery-vsix.mjs";

function options(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--vsix" && result.vsix === undefined) {
      result.vsix = true;
      continue;
    }
    if (
      !["--output", "--target", "--publisher"].includes(flag) ||
      result[flag.slice(2)] !== undefined ||
      typeof argv[index + 1] !== "string" ||
      argv[index + 1].startsWith("--")
    )
      throw new Error("Use unique --output, --target, --publisher and optional --vsix");
    result[flag.slice(2)] = argv[++index];
  }
  if (!result.output || !result.target || !result.publisher)
    throw new Error(
      "Specify new absolute --output, installed native --target and local --publisher",
    );
  return result;
}
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
try {
  const [major, minor, patch] = process.versions.node.split(".").map(Number);
  if (!(major === 24 || (major === 22 && (minor > 22 || (minor === 22 && patch >= 1)))))
    throw new Error("Delivery requires Node 22.22.1+ within 22.x, or 24.x");
  const config = options(process.argv.slice(2));
  const extensionRoot = dirname(fileURLToPath(import.meta.url));
  // Missing native payload/license fails here, before compiler invocation or output creation.
  const assets = await prepareDeliveryAssets(extensionRoot, config.target, config.publisher);
  const compiled = await bundleExtensionSources(extensionRoot);
  const files = [...assets.files, ...compiled.files];
  const report = {
    version: 1,
    target: config.target,
    publisher: config.publisher,
    compiler: compiled.compiler,
    sourceManifests: compiled.manifests,
    sources: compiled.sources,
    graphs: compiled.graphs,
    files: files.map(({ path, sha256, source, sourceSha256, bytes }) => ({
      path,
      sha256,
      source,
      sourceSha256,
      bytes: bytes.length,
    })),
    acceptance:
      "Captured bytes and bundle/package content only; native loading, VS Code host and cross-platform execution require separate acceptance",
  };
  if (config.vsix) {
    const bytes = createLocalVsix(files, assets.manifest, config.target);
    files.push({
      path: "codant-vscode-0.1.0-" + config.target + ".vsix",
      bytes,
      sha256: hash(bytes),
    });
  }
  const reportBytes = Buffer.from(JSON.stringify(report, null, 2) + "\n");
  if (reportBytes.length > 2 * 1024 * 1024)
    throw new Error("Build provenance exceeds fixed report budget");
  files.push({ path: "build-report.json", bytes: reportBytes, sha256: hash(reportBytes) });
  const delivered = await writeNewDelivery(config.output, files);
  process.stdout.write(JSON.stringify({ status: "complete", ...delivered }) + "\n");
} catch (error) {
  const owner = error instanceof DeliveryOutputError ? error.outputOwner : null;
  process.stderr.write(
    JSON.stringify({
      status: "failed",
      message: error instanceof Error ? error.message : "Unknown delivery failure",
      output: owner?.path ?? null,
      outputPhase: owner?.phase ?? "not_created",
      retainedFiles: owner?.createdFiles.length ?? 0,
    }) + "\n",
  );
  process.exitCode = 1;
}
