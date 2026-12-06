import { createHash } from "node:crypto";

/** Identify the same executable and startup files across Windows delivery channels. */
export async function windowsPackageIdentity(nativeDirectory, readDigest) {
  const paths = [
    "payload/codant.exe",
    `payload/native/${nativeDirectory}/manifest.json`,
    "payload/checker-runtime/manifest.json",
    "msi-launcher.cjs",
    "start-codant.cjs",
  ];
  const digests = await Promise.all(paths.map((path) => readDigest(path)));
  for (const [index, digest] of digests.entries()) {
    if (typeof digest !== "string" || !/^[a-f0-9]{64}$/u.test(digest))
      throw new Error(`Missing or invalid Windows package digest: ${paths[index]}`);
  }
  return createHash("sha256").update(digests.join("\n")).digest("hex");
}
