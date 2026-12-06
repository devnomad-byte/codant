// The production helper is exercised with only the Windows ACL boundary mocked.
// Paths and file facts are fictional; the test performs no filesystem or network I/O.
import type { BigIntStats } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { assertRuntimeAncestorIntegrity } from "../src/runtime-ancestor-integrity.js";

const acl = vi.hoisted(() => ({ check: vi.fn() }));
vi.mock("../src/runtime-privacy-win32.js", () => ({
  assertWindowsInstallationIntegrity: acl.check,
}));

function facts(directory = true, symbolicLink = false): BigIntStats {
  return {
    isDirectory: () => directory,
    isSymbolicLink: () => symbolicLink,
  } as unknown as BigIntStats;
}

// Use the real native Windows path parser rather than replacing process.platform or node:path.
describe.skipIf(process.platform !== "win32")("Windows runtime ancestor integrity", () => {
  beforeEach(() => {
    acl.check.mockReset();
  });

  it.each(["C:\\codant-virtual\\data", "\\\\?\\C:\\codant-virtual\\data"])(
    "passes local directory %s to the existing ancestor ACL check",
    async (path) => {
      await expect(assertRuntimeAncestorIntegrity(path, facts())).resolves.toBeUndefined();
      expect(acl.check).toHaveBeenCalledOnce();
      expect(acl.check).toHaveBeenCalledWith(path, true, true);
    },
  );

  it.each([
    { label: "UNC", path: "\\\\server\\share\\data", stat: facts() },
    { label: "extended UNC", path: "\\\\?\\UNC\\server\\share\\data", stat: facts() },
    { label: "relative path", path: "codant-virtual\\data", stat: facts() },
    { label: "embedded NUL", path: "C:\\codant-virtual\\\0data", stat: facts() },
    { label: "non-directory", path: "C:\\codant-virtual\\data", stat: facts(false) },
    {
      label: "link reported by lstat",
      path: "C:\\codant-virtual\\data",
      stat: facts(true, true),
    },
  ])("rejects $label before the ACL check", async ({ path, stat }) => {
    await expect(assertRuntimeAncestorIntegrity(path, stat)).rejects.toThrow(
      "Runtime ancestor is not a local original directory",
    );
    expect(acl.check).not.toHaveBeenCalled();
  });

  it("propagates the original ACL rejection", async () => {
    const failure = new Error("fictional ACL denial");
    acl.check.mockImplementationOnce(() => {
      throw failure;
    });
    const path = "C:\\codant-virtual\\data";
    await expect(assertRuntimeAncestorIntegrity(path, facts())).rejects.toBe(failure);
    expect(acl.check).toHaveBeenCalledOnce();
    expect(acl.check).toHaveBeenCalledWith(path, true, true);
  });
});
