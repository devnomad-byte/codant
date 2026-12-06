import { closeSync, constants, fstatSync, writeSync } from "node:fs";
import {
  STARTUP_CHANNEL_ENV,
  classifyStartupError,
  encodeStartupDiagnostic,
  type StartupDiagnostic,
} from "@codant/api/startup-diagnostic";

/** Own only the explicitly inherited pipe; ordinary foreground serve never touches fd 3. */
export function takeStartupDiagnosticChannel():
  { report(error: unknown, confirmed?: StartupDiagnostic): void; close(): void } | undefined {
  const enabled = process.env[STARTUP_CHANNEL_ENV] === "1";
  Reflect.deleteProperty(process.env, STARTUP_CHANNEL_ENV);
  if (!enabled) return undefined;
  try {
    const stat = fstatSync(3);
    // On Windows Node can report isFIFO() as false for a real pipe while its
    // mode still carries S_IFIFO; reject regular files and devices regardless.
    if (
      stat.isFile() ||
      stat.isDirectory() ||
      stat.isCharacterDevice() ||
      stat.isBlockDevice() ||
      (!stat.isFIFO() && !stat.isSocket() && (stat.mode & constants.S_IFMT) !== constants.S_IFIFO)
    )
      return undefined;
  } catch {
    return undefined;
  }
  let closed = false;
  let reported = false;
  return {
    report(error, confirmed) {
      if (closed || reported) return;
      reported = true;
      try {
        const diagnostic = confirmed ?? classifyStartupError(error);
        if (diagnostic === undefined) return;
        const frame = encodeStartupDiagnostic(diagnostic);
        let offset = 0;
        while (offset < frame.byteLength) {
          const count = writeSync(3, frame, offset, frame.byteLength - offset);
          if (!Number.isSafeInteger(count) || count <= 0 || count > frame.byteLength - offset)
            return;
          offset += count;
        }
      } catch {
        // A diagnostic write never replaces the original daemon startup failure.
      }
    },
    close() {
      if (closed) return;
      closed = true;
      try {
        closeSync(3);
      } catch {
        // The optional channel cannot replace the original startup outcome.
      }
    },
  };
}
