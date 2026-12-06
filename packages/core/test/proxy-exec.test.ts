/** DDD27: legacy proxy env cannot grant network; unavailable Windows never dispatches. */
import { describe, expect, it, vi } from "vitest";
import { executeSandboxed } from "../src/sandbox/execute.js";

const io = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", () => ({
  spawn: (...args: unknown[]): never => {
    io.spawn(...args);
    throw new Error("Fixture denies every process dispatch");
  },
  execFileSync: (): never => {
    throw new Error("Fixture denies capability probing");
  },
}));

describe("W-N3 proxyEnv never substitutes for an owned network capability", () => {
  it("proxyEnv with values or empty still rejects before spawning", async () => {
    for (const proxyEnv of [
      {
        HTTP_PROXY: "http://127.0.0.1:18080",
        HTTPS_PROXY: "http://127.0.0.1:18080",
        ALL_PROXY: "http://127.0.0.1:18080",
        NO_PROXY: "",
      },
      {},
    ]) {
      const result = await executeSandboxed({
        command: "echo probe-ok",
        workspaceRoot: "unused-network-fixture",
        tempRoot: "unused-network-fixture-temp",
        mode: "workspace-write",
        platform: "win32",
        proxyEnv,
      });
      expect(result.isError).toBe(true);
      expect(result.outcome).toBe("failed");
      expect(result.unavailableReason).toBe("network-isolation-unavailable");
      expect(result.output).not.toContain("probe-ok");
      expect(io.spawn).not.toHaveBeenCalled();
    }
  });

  it("without proxyEnv the default remains isolated and does not fall back to a bare Windows process", async () => {
    const result = await executeSandboxed({
      command: "dir /b probe.txt && type probe.txt",
      workspaceRoot: "unused-network-fixture",
      tempRoot: "unused-network-fixture-temp",
      mode: "workspace-write",
      platform: "win32",
    });
    expect(result.isError).toBe(true);
    expect(result.outcome).toBe("failed");
    expect(result.unavailableReason).toBe("network-isolation-unavailable");
    expect(io.spawn).not.toHaveBeenCalled();
  });
});
