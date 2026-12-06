import { lstat, realpath } from "node:fs/promises";
import { join, win32 } from "node:path";

import { loadKoffi } from "./native-koffi.js";

/** Fixed host Windows directory; no PATH lookup or caller supplied program. */
export async function resolveWindowsPowerShell(): Promise<
  Readonly<{ executable: string; systemRoot: string }>
> {
  // kernel32 is already OS-loaded/KnownDLL in this Windows process, never a PATH/app DLL.
  const koffi = loadKoffi();
  const library = koffi.load("kernel32.dll", { global: false });
  const getSystemDirectory = library.func("__stdcall", "GetSystemDirectoryW", "uint", [
    "void *",
    "uint",
  ]);
  const buffer = Buffer.alloc(32768 * 2);
  const length: unknown = getSystemDirectory(buffer, 32768);
  if (typeof length !== "number" || !Number.isInteger(length) || length < 1 || length >= 32768)
    throw new Error("Windows system directory could not be resolved.");
  const systemDirectory = buffer.toString("utf16le", 0, length * 2);
  if (
    systemDirectory.includes("\0") ||
    !win32.isAbsolute(systemDirectory) ||
    !/^[a-z]:\\/i.test(systemDirectory)
  )
    throw new Error("Windows system directory is not an absolute host path.");
  const expected = join(systemDirectory, "WindowsPowerShell", "v1.0", "powershell.exe");
  const actual = await realpath(expected);
  if (win32.normalize(actual).toLowerCase() !== win32.normalize(expected).toLowerCase())
    throw new Error("Windows system PowerShell resolved to another path.");
  const facts = await lstat(actual, { bigint: true });
  if (!facts.isFile() || facts.isSymbolicLink())
    throw new Error("Windows system PowerShell is not a regular executable file.");
  return { executable: actual, systemRoot: win32.dirname(systemDirectory) };
}
