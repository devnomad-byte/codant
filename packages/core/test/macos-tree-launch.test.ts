import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { Duplex } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import {
  hasMacosTreeInstallation,
  prepareMacosTreeLaunch,
} from "../src/sandbox/macos-tree-launch.js";
import type { SandboxNativeContext } from "../src/sandbox/native-launch.js";

// Only the production launch controller runs. Files, signatures, child and IPC are RAM ports.
const ports = vi.hoisted(() => ({
  stat: vi.fn(),
  close: vi.fn(),
  deny: (): never => {
    throw new Error("Unselected external IO in macOS tree fixture");
  },
}));
vi.mock("node:fs", () => ({ lstatSync: ports.stat }));
vi.mock("node:child_process", () => ({
  spawn: ports.deny,
  spawnSync: ports.deny,
  exec: ports.deny,
  execSync: ports.deny,
  execFile: ports.deny,
  execFileSync: ports.deny,
  fork: ports.deny,
}));
vi.mock("../src/sandbox/macos-sandbox.js", () => ({
  MACOS_PATH_TO_SEATBELT_EXECUTABLE: "/usr/bin/sandbox-exec",
}));
vi.mock("../src/sandbox/macos-tree-artifact.js", () => ({
  macosTreeDirectory: () => "/installed/macos-tree",
  openInstalledMacosTree: () => ({ binary: "/installed/helper", close: ports.close }),
}));

const releases = new Set<() => void>();
afterEach(() => {
  for (const release of releases) release();
  releases.clear();
  ports.stat.mockReset();
  ports.close.mockClear();
});
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
function fixture(authorize: () => Promise<void> = async () => {}) {
  const writes: string[] = [];
  const stream = new Duplex({
    allowHalfOpen: false,
    read() {},
    write(chunk: Buffer, _encoding, done) {
      writes.push(chunk.toString());
      done();
    },
  });
  const child = Object.assign(new EventEmitter(), { stdio: [null, null, null, stream] });
  const context: SandboxNativeContext = {
    command: "echo fixture",
    workspaceRoot: "/work",
    cwd: "/work",
    mode: "read-only",
    tempDir: "/fixture",
    dataDirectory: "/data",
    ownerId: "owner",
    executionId: "fixture-id",
    env: {},
    readOnlyRoots: [],
    missingReadOnlyRoots: [],
    writableRoots: [],
  };
  const launch = prepareMacosTreeLaunch(context, ["-p", "(deny default)", "--", "/bin/sh"]);
  const hooks = {
    authorize: vi.fn(authorize),
    state: vi.fn(),
    output: ports.deny,
    inputComplete: ports.deny,
    fail: vi.fn(),
  };
  const control = launch.start(child as unknown as ChildProcess, hooks);
  const release = (): void => {
    child.emit("close", 125);
    stream.destroy();
  };
  releases.add(release);
  return {
    control,
    hooks,
    writes,
    launch,
    push: (text: string) => stream.push(Buffer.from(text)),
    childClose: (code: number) => child.emit("close", code),
    end: () => stream.push(null),
    close: (code: number) => {
      child.emit("close", code);
      stream.push(null);
    },
  };
}

it("accepts final control bytes after child close and requires the complete original handshake", async () => {
  const f = fixture();
  f.push("READY codant-macos-tree 1.0.0 fixture-id\n");
  await tick();
  expect(f.writes).toEqual(["GO codant-macos-tree 1.0.0 fixture-id\n"]);
  f.push("SPAWNED fixture-id\nEXIT fixture-id 0\n");
  await tick();
  expect(() => f.control.assertTreeSettled()).toThrow();
  // child 'close' and control bytes are separate original observations.
  f.childClose(0);
  f.push("SETTLED fixture-id\n");
  f.end();
  await f.control.drain();
  expect(f.hooks.fail).not.toHaveBeenCalled();
  expect(f.hooks.state.mock.calls).toEqual([["prepared"], ["spawned"], ["target-exit", 0]]);
  expect(f.launch.args.slice(0, 5)).toEqual([
    "--execution",
    "fixture-id",
    "--",
    "/usr/bin/sandbox-exec",
    "-p",
  ]);
});

it("revokes pending authorization without a late GO or target dispatch", async () => {
  let approve!: () => void;
  const f = fixture(
    () =>
      new Promise<void>((resolve) => {
        approve = resolve;
      }),
  );
  f.push("READY codant-macos-tree 1.0.0 fixture-id\n");
  await tick();
  f.control.requestStop();
  approve();
  f.close(125);
  await f.control.drain();
  expect(f.writes).toEqual([]);
  expect(f.hooks.state.mock.calls).toEqual([["prepared"]]);
});

it("does not turn UNKNOWN or a failed supervisor into confirmed tree closure", async () => {
  for (const ending of ["UNKNOWN fixture-id event_gap\n", "SETTLED fixture-id\n"]) {
    const f = fixture();
    f.push("READY codant-macos-tree 1.0.0 fixture-id\n");
    await tick();
    f.push(`SPAWNED fixture-id\nEXIT fixture-id 0\n${ending}`);
    await tick();
    f.close(125);
    await expect(f.control.drain()).rejects.toThrow("完整关闭证据");
  }
});

it("preserves an absent installation but rejects inspection errors and reports missing OS authorization", async () => {
  ports.stat.mockImplementationOnce(() => {
    throw Object.assign(new Error("absent"), { code: "ENOENT" });
  });
  expect(hasMacosTreeInstallation()).toBe(false);
  ports.stat.mockImplementationOnce(() => {
    throw Object.assign(new Error("denied"), { code: "EACCES" });
  });
  expect(hasMacosTreeInstallation).toThrow("denied");
  const f = fixture();
  f.push("UNAVAILABLE fixture-id not_entitled\n");
  await tick();
  f.close(125);
  await f.control.drain();
  expect(f.hooks.authorize).not.toHaveBeenCalled();
  expect(f.writes).toEqual([]);
  expect(f.hooks.fail.mock.calls[0]?.[0]?.message).toContain("not_entitled");
});
