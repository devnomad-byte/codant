/** Check before compilation, while leaving final publication to the native builder. */
import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export async function vacantWindowsNativeOutput(root, arch) {
  const destination = join(root, "packages/core/dist/native", `windows-${arch}`);
  const occupied = `Windows native output already exists at ${destination}. Use a fresh trusted build directory.`;
  const existing = await lstat(destination).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (existing !== undefined) throw new Error(occupied);
  return { destination, occupied };
}

export async function checkHostWindowsNativeOutput() {
  if (process.platform !== "win32") return;
  // Clipboard and desktop builds require the aggregate build's host architecture.
  const root = await realpath(fileURLToPath(new URL("../", import.meta.url)));
  await vacantWindowsNativeOutput(root, process.arch);
}

if (import.meta.main) await checkHostWindowsNativeOutput();
