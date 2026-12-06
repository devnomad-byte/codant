import type * as Fs from "node:fs";
import type * as FsPromises from "node:fs/promises";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { inspectSandboxInstallation } from "../src/sandbox/sandbox-installation.js";
import {
  LINUX_NETWORK_VERSION,
  LinuxInstallationOverlapError,
  LinuxNativeCloseError,
} from "../src/sandbox/linux-network-artifact.js";

// The installation state mapper and error classes are real. Filesystem,
// metadata layout, helper/bwrap inspection and process IO are RAM ports.
const ports = vi.hoisted(() => ({
  find: vi.fn<(...args: unknown[]) => string | undefined>(),
  bwrap: vi.fn<(...args: unknown[]) => string>(),
  helper: vi.fn<(...args: unknown[]) => unknown>(),
  layout: vi.fn<(...args: unknown[]) => void>(),
  assertLayout: vi.fn<() => void>(),
  deny: vi.fn<(...args: unknown[]) => never>(() => {
    throw new Error("Unexpected host IO");
  }),
}));

vi.mock("node:fs", async (load) => {
  const original = await load<typeof Fs>();
  const api: Record<string, unknown> = Object.fromEntries(
    Object.keys(original).map((name) => [name, ports.deny]),
  );
  const canonical = (path: string): string => {
    if (path !== "/ram/project") throw new Error("Unexpected RAM path");
    return path;
  };
  Object.assign(api, {
    constants: original.constants,
    realpathSync: Object.assign(canonical, { native: canonical }),
  });
  api.default = api;
  return api;
});
vi.mock("node:fs/promises", async (load) => {
  const original = await load<typeof FsPromises>();
  return Object.fromEntries(Object.keys(original).map((name) => [name, ports.deny]));
});
vi.mock("node:child_process", () => ({
  spawn: ports.deny,
  spawnSync: ports.deny,
  exec: ports.deny,
  execSync: ports.deny,
  execFile: ports.deny,
  execFileSync: ports.deny,
  fork: ports.deny,
}));
vi.mock("../src/platform.js", () => ({ dataRoot: ports.deny }));
vi.mock("../src/sandbox/linux-sandbox.js", () => ({
  findInstalledBwrap: ports.find,
  isWsl1: () => false,
}));
vi.mock("../src/sandbox/metadata-layout.js", () => ({
  SandboxMetadataLayout: class {
    readonly linkedProtectedNames: string[] = [];
    constructor(root: string) {
      ports.layout(root);
    }
    assertCurrent(): void {
      ports.assertLayout();
    }
  },
}));
vi.mock("../src/sandbox/linux-native-launch.js", () => ({ inspectBwrapPath: ports.bwrap }));
vi.mock("../src/sandbox/linux-network.js", () => ({
  installedLinuxNetworkDirectory: ports.deny,
  openInstalledLinuxNetwork: ports.helper,
}));
vi.mock("../src/sandbox/macos-sandbox.js", () => ({
  MACOS_PATH_TO_SEATBELT_EXECUTABLE: "/ram/unused",
}));
vi.mock("../src/sandbox/macos-tree-launch.js", () => ({
  hasMacosTreeInstallation: ports.deny,
}));
vi.mock("../src/sandbox/macos-tree-artifact.js", () => ({
  macosTreeDirectory: ports.deny,
  openInstalledMacosTree: ports.deny,
}));
vi.mock("../src/sandbox/windows-native-artifact.js", () => ({
  inspectWindowsNativeInstallation: ports.deny,
  windowsNativeDirectory: ports.deny,
  WINDOWS_NATIVE_VERSION: "ram-unused",
}));

const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
const options = { workspaceRoot: "/ram/project", mode: "read-only" as const };

beforeEach(() => {
  Object.defineProperty(process, "platform", { value: "linux" });
  ports.find.mockReset().mockReturnValue("/ram/install/bwrap");
  ports.bwrap.mockReset().mockReturnValue("/ram/install/bwrap");
  ports.helper.mockReset();
  ports.layout.mockReset();
  ports.assertLayout.mockReset();
  ports.deny.mockClear();
});

afterEach(() => {
  if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
  expect(ports.deny).not.toHaveBeenCalled();
});

it.each([
  { component: "bubblewrap", scope: "process" },
  { component: "bubblewrap", scope: "workspace" },
  { component: "helper", scope: "process" },
  { component: "helper", scope: "workspace" },
] as const)("maps the real $component overlap error for $scope", ({ component, scope }) => {
  const failure = new LinuxInstallationOverlapError(scope, component);
  if (scope === "process") {
    expect(failure.message).toContain("不要由当前任务自行停止后台");
    expect(failure.message).not.toContain("codant stop");
  }
  (component === "bubblewrap" ? ports.bwrap : ports.helper).mockImplementation(() => {
    throw failure;
  });

  const result = inspectSandboxInstallation(options);
  expect(result.available).toBe(false);
  expect(result.layout).toEqual({ state: "inspected", reason: "canonical_metadata_inspected" });
  expect(result.linuxOverlap).toBe(scope);
  expect(result.helper).toEqual(
    component === "bubblewrap"
      ? { state: "unavailable", version: LINUX_NETWORK_VERSION, reason: failure.message }
      : { state: "unavailable", version: null, reason: "artifact_inspection_failed" },
  );
  expect(ports.bwrap).toHaveBeenCalledExactlyOnceWith("/ram/install/bwrap", options.workspaceRoot);
  if (component === "bubblewrap") expect(ports.helper).not.toHaveBeenCalled();
  else expect(ports.helper).toHaveBeenCalledExactlyOnceWith(options.workspaceRoot);
});

it("keeps the ordinary bwrap error state and sanitized reason", () => {
  ports.bwrap.mockImplementation(() => {
    throw new Error("untrusted\nbwrap");
  });
  const result = inspectSandboxInstallation(options);
  expect(result.linuxOverlap).toBeUndefined();
  expect(result.helper).toEqual({
    state: "unavailable",
    version: LINUX_NETWORK_VERSION,
    reason: "untrusted bwrap",
  });
  expect(ports.helper).not.toHaveBeenCalled();
});

it.each([
  { code: "ENOENT", state: "missing" },
  { code: "EACCES", state: "unavailable" },
] as const)("keeps helper $code mapped to $state", ({ code, state }) => {
  ports.helper.mockImplementation(() => {
    throw Object.assign(new Error("RAM helper error"), { code });
  });
  const result = inspectSandboxInstallation(options);
  expect(result.linuxOverlap).toBeUndefined();
  expect(result.helper).toEqual({ state, version: null, reason: "artifact_inspection_failed" });
});

it.each(["bubblewrap", "helper"] as const)("retains the original $0 close failure", (component) => {
  const confirm = vi.fn();
  const failure = new LinuxNativeCloseError([new Error("RAM close")], confirm);
  (component === "bubblewrap" ? ports.bwrap : ports.helper).mockImplementation(() => {
    throw failure;
  });
  let caught: unknown;
  try {
    inspectSandboxInstallation(options);
  } catch (cause) {
    caught = cause;
  }
  expect(caught).toBe(failure);
  expect(confirm).not.toHaveBeenCalled();
});
