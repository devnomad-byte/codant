import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { runtimePaths } from "../src/platform.js";

describe("runtime paths", () => {
  it.runIf(process.platform === "win32")(
    "uses the same pipe for Windows path case variants",
    () => {
      const directory = join(process.cwd(), "Same-Data-Root");
      expect(runtimePaths(directory).endpoint).toBe(runtimePaths(directory.toUpperCase()).endpoint);
    },
  );

  it("isolates data roots and keeps the lock inside the runtime directory", () => {
    const first = runtimePaths(join(process.cwd(), "first"));
    const second = runtimePaths(join(process.cwd(), "second"));
    expect(first.endpoint).not.toBe(second.endpoint);
    expect(first.lock).toBe(join(first.directory, "daemon.lock"));
    expect(runtimePaths(join(process.cwd(), "first"))).toEqual(first);
  });
});
