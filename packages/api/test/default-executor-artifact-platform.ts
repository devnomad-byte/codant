import { lstat, mkdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type * as Platform from "@codant/core/platform";

/** Substitute only the Windows ACL and broker APIs for an isolated artifact test tree. */
export function windowsFixtureArtifactPlatform(
  platform: typeof Platform,
  dataRoot: () => string | undefined,
) {
  if (process.platform !== "win32") return platform;

  function assertFixturePath(path: string, allowDataRoot: boolean): void {
    const root = dataRoot();
    if (root === undefined || !isAbsolute(path))
      throw new Error("Missing original artifact fixture root");
    if (allowDataRoot && platform.filesystemPathKey(path) === platform.filesystemPathKey(root))
      return;
    const child = relative(join(root, "artifacts"), path);
    if (isAbsolute(child) || child === ".." || child.startsWith(`..${sep}`))
      throw new Error("Private artifact path escaped its fixture root");
  }

  return {
    ...platform,
    assertPrivateRuntimePath: async (path, facts, fd) => {
      assertFixturePath(path, true);
      const current = await lstat(path, { bigint: true });
      if (
        current.isSymbolicLink() ||
        (!current.isDirectory() && (!current.isFile() || current.nlink !== 1n)) ||
        current.dev !== facts.dev ||
        current.ino !== facts.ino ||
        (fd !== undefined && (!Number.isSafeInteger(fd) || fd < 0)) ||
        platform.filesystemPathKey(await realpath(path)) !== platform.filesystemPathKey(path)
      )
        throw new Error("Private artifact fixture identity changed");
    },
    PrivateRuntimeDirectoryCreation: class {
      readonly ready: Promise<Readonly<{ dev: string; ino: string }>>;
      #settled = false;

      constructor(path: string, assertCurrent: () => void) {
        this.ready = Promise.resolve()
          .then(async () => {
            assertCurrent();
            assertFixturePath(path, false);
            const parent = dirname(path);
            const root = dataRoot();
            if (
              root === undefined ||
              platform.filesystemPathKey(parent) !==
                platform.filesystemPathKey(join(root, "artifacts")) ||
              platform.filesystemPathKey(await realpath(parent)) !==
                platform.filesystemPathKey(parent)
            )
              throw new Error("Unexpected parent for a new private artifact fixture");
            assertCurrent();
            await mkdir(path, { mode: 0o700 });
            const facts = await lstat(path, { bigint: true });
            if (!facts.isDirectory() || facts.isSymbolicLink())
              throw new Error("Created artifact fixture is not a directory");
            assertCurrent();
            return Object.freeze({ dev: facts.dev.toString(), ino: facts.ino.toString() });
          })
          .finally(() => {
            this.#settled = true;
          });
        void this.ready.catch(() => undefined);
      }

      async drain(): Promise<void> {
        await Promise.allSettled([this.ready]);
        this.assertSettled();
      }

      assertSettled(): void {
        if (!this.#settled)
          throw new Error("Private artifact fixture is still creating its directory");
      }

      hasClosedInstallationRejection(): boolean {
        this.assertSettled();
        return false;
      }
    },
  } satisfies Omit<typeof Platform, "PrivateRuntimeDirectoryCreation"> & {
    PrivateRuntimeDirectoryCreation: new (
      path: string,
      assertCurrent: () => void,
    ) => Pick<
      InstanceType<typeof Platform.PrivateRuntimeDirectoryCreation>,
      "ready" | "drain" | "assertSettled" | "hasClosedInstallationRejection"
    >;
  };
}
