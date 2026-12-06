import { StringDecoder } from "node:string_decoder";

import { loadKoffi } from "../native-koffi.js";

/** Text projection only. Original captured bytes and execution receipts stay unchanged. */
export function decodeWindowsOutput(bytes: Buffer, truncated: boolean): string {
  if (bytes.length === 0) return "";
  if (bytes.length >= 2 && (bytes[0] === 0xff || bytes[0] === 0xfe)) {
    const encoding =
      bytes[0] === 0xff && bytes[1] === 0xfe
        ? "utf-16le"
        : bytes[0] === 0xfe && bytes[1] === 0xff
          ? "utf-16be"
          : undefined;
    if (encoding) return new TextDecoder(encoding).decode(bytes, { stream: truncated });
  }
  try {
    // Streaming drops only an incomplete final UTF8 sequence, before any OEM fallback.
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: truncated });
  } catch {
    // A complete invalid sequence needs the legacy Windows console encoding instead.
  }
  const fallback = (): string =>
    truncated ? new StringDecoder("utf8").write(bytes) : bytes.toString("utf8");
  try {
    // KnownDLL and the already shipped loader, with no PATH or project DLL lookup.
    const library = loadKoffi().load("kernel32.dll", { global: false });
    const convert = library.func("__stdcall", "MultiByteToWideChar", "int", [
      "uint",
      "uint",
      "void *",
      "int",
      "void *",
      "int",
    ]);
    for (let omitted = 0; omitted <= (truncated ? Math.min(3, bytes.length - 1) : 0); omitted++) {
      const input = bytes.subarray(0, bytes.length - omitted);
      // CP_OEMCP=1; MB_ERR_INVALID_CHARS=8. Explicit length preserves embedded NUL.
      const count: unknown = convert(1, 8, input, input.length, null, 0);
      if (count === 0) continue;
      if (
        typeof count !== "number" ||
        !Number.isSafeInteger(count) ||
        count < 1 ||
        count > input.length * 2
      )
        return fallback();
      const wide = Buffer.alloc(count * 2);
      if (convert(1, 8, input, input.length, wide, count) !== count) return fallback();
      return wide.toString("utf16le");
    }
    return fallback();
  } catch {
    // Display conversion failure must not replace the original process/closure result.
    return fallback();
  }
}
