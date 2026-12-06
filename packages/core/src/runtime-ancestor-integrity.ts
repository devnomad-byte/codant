import type { BigIntStats } from "node:fs";
import { isAbsolute } from "node:path";

/** Check whether another identity can replace a runtime ancestor; this is not a privacy check. */
export async function assertRuntimeAncestorIntegrity(
  path: string,
  facts: BigIntStats,
): Promise<void> {
  if (
    !isAbsolute(path) ||
    path.includes("\0") ||
    !facts.isDirectory() ||
    facts.isSymbolicLink() ||
    (process.platform === "win32" && /^\\\\(?!\?\\[a-z]:\\)/iu.test(path))
  )
    throw new Error("Runtime ancestor is not a local original directory");
  if (process.platform === "win32") {
    const { assertWindowsInstallationIntegrity } = await import("./runtime-privacy-win32.js");
    assertWindowsInstallationIntegrity(path, true, true);
    return;
  }
  const uid = process.getuid?.();
  if (
    (process.platform !== "linux" && process.platform !== "darwin") ||
    uid === undefined ||
    (facts.uid !== 0n && facts.uid !== BigInt(uid)) ||
    (facts.mode & 0o022n) !== 0n
  )
    throw new Error("Runtime ancestor allows untrusted replacement");
  if (process.platform === "darwin") {
    const { assertDarwinRuntimePrivacy } = await import("./runtime-privacy-darwin.js");
    assertDarwinRuntimePrivacy(path);
  }
}
