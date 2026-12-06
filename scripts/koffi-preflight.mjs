/** Fail early when pnpm skipped a platform-specific optional runtime dependency. */
import { lstat, open, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

export async function preflightKoffi(root, platform = process.platform, arch = process.arch) {
  if (platform !== "win32" && platform !== "darwin") return;
  if (arch !== "x64" && arch !== "arm64") throw new Error("Unsupported native FFI target");

  const packageName = `@koromix/koffi-${platform}-${arch}`;
  let nativeEntry;
  try {
    const repository = await realpath(root);
    const insideRepository = (path) => {
      const part = relative(repository, path);
      return part !== ".." && !part.startsWith(".." + sep) && !isAbsolute(part);
    };
    const requireCore = createRequire(join(root, "packages/core/package.json"));
    const entry = await realpath(requireCore.resolve("koffi"));
    nativeEntry = await realpath(createRequire(entry).resolve(packageName));
    if (!insideRepository(entry) || !insideRepository(nativeEntry))
      throw new Error("Koffi dependencies must resolve within the repository");
    // Koffi itself loads the sibling of its package, so it must be the same
    // target that the packager resolves through Node's module lookup.
    const sibling = await realpath(join(dirname(dirname(entry)), packageName, "index.js"));
    if (nativeEntry !== sibling) throw new Error("Koffi runtime and packaging paths differ");
    const binary = join(dirname(nativeEntry), `${platform}_${arch}`, "koffi.node");
    if (!insideRepository(await realpath(binary)))
      throw new Error("Koffi native binary must resolve within the repository");
    const facts = await lstat(binary);
    if (!facts.isFile() || facts.size === 0)
      throw new Error("Koffi native binary is not a non-empty regular file");
    const file = await open(binary, "r");
    try {
      const opened = await file.stat();
      if (!opened.isFile() || opened.dev !== facts.dev || opened.ino !== facts.ino)
        throw new Error("Koffi native binary changed while opening");
      const { bytesRead } = await file.read(Buffer.alloc(1), 0, 1, 0);
      if (bytesRead !== 1) throw new Error("Koffi native binary is empty");
    } finally {
      await file.close();
    }
  } catch (cause) {
    if (cause?.code === "MODULE_NOT_FOUND" || cause?.code === "ENOENT")
      throw new Error(
        `Missing koffi, ${packageName}, or its native binary. Restore the locked dependency ` +
          "for this platform and run pnpm install again before building.",
        { cause },
      );
    throw cause;
  }
}
