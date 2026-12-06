import { z } from "zod";

import { nativeExecutableBits } from "../platform.js";
import {
  makeSkillBundle,
  SKILL_PACKAGE_LIMITS,
  skillAssetDigest,
  SkillPackageError,
  validSkillPackagePath,
} from "./bundle.js";
import type { SkillBundle } from "./bundle.js";

const fileMode = z.strictObject({
  path: z.string().refine(validSkillPackagePath),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  bytes: z.number().int().min(0).max(SKILL_PACKAGE_LIMITS.fileBytes),
  executable: z.boolean(),
});
export const skillBundleModesSchema = z
  .strictObject({
    version: z.literal(1),
    bundleVersion: z.string().regex(/^[a-f0-9]{64}$/),
    files: z.array(fileMode).max(SKILL_PACKAGE_LIMITS.entries),
  })
  .superRefine((value, context) => {
    const paths = new Set<string>();
    let bytes = 0;
    for (const file of value.files) {
      const key = file.path.toLowerCase();
      if (paths.has(key)) context.addIssue({ code: "custom", message: "Mode path collision" });
      paths.add(key);
      bytes += file.bytes;
    }
    if (bytes > SKILL_PACKAGE_LIMITS.totalBytes)
      context.addIssue({ code: "custom", message: "Mode package limit" });
  });
export type SkillBundleFileMode = z.infer<typeof fileMode>;

/** This proof stays outside the package; no hidden asset changes its original version. */
export function skillBundleFileModes(bundle: SkillBundle): readonly SkillBundleFileMode[] {
  if (makeSkillBundle(bundle.entries).version !== bundle.version)
    throw new SkillPackageError("mode-source-changed");
  return Object.freeze(
    bundle.entries.flatMap((entry) =>
      entry.kind === "directory"
        ? []
        : [
            Object.freeze({
              path: entry.path,
              digest: skillAssetDigest(entry.content),
              bytes: entry.content.length,
              executable: entry.executable,
            }),
          ],
    ),
  );
}

/** A portable source mode describes matching bytes; it never grants execution authority. */
export function skillPackageExecutable(
  path: string,
  content: Buffer,
  nativeMode: bigint,
  proofs: readonly SkillBundleFileMode[] = [],
): boolean {
  if (nativeExecutableBits()) return (nativeMode & 0o111n) !== 0n;
  const proof = proofs.find((entry) => entry.path === path);
  return proof !== undefined &&
    proof.bytes === content.length &&
    proof.digest === skillAssetDigest(content)
    ? proof.executable
    : false;
}
