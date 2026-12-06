import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as FsApi from "node:fs";
import type * as StartupDiagnosticApi from "@codant/api/startup-diagnostic";

const f = vi.hoisted(() => ({
  stat: vi.fn(),
  write: vi.fn(),
  close: vi.fn(),
  classify: vi.fn(),
}));
vi.mock("node:fs", async (original) => ({
  ...(await original<typeof FsApi>()),
  fstatSync: f.stat,
  writeSync: f.write,
  closeSync: f.close,
}));
vi.mock("@codant/api/startup-diagnostic", async (original) => ({
  ...(await original<typeof StartupDiagnosticApi>()),
  classifyStartupError: f.classify,
}));
import { constants } from "node:fs";
import { STARTUP_CHANNEL_ENV, decodeStartupDiagnostic } from "@codant/api/startup-diagnostic";
import { takeStartupDiagnosticChannel } from "../src/startup-child-diagnostic.js";

function stat(
  mode: number,
  flags: Partial<
    Record<"file" | "directory" | "character" | "block" | "fifo" | "socket", boolean>
  > = {},
) {
  return {
    mode,
    isFile: () => flags.file === true,
    isDirectory: () => flags.directory === true,
    isCharacterDevice: () => flags.character === true,
    isBlockDevice: () => flags.block === true,
    isFIFO: () => flags.fifo === true,
    isSocket: () => flags.socket === true,
  };
}

beforeEach(() => {
  vi.stubEnv(STARTUP_CHANNEL_ENV, "");
  f.stat.mockReset();
  f.write.mockReset();
  f.close.mockReset();
  f.classify.mockReset();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it("never inspects or closes fd 3 for ordinary foreground serve", () => {
  expect(takeStartupDiagnosticChannel()).toBeUndefined();
  expect(f.stat).not.toHaveBeenCalled();
  expect(f.write).not.toHaveBeenCalled();
  expect(f.close).not.toHaveBeenCalled();
});

it.each([
  stat(constants.S_IFREG, { file: true }),
  stat(constants.S_IFDIR, { directory: true }),
  stat(constants.S_IFCHR, { character: true }),
  stat(constants.S_IFBLK, { block: true }),
  stat(0),
])("refuses an unverified fd even with the inherited marker", (value) => {
  vi.stubEnv(STARTUP_CHANNEL_ENV, "1");
  f.stat.mockReturnValue(value);
  expect(takeStartupDiagnosticChannel()).toBeUndefined();
  expect(process.env[STARTUP_CHANNEL_ENV]).toBeUndefined();
  expect(f.stat).toHaveBeenCalledExactlyOnceWith(3);
  expect(f.write).not.toHaveBeenCalled();
  expect(f.close).not.toHaveBeenCalled();
});

it("accepts Windows Node FIFO mode even when isFIFO is false and writes one bounded frame", () => {
  vi.stubEnv(STARTUP_CHANNEL_ENV, "1");
  f.stat.mockImplementation(() => {
    expect(process.env[STARTUP_CHANNEL_ENV]).toBeUndefined();
    return stat(constants.S_IFIFO);
  });
  const diagnostic = { version: 1, kind: "user_config_invalid" } as const;
  const chunks: Uint8Array[] = [];
  f.classify.mockReturnValue(diagnostic);
  f.write.mockImplementation((fd: number, bytes: Uint8Array, offset: number, length: number) => {
    expect(fd).toBe(3);
    const count = Math.min(8, length);
    chunks.push(bytes.slice(offset, offset + count));
    return count;
  });
  const channel = takeStartupDiagnosticChannel();
  expect(channel).toBeDefined();
  const raw = new Error("private configuration value");
  channel?.report(raw);
  channel?.report(raw);
  channel?.close();
  channel?.close();
  expect(f.classify).toHaveBeenCalledExactlyOnceWith(raw);
  expect(decodeStartupDiagnostic(Buffer.concat(chunks))).toEqual(diagnostic);
  expect(Buffer.concat(chunks).toString()).not.toContain(raw.message);
  expect(f.close).toHaveBeenCalledExactlyOnceWith(3);
});

it("ignores unclassified errors and never replaces an error with pipe failure", () => {
  vi.stubEnv(STARTUP_CHANNEL_ENV, "1");
  f.stat.mockReturnValue(stat(constants.S_IFIFO, { fifo: true }));
  f.classify.mockReturnValue({ version: 1, kind: "user_config_read" });
  f.write.mockImplementation(() => {
    throw new Error("fixture pipe failure");
  });
  f.close.mockImplementation(() => {
    throw new Error("fixture close failure");
  });
  const channel = takeStartupDiagnosticChannel();
  expect(() => channel?.report(new Error("original startup failure"))).not.toThrow();
  expect(() => channel?.close()).not.toThrow();

  vi.stubEnv(STARTUP_CHANNEL_ENV, "1");
  f.classify.mockReturnValue(undefined);
  f.write.mockClear();
  const unclassified = takeStartupDiagnosticChannel();
  unclassified?.report(new Error("unclassified"));
  expect(f.write).not.toHaveBeenCalled();
  unclassified?.close();
});

it("sends the confirmed directory depth without the original path or error", () => {
  vi.stubEnv(STARTUP_CHANNEL_ENV, "1");
  f.stat.mockReturnValue(stat(constants.S_IFIFO));
  const chunks: Uint8Array[] = [];
  f.write.mockImplementation((_fd: number, bytes: Uint8Array, offset: number, length: number) => {
    chunks.push(bytes.slice(offset, offset + length));
    return length;
  });
  const channel = takeStartupDiagnosticChannel();
  const diagnostic = { version: 1, kind: "command_rule_ancestor", depth: 2 } as const;
  channel?.report(new Error("private path or details"), diagnostic);
  channel?.close();
  const frame = Buffer.concat(chunks);
  expect(decodeStartupDiagnostic(frame)).toEqual(diagnostic);
  expect(frame.toString()).not.toContain("private");
  expect(f.classify).not.toHaveBeenCalled();
});
