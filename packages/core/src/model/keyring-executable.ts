import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";

import { resolveWindowsPowerShell } from "../windows-powershell.js";

import { KeyringOperationError } from "./keyring-common.js";
import type { KeyringOperation } from "./keyring-common.js";

/** System-owned executable only; never a PATH hit in the current project. */
export async function resolveSecretTool(operation: KeyringOperation): Promise<string> {
  for (const candidate of ["/usr/bin/secret-tool", "/bin/secret-tool"]) {
    let executable: string;
    try {
      executable = await realpath(candidate);
    } catch (cause: unknown) {
      if (typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ENOENT")
        continue;
      throw new KeyringOperationError("unavailable", operation);
    }
    if (!isAbsolute(executable)) throw new KeyringOperationError("unavailable", operation);
    let path = executable;
    for (;;) {
      const facts = await lstat(path, { bigint: true }).catch(() => {
        throw new KeyringOperationError("unavailable", operation);
      });
      if (
        facts.isSymbolicLink() ||
        facts.uid !== 0n ||
        (facts.mode & 0o022n) !== 0n ||
        (path === executable
          ? !facts.isFile() || (facts.mode & 0o111n) === 0n
          : !facts.isDirectory())
      )
        throw new KeyringOperationError("unavailable", operation);
      const parent = dirname(path);
      if (parent === path) break;
      path = parent;
    }
    return executable;
  }
  throw new KeyringOperationError("unavailable", operation);
}

/** Fixed host Windows directory; no PATH lookup or caller supplied program. */
export async function resolveVaultPowerShell(
  operation: KeyringOperation,
): Promise<Readonly<{ executable: string; systemRoot: string }>> {
  try {
    return await resolveWindowsPowerShell();
  } catch {
    throw new KeyringOperationError("unavailable", operation);
  }
}
