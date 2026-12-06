import type * as Fs from "node:fs";
import type * as FsPromises from "node:fs/promises";
import type * as NodePath from "node:path";
import type * as NodeUrl from "node:url";
import type * as LinuxNetworkArtifact from "../src/sandbox/linux-network-artifact.js";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { inspectBwrapPath, prepareLinuxNativeLaunch } from "../src/sandbox/linux-native-launch.js";
import { openInstalledLinuxNetwork } from "../src/sandbox/linux-network.js";
import { LinuxInstallationOverlapError } from "../src/sandbox/linux-network-artifact.js";
import type { SandboxNativeContext } from "../src/sandbox/native-launch.js";

// Only path classification and the real descriptor owner are under test. Files,
// descriptors, the pinned-hash check, helper inspection, and processes are RAM
// ports; this does not verify executable integrity or native sandbox isolation.
const ports = vi.hoisted(() => ({
  mountinfo: vi.fn<() => string>(),
  bundled: false,
  canonical: vi.fn<(path: string) => string>(),
  stat: vi.fn<(path: string) => Fs.Stats>(),
  fstat: vi.fn<(fd: number) => Fs.Stats>(),
  open: vi.fn<(path: string, flags: number) => number>(),
  close: vi.fn<(fd: number) => void>(),
  pinned: vi.fn<(fd: number, arch: string) => void>(),
  inspect: vi.fn<(...args: unknown[]) => unknown>(),
  spawn: vi.fn<(...args: unknown[]) => never>(() => {
    throw new Error("Unexpected process dispatch");
  }),
  deny: vi.fn<(...args: unknown[]) => never>(() => {
    throw new Error("Unexpected host IO");
  }),
}));

// Exercise Linux path semantics even when the tests run on Windows or macOS.
vi.mock("node:path", async (load) => {
  const original = await load<typeof NodePath>();
  return { ...original, ...original.posix, default: original.posix };
});
vi.mock("node:url", async (load) => {
  const original = await load<typeof NodeUrl>();
  return {
    ...original,
    fileURLToPath(value: string | URL): string {
      if (/\/src\/sandbox\/linux-network\.(?:ts|js)(?:\?|$)/u.test(String(value)))
        return ports.bundled ? "/$bunfs/root/codant" : "/ram/install/sandbox/linux-network.js";
      return original.fileURLToPath(value);
    },
  };
});
vi.mock("node:fs", async (load) => {
  const original = await load<typeof Fs>();
  const api: Record<string, unknown> = Object.fromEntries(
    Object.keys(original).map((name) => [name, ports.deny]),
  );
  Object.assign(api, {
    constants: original.constants,
    realpathSync: Object.assign((path: string) => ports.canonical(path), {
      native: (path: string) => ports.canonical(path),
    }),
    lstatSync: (path: string) => ports.stat(path),
    fstatSync: (fd: number) => ports.fstat(fd),
    openSync: (path: string, flags: number) => ports.open(path, flags),
    closeSync: (fd: number) => ports.close(fd),
    readFileSync(path: string) {
      if (path !== "/proc/self/mountinfo") return ports.deny(path);
      return ports.mountinfo();
    },
  });
  api.default = api;
  return api;
});
vi.mock("node:fs/promises", async (load) => {
  const original = await load<typeof FsPromises>();
  return Object.fromEntries(Object.keys(original).map((name) => [name, ports.deny]));
});
vi.mock("node:child_process", () => ({
  spawn: ports.spawn,
  spawnSync: ports.spawn,
  exec: ports.deny,
  execSync: ports.deny,
  execFile: ports.deny,
  execFileSync: ports.deny,
  fork: ports.deny,
}));
vi.mock("../src/sandbox/linux-bwrap-artifact.js", () => ({
  assertPinnedLinuxBwrap: (fd: number, arch: string) => ports.pinned(fd, arch),
}));
vi.mock("../src/sandbox/linux-network-artifact.js", async (load) => {
  const original = await load<typeof LinuxNetworkArtifact>();
  return { ...original, inspectLinuxNativeArtifact: ports.inspect };
});

