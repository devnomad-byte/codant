/** Real Scope/launch admission; artifact, path identity and framed launch are RAM-only ports. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { WorkspaceDiffGitBudget } from "../src/ant/workspace-diff-git-budget.js";
import type { SandboxNativeContext, SandboxNativeLaunch } from "../src/sandbox/native-launch.js";
import type { WindowsGitArtifact } from "../src/sandbox/windows-git-artifact.js";
import { prepareWindowsGitLaunch } from "../src/sandbox/windows-git-launch.js";
import { WindowsGitReadScope } from "../src/sandbox/windows-git-read-scope.js";
import type { prepareWindowsFramedLaunch } from "../src/sandbox/win32-native.js";

const ports = vi.hoisted(() => ({
  path: vi.fn<(path: string) => string>(),
  inspect: vi.fn<() => WindowsGitArtifact>(),
  framed: vi.fn<typeof prepareWindowsFramedLaunch>(),
}));
vi.mock("node:fs", () => ({ realpathSync: { native: ports.path } }));
vi.mock("../src/sandbox/windows-git-artifact.js", () => ({
  openInstalledWindowsGit: ports.inspect,
}));
vi.mock("../src/sandbox/win32-native.js", () => ({
  prepareWindowsFramedLaunch: ports.framed,
}));

const workspace = "C:\\ram-workspace",
  install = "C:\\ram-install",
  binary = install + "\\codant-windows-git-wasi.exe";
const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
const scopes = new Set<WindowsGitReadScope>();
const artifacts = new Set<WindowsGitArtifact>();

function artifact() {
  const value = Object.freeze({
    directory: install,
    binary,
    manifest: Object.freeze({
      schemaVersion: 1 as const,
      name: "codant-windows-git-wasi.exe" as const,
      version: "1.0.0" as const,
      platform: "win32" as const,
      arch: "x64" as const,
      target: "x86_64-pc-windows-msvc",
      sourceSha256: "a".repeat(64),
      files: [],
    }),
    assertCurrent: vi.fn<() => void>(),
    close: vi.fn<() => void>(),
  });
  artifacts.add(value);
  return value;
}

function scope(borrowed?: WindowsGitArtifact, executable = binary) {
  const budget = new WorkspaceDiffGitBudget();
  const value = new WindowsGitReadScope({
    executable,
    cwd: workspace,
    environment: { HOME: "C:\\ram-home", GIT_CONFIG_GLOBAL: "C:\\ram-config\\empty" },
    guard: () => undefined,
    budget,
    bootstrap: {
      ...(borrowed === undefined ? {} : { artifact: borrowed }),
      repositories: [
        { cwd: workspace, environment: {}, readRoots: [workspace], aliases: [], frozen: false },
      ],
      deadline: budget.deadline,
      outputLimit: budget.remainingBytes,
    },
  });
  scopes.add(value);
  value.prepare();
  return value;
}

function context(readScope: WindowsGitReadScope): SandboxNativeContext {
  return {
    readScope,
    command: [binary, "--version"],
    workspaceRoot: workspace,
    cwd: workspace,
    mode: "read-only",
    tempDir: "C:\\ram-temp",
    dataDirectory: "C:\\ram-data",
    ownerId: "ram-owner",
    executionId: "ram-execution",
    env: {},
    readOnlyRoots: [],
    missingReadOnlyRoots: [],
    writableRoots: [],
  };
}

function release(value: WindowsGitReadScope, launch: SandboxNativeLaunch): void {
  // No child was started: only the local request/output-accounting contract is exercised.
  value.recordUsage(0);
  value.accountOutput(0);
  launch.closeArtifact();
  value.close();
  scopes.delete(value);
}

beforeAll(() => {
  if (platformDescriptor === undefined) throw new Error("Original platform descriptor missing");
  Object.defineProperty(process, "platform", { ...platformDescriptor, value: "win32" });
});
afterAll(() => {
  if (platformDescriptor !== undefined)
    Object.defineProperty(process, "platform", platformDescriptor);
});
beforeEach(() => {
  ports.path.mockImplementation((path) => path);
  ports.inspect.mockImplementation(() => {
    throw new Error("Unexpected artifact IO in RAM test");
  });
  ports.framed.mockImplementation((_original, options) => ({
    file: options.file,
    args: options.args,
    env: options.env,
    stdio: ["pipe", "pipe", "pipe"],
    output: "framed",
    closeArtifact: options.closeArtifact,
    start: () => {
      throw new Error("Real child execution forbidden in RAM test");
    },
  }));
  vi.spyOn(process, "cwd").mockReturnValue("C:\\ram-caller");
});
afterEach(() => {
  for (const value of scopes) value.close();
  scopes.clear();
  for (const value of artifacts) value.close();
  artifacts.clear();
  vi.restoreAllMocks();
  ports.path.mockReset();
  ports.inspect.mockReset();
  ports.framed.mockReset();
});

describe("WIKI061 borrowed Windows Git artifact RAM", () => {
  it("keeps the original artifact across two successive launches without reopening or closing it", () => {
    const original = artifact();
    for (let index = 0; index < 2; index++) {
      const current = scope(original),
        launch = prepareWindowsGitLaunch(context(current));
      expect(launch.file).toBe(original.binary);
      expect(launch.retainArtifactUntilClose).toBe(true);
      const options = ports.framed.mock.calls[index]?.[1];
      if (options === undefined) throw new Error("Original framed launch not observed");
      options.assertCurrent();
      const request = options.request as Record<string, unknown>;
      expect(request).not.toHaveProperty("artifact");
      expect(request.deadlineUnixMs).toBeLessThanOrEqual(Date.now() + 10_000);
      expect(request.outputLimit).toBe(4 * 1024 * 1024);
      release(current, launch);
      expect(original.close).not.toHaveBeenCalled();
    }
    expect(ports.inspect).not.toHaveBeenCalled();
    expect(original.assertCurrent).toHaveBeenCalledTimes(4);
    original.close();
    artifacts.delete(original);
    expect(original.close).toHaveBeenCalledTimes(1);
  });

  it("rejects changed, mismatched or project-local borrowed artifacts while preserving original ownership", () => {
    const original = artifact(),
      cause = new Error("Original artifact changed");
    const changed = scope(original);
    original.assertCurrent.mockImplementation(() => {
      throw cause;
    });
    expect(() => prepareWindowsGitLaunch(context(changed))).toThrow(cause);
    original.assertCurrent.mockReset();
    expect(() => prepareWindowsGitLaunch(context(scope(original, binary + ".other")))).toThrow(
      "偏离原固定程序",
    );
    const inside = scope(original);
    expect(() => prepareWindowsGitLaunch({ ...context(inside), workspaceRoot: install })).toThrow(
      "拒绝从项目或当前工作目录加载",
    );
    const caller = scope(original);
    vi.mocked(process.cwd).mockReturnValue(install);
    expect(() => prepareWindowsGitLaunch(context(caller))).toThrow("拒绝从项目或当前工作目录加载");
    expect(ports.inspect).not.toHaveBeenCalled();
    expect(ports.framed).not.toHaveBeenCalled();
    expect(original.close).not.toHaveBeenCalled();
  });

  it("retains independent inspection and owned close on default launch and assembly failure", () => {
    const owned = artifact();
    ports.inspect.mockReturnValue(owned);
    const current = scope(),
      launch = prepareWindowsGitLaunch(context(current));
    expect(ports.inspect).toHaveBeenCalledTimes(1);
    release(current, launch);
    expect(owned.close).toHaveBeenCalledTimes(1);
    artifacts.delete(owned);
    const failing = artifact(),
      cause = new Error("Original assembly failed");
    ports.inspect.mockReturnValue(failing);
    ports.framed.mockImplementation(() => {
      throw cause;
    });
    expect(() => prepareWindowsGitLaunch(context(scope()))).toThrow(cause);
    expect(failing.close).toHaveBeenCalledTimes(1);
    artifacts.delete(failing);
  });
});
