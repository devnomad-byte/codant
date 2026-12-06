import { beforeEach, expect, it, vi } from "vitest";

import {
  assertFileVersion,
  FileVersionCloseFailure,
  FileVersionConflict,
  readFileSnapshot,
} from "../src/ant/file-version.js";
import { ToolReadFailure, ToolReadOwner } from "../src/ant/tool-read.js";

const ram = vi.hoisted(() => ({
  open: vi.fn(),
  stat: vi.fn(),
  readFile: vi.fn(),
  close: vi.fn(),
}));
vi.mock("node:fs/promises", () => ({ open: ram.open, stat: vi.fn() }));

beforeEach(() => {
  ram.open.mockReset();
  ram.stat.mockReset();
  ram.readFile.mockReset();
  ram.close.mockReset();
});

it.each(["snapshot", "version-check"] as const)(
  "%s: a failed original close stays unconfirmed without closing twice",
  async (kind) => {
    const closeError = new Error("RAM original close failure");
    const content = Buffer.from("test");
    ram.stat.mockResolvedValue({
      isFile: () => true,
      dev: 1n,
      ino: 2n,
      size: BigInt(content.length),
      mtimeNs: 3n,
      ctimeNs: 4n,
    });
    ram.readFile.mockResolvedValue(content);
    // A second call would succeed in this substitute; it must never count as proof.
    ram.close.mockRejectedValueOnce(closeError).mockResolvedValue(undefined);
    ram.open.mockResolvedValue({ stat: ram.stat, readFile: ram.readFile, close: ram.close });

    const operation =
      kind === "snapshot"
        ? readFileSnapshot("D:/fixture-only/source.txt")
        : assertFileVersion("D:/fixture-only/source.txt", null, true);
    const failure: unknown = await operation.then(
      () => {
        throw new Error("Expected the original close to remain unconfirmed");
      },
      (error: unknown) => error,
    );
    if (!(failure instanceof FileVersionCloseFailure))
      throw new Error("Original FileVersionCloseFailure was not retained");
    if (kind === "snapshot") expect(failure.cause).toBe(closeError);
    else {
      if (!(failure.cause instanceof AggregateError)) throw new Error("Missing both failures");
      expect(failure.cause.errors[0]).toBeInstanceOf(FileVersionConflict);
      expect(failure.cause.errors[1]).toBe(closeError);
    }

    const owner = new ToolReadOwner(),
      scope = {};
    expect(() =>
      owner.capture(scope, { cause: failure, confirmClose: failure.confirmClose }),
    ).toThrow(ToolReadFailure);
    expect(await owner.drain()).toHaveLength(1);
    expect(owner.hasActiveWork).toBe(true);
    expect(() => owner.assertSettled(scope)).toThrow(ToolReadFailure);
    await expect(failure.confirmClose()).rejects.toBe(closeError);
    expect(ram.close).toHaveBeenCalledTimes(1);
  },
); // Pure in-memory file/close substitute; no host file, socket, process, or cleanup IO.