const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
const originalExecPath = Object.getOwnPropertyDescriptor(process, "execPath");
const originalBunVersion = Object.getOwnPropertyDescriptor(process.versions, "bun");
const originalGetuid = Object.getOwnPropertyDescriptor(process, "getuid");
const bwrap = "/ram/install/native/bubblewrap-linux-x64/bwrap";
const project = "/ram/project";
const install = "/ram/install";
const absent = "/ram/unknown-workspace";
const home = "/ram/home";
const release = `${home}/.local/share/codant/versions/${"a".repeat(32)}`;
const releaseBwrap = `${release}/native/bubblewrap-linux-x64/bwrap`;
const helperDigest = "c".repeat(64);
const plainMounts = "1 0 8:1 / / rw - ext4 /dev/vda1 rw\n";
const fakeFd = 100;
let cwd = project;

function stat(path: string): Fs.Stats {
  const file = path === bwrap || path === releaseBwrap || path === `${release}/codant`;
  return {
    dev: 1,
    ino: 2,
    uid: 0,
    nlink: 1,
    mode: file ? 0o100555 : 0o040555,
    isFile: () => file,
    isDirectory: () => !file,
    isSymbolicLink: () => false,
  } as Fs.Stats;
}

function nativeContext(workspaceRoot: string): SandboxNativeContext {
  return {
    command: ["safe-placeholder"],
    workspaceRoot,
    cwd: workspaceRoot,
    mode: "read-only",
    tempDir: "/ram/tmp",
    dataDirectory: "/ram/data",
    ownerId: "ram-owner",
    executionId: "ram-execution",
    env: {},
    readOnlyRoots: [],
    missingReadOnlyRoots: [],
    writableRoots: [],
  };
}

function rejection(action: () => unknown): unknown {
  try {
    action();
  } catch (cause) {
    return cause;
  }
  throw new Error("Expected rejection before dispatch");
}

function expectNoDispatch(): void {
  expect(ports.open).not.toHaveBeenCalled();
  expect(ports.pinned).not.toHaveBeenCalled();
  expect(ports.inspect).not.toHaveBeenCalled();
  expect(ports.spawn).not.toHaveBeenCalled();
  expect(ports.deny).not.toHaveBeenCalled();
}

beforeEach(() => {
  Object.defineProperty(process, "platform", { value: "linux" });
  cwd = project;
  ports.bundled = false;
  ports.mountinfo.mockReset().mockReturnValue(plainMounts);
  vi.spyOn(process, "cwd").mockImplementation(() => cwd);
  ports.canonical.mockReset().mockImplementation((path) => {
    if (path === absent) throw Object.assign(new Error("Unknown workspace"), { code: "ENOENT" });
    if (path === "/ram/install-alias") return install;
    if (path === "/ram/home/release-alias") return release;
    if (path === "/dev/shm") throw Object.assign(new Error("No shared tmpfs"), { code: "ENOENT" });
    if (path === "/" || path === "/ram" || path.startsWith("/ram/")) return path;
    throw new Error("Unexpected path in RAM fixture");
  });
  ports.stat.mockReset().mockImplementation(stat);
  ports.fstat.mockReset().mockImplementation((fd) => {
    if (fd !== fakeFd) throw new Error("Unexpected RAM descriptor");
    return stat(bwrap);
  });
  ports.open.mockReset().mockImplementation((path) => {
    if (path !== bwrap && path !== releaseBwrap) throw new Error("Unexpected RAM open");
    return fakeFd;
  });
  ports.close.mockReset().mockImplementation((fd) => {
    if (fd !== fakeFd) throw new Error("Unexpected RAM close");
  });
  ports.pinned.mockReset();
  ports.inspect.mockReset();
  ports.spawn.mockClear();
  ports.deny.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
  if (originalExecPath) Object.defineProperty(process, "execPath", originalExecPath);
  if (originalBunVersion) Object.defineProperty(process.versions, "bun", originalBunVersion);
  else Reflect.deleteProperty(process.versions, "bun");
});

