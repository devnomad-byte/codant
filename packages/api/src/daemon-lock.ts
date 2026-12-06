import { lstat, open, readFile, unlink } from "node:fs/promises";
import { createConnection } from "node:net";
import { acquireWindowsDaemonLock } from "@codant/core/platform";
import type { RuntimePaths } from "@codant/core/platform";

interface DaemonLock {
  release(): Promise<void>;
}

function endpointIsAbsent(endpoint: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection(endpoint);
    let absent = false;
    let settled = false;
    const finish = (missing: boolean): void => {
      if (settled) return;
      settled = true;
      absent = missing;
      socket.destroy();
    };
    const timer = setTimeout(() => finish(false), 1000);
    socket.on("error", (error: NodeJS.ErrnoException) => finish(error.code === "ENOENT"));
    socket.once("connect", () => finish(false));
    socket.once("close", () => {
      clearTimeout(timer);
      resolve(absent);
    });
  });
}

export function acquireRuntimeDaemonLock(
  paths: RuntimePaths,
  owner: string,
  recoverUnknown: boolean,
): Promise<DaemonLock> {
  return process.platform === "win32"
    ? acquireWindowsDaemonLock(paths.directory, owner, recoverUnknown, () =>
        endpointIsAbsent(paths.endpoint),
      )
    : acquireDaemonLock(paths, owner);
}

/** Publish the original owner and release only the file this instance created. */
export async function acquireDaemonLock(paths: RuntimePaths, owner: string): Promise<DaemonLock> {
  const lock = await open(paths.lock, "wx", 0o600).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      throw new Error(
        `Daemon lock exists: ${paths.lock}. Check the running serve process before removing a stale lock.`,
      );
    }
    throw error;
  });
  const identity = await lock.stat().catch(async (error: unknown) => {
    await lock.close().catch(() => undefined);
    throw error;
  });
  const release = async (partial = false): Promise<void> => {
    await lock.close();
    try {
      const current = await lstat(paths.lock);
      if (
        !current.isSymbolicLink() &&
        current.dev === identity.dev &&
        current.ino === identity.ino
      ) {
        const content = await readFile(paths.lock, "utf8");
        if (content === owner || (partial && owner.startsWith(content))) await unlink(paths.lock);
      }
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
  };
  try {
    await lock.writeFile(owner, "utf8");
  } catch (error) {
    await release(true).catch(() => undefined);
    throw error;
  }
  try {
    // Windows can preserve the new file's length without the buffered owner bytes after a reset.
    await lock.sync();
  } catch (error) {
    await release().catch(() => undefined);
    throw error;
  }
  return { release };
}