describe("Linux installation overlap diagnosis", () => {
  it.each([
    { name: "cwd only", processCwd: install, workspace: project, scope: "process" },
    { name: "workspace only", processCwd: project, workspace: install, scope: "workspace" },
    { name: "both", processCwd: install, workspace: install, scope: "workspace" },
    {
      name: "canonical workspace alias",
      processCwd: project,
      workspace: "/ram/install-alias",
      scope: "workspace",
    },
  ] as const)(
    "rejects $name before bwrap or helper dispatch",
    ({ processCwd, workspace, scope }) => {
      cwd = processCwd;
      const bwrapFailure = rejection(() =>
        prepareLinuxNativeLaunch(nativeContext(workspace), bwrap, [], []),
      );
      expect(bwrapFailure).toBeInstanceOf(LinuxInstallationOverlapError);
      expect((bwrapFailure as LinuxInstallationOverlapError).scope).toBe(scope);
      expectNoDispatch();

      const helperFailure = rejection(() => openInstalledLinuxNetwork(workspace));
      expect(helperFailure).toBeInstanceOf(LinuxInstallationOverlapError);
      expect((helperFailure as LinuxInstallationOverlapError).scope).toBe(scope);
      expectNoDispatch();
    },
  );

  it("keeps cwd rejection when workspace is absent or cannot be resolved", () => {
    cwd = install;
    for (const workspace of [undefined, absent]) {
      const failure = rejection(() => inspectBwrapPath(bwrap, workspace));
      expect(failure).toBeInstanceOf(Error);
      expect(failure).not.toBeInstanceOf(LinuxInstallationOverlapError);
      expect((failure as Error).message).toContain("不能作为可信安装");
      expectNoDispatch();
    }
    expect(rejection(() => openInstalledLinuxNetwork(absent))).toMatchObject({ code: "ENOENT" });
    expectNoDispatch();
  });

  it("does not accept an unresolved workspace when cwd is independent", () => {
    expect(rejection(() => inspectBwrapPath(bwrap, absent))).toMatchObject({ code: "ENOENT" });
    expect(rejection(() => openInstalledLinuxNetwork(absent))).toMatchObject({ code: "ENOENT" });
    expectNoDispatch();
  });

  it("keeps the cwd / exception for bwrap, but not for the helper", () => {
    cwd = "/";
    expect(inspectBwrapPath(bwrap, project)).toBe(bwrap);
    expect(ports.open).toHaveBeenCalledTimes(1);
    expect(ports.pinned).toHaveBeenCalledExactlyOnceWith(fakeFd, process.arch);
    expect(ports.close).toHaveBeenCalledExactlyOnceWith(fakeFd);
    ports.open.mockClear();
    ports.pinned.mockClear();

    const failure = rejection(() => openInstalledLinuxNetwork(project));
    expect(failure).toBeInstanceOf(LinuxInstallationOverlapError);
    expect((failure as LinuxInstallationOverlapError).scope).toBe("process");
    expectNoDispatch();
  });

  it("continues to the existing integrity checks when roots do not overlap", () => {
    const inspected = { marker: "RAM helper inspection" };
    ports.inspect.mockReturnValue(inspected);
    expect(inspectBwrapPath(bwrap, project)).toBe(bwrap);
    expect(ports.open).toHaveBeenCalledTimes(1);
    expect(ports.pinned).toHaveBeenCalledExactlyOnceWith(fakeFd, process.arch);
    expect(ports.close).toHaveBeenCalledExactlyOnceWith(fakeFd);
    expect(openInstalledLinuxNetwork(project)).toBe(inspected);
    expect(ports.inspect).toHaveBeenCalledExactlyOnceWith(
      `/ram/install/native/linux-${process.arch}`,
      process.arch,
    );
    expect(ports.spawn).not.toHaveBeenCalled();
    expect(ports.deny).not.toHaveBeenCalled();
  });
});

describe("Linux installed release from HOME", () => {
  beforeEach(() => {
    cwd = home;
    ports.bundled = true;
    Object.defineProperty(process.versions, "bun", { value: "1.4.3", configurable: true });
    Object.defineProperty(process, "getuid", { value: () => 0, configurable: true });
    vi.stubGlobal("__CODANT_STANDALONE__", true);
    vi.stubGlobal("__CODANT_LINUX_NETWORK_SHA256__", helperDigest);
    vi.stubEnv("HOME", home);
    Object.defineProperty(process, "execPath", { value: `${release}/codant` });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    if (originalGetuid) Object.defineProperty(process, "getuid", originalGetuid);
    else Reflect.deleteProperty(process, "getuid");
  });

  it("accepts a separate workspace and still reaches the original pin checks", () => {
    expect(inspectBwrapPath(releaseBwrap, project)).toBe(releaseBwrap);
    expect(ports.pinned).toHaveBeenCalledExactlyOnceWith(fakeFd, process.arch);
    expect(ports.close).toHaveBeenCalledExactlyOnceWith(fakeFd);
    const inspected = { marker: "RAM helper inspection" };
    ports.inspect.mockReturnValue(inspected);
    expect(openInstalledLinuxNetwork(project)).toBe(inspected);
    expect(ports.inspect).toHaveBeenCalledExactlyOnceWith(
      `${release}/native/linux-${process.arch}`,
      process.arch,
      helperDigest,
    );
    expect(ports.spawn).not.toHaveBeenCalled();
  });

  it.each([home, `${release}/native`, "/ram/home/release-alias"])(
    "does not accept an overlapping project %s",
    (workspace) => {
      expect(rejection(() => inspectBwrapPath(releaseBwrap, workspace))).toMatchObject({
        scope: "workspace",
      });
      expectNoDispatch();
    },
  );

  it("rejects when an actual write root or its child mount can address the release", () => {
    expect(
      rejection(() => inspectBwrapPath(releaseBwrap, project, ["/ram/home/release-alias"])),
    ).toMatchObject({ scope: "workspace" });
    ports.mountinfo.mockReturnValue(
      `${plainMounts}2 1 8:1 ${release} ${project}/nested rw - ext4 /dev/vda1 rw\n`,
    );
    expect(rejection(() => inspectBwrapPath(releaseBwrap, project))).toMatchObject({
      scope: "workspace",
    });
    expectNoDispatch();
  });

  it("keeps the original rejection for a non-release bubblewrap", () => {
    expect(rejection(() => inspectBwrapPath(`${home}/bwrap`, project))).toMatchObject({
      scope: "process",
    });
    expectNoDispatch();
  });

  it("rejects ambiguous ancestor mounts before considering a deeper visible mount", () => {
    ports.mountinfo.mockReturnValue(
      `${plainMounts}2 1 8:2 / ${home} rw - ext4 /dev/vda2 rw\n` +
        `3 2 8:2 /hidden ${home}/.local rw - ext4 /dev/vda2 rw\n` +
        `4 2 8:3 / ${home} rw - ext4 /dev/vda3 rw\n`,
    );
    expect(rejection(() => inspectBwrapPath(releaseBwrap, project))).toMatchObject({
      message: "Linux 安装目录挂载视图不明确",
    });
    expectNoDispatch();
  });

  it("rejects a non-standalone program in the same layout", () => {
    vi.stubGlobal("__CODANT_STANDALONE__", false);
    expect(rejection(() => inspectBwrapPath(releaseBwrap, project))).toMatchObject({
      scope: "process",
    });
    expectNoDispatch();
  });
});
