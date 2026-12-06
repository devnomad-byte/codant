import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import type * as Fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import type * as Platform from "../src/platform.js";
import { LinuxNativeCloseError } from "../src/sandbox/linux-network-artifact.js";
import { SandboxManager } from "../src/sandbox/manager.js";
import * as platformLaunch from "../src/sandbox/platform-launch.js";
import { SandboxRuntime, SandboxRuntimeExecution } from "../src/sandbox/sandbox-runtime.js";
import type * as Storage from "../src/sandbox/windows-private-storage.js";

const ports = vi.hoisted(() => ({
  failedClose: undefined as Error | undefined,
  deny: vi.fn((): never => {
    throw new Error("Unexpected native execution in sandbox preparation fixture");
  }),
}));
vi.mock("node:child_process", () => ({
  spawn: ports.deny,
  spawnSync: ports.deny,
  exec: ports.deny,
  execSync: ports.deny,
  execFile: ports.deny,
  execFileSync: ports.deny,
  fork: ports.deny,
}));
vi.mock("../src/native-koffi.js", () => ({ loadKoffi: ports.deny }));
vi.mock("../src/platform.js", async (original) => ({
  ...(await original<typeof Platform>()),
  assertPrivateRuntimePath: async () => undefined,
}));
vi.mock("../src/sandbox/windows-private-storage.js", async (original) => ({
  ...(await original<typeof Storage>()),
  usesNativeWindowsPrivateStorage: () => false,
}));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof Fs>();
  return {
    ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      const file = await fs.open(...args);
      if (ports.failedClose !== undefined && String(args[0]).endsWith("facts.jsonl")) {
        vi.spyOn(file, "close").mockRejectedValueOnce(ports.failedClose);
      }
      return file;
    },
  };
});

afterEach(() => {
  expect(ports.deny).not.toHaveBeenCalled();
  ports.failedClose = undefined;
  ports.deny.mockClear();
  vi.restoreAllMocks();
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "codant-sandbox-prepare-"));
  const workspaceRoot = join(root, "workspace");
  await mkdir(workspaceRoot);
  const runtime = new SandboxRuntime({ dataDirectory: join(root, "data"), assertCurrent() {} });
  return { runtime, workspaceRoot };
}

async function phases(directory: string | undefined): Promise<string[]> {
  if (directory === undefined) throw new Error("Expected the original allocated resource");
  const content = await readFile(join(dirname(directory), "facts.jsonl"), "utf8");
  return content
    .trimEnd()
    .split("\n")
    .map((line) => (JSON.parse(line) as { phase: string }).phase);
}

it("retires the original resource when cancellation arrives as preparation finishes", async () => {
  const { runtime, workspaceRoot } = await fixture();
  const controller = new AbortController();
  const cancellation = new Error("Cancelled before preparation handoff");
  const originalInitialize = SandboxRuntimeExecution.prototype.initialize;
  let directory: string | undefined;
  vi.spyOn(SandboxRuntimeExecution.prototype, "initialize").mockImplementation(async function (
    this: SandboxRuntimeExecution,
    parent,
  ) {
    await originalInitialize.call(this, parent);
    directory = this.directory;
    controller.abort(cancellation);
  });
  try {
    await expect(
      runtime.prepare(workspaceRoot, { mode: "read-only" }, controller.signal),
    ).rejects.toBe(cancellation);
    expect(runtime.snapshot).toMatchObject({ state: "open", active: 0, retained: 0, confirmed: 1 });
    expect(await phases(directory)).toEqual(["prepared", "closed"]);
  } finally {
    await runtime.drain();
  }
});

it.each([false, true])(
  "settles an unused manager resource with original close failure %s",
  async (fail) => {
    const { runtime, workspaceRoot } = await fixture();
    const controller = new AbortController();
    const cancellation = new Error("Cancelled between allocation and launch");
    if (fail) ports.failedClose = new Error("Original file close was not confirmed");
    const manager = new SandboxManager({ workspaceRoot, runtime });
    const prepare = runtime.prepare.bind(runtime);
    let resource: SandboxRuntimeExecution | undefined;
    vi.spyOn(runtime, "prepare").mockImplementation(async (...args) => {
      resource = await prepare(...args);
      controller.abort(cancellation);
      return resource;
    });
    try {
      const result = manager.execute("echo preparation fixture", {
        mode: "read-only",
        signal: controller.signal,
      });
      if (fail) {
        const failure = await result.catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(AggregateError);
        expect(failure).toMatchObject({ cause: cancellation });
        const causes = (failure as AggregateError).errors as unknown[];
        expect(causes[0]).toBe(cancellation);
        expect(causes[1]).toMatchObject({ errors: [ports.failedClose] });
        expect(runtime.snapshot).toMatchObject({ active: 0, retained: 1, confirmed: 0 });
        expect(() => manager.assertSettled()).toThrow();
        await manager.drain();
      } else {
        await expect(result).rejects.toBe(cancellation);
      }
      manager.assertSettled();
      expect(runtime.snapshot).toMatchObject({
        state: "open",
        active: 0,
        retained: 0,
        confirmed: 1,
      });
      expect(await phases(resource?.directory)).toEqual(["prepared", "closed"]);
    } finally {
      manager.dispose();
      try {
        await manager.drain();
      } finally {
        await runtime.drain();
      }
    }
  },
);

it("leaves an already-bound inspection's failed close with the original owner", async () => {
  const { runtime, workspaceRoot } = await fixture();
  const close = vi.fn().mockImplementationOnce(() => {
    throw new Error("Original native inspection close remains unconfirmed");
  });
  const failure = new LinuxNativeCloseError([new Error("Original inspection failure")], close);
  vi.spyOn(platformLaunch, "resolvePlatformArgv").mockImplementationOnce(() => {
    throw failure;
  });
  const manager = new SandboxManager({ workspaceRoot, runtime });
  try {
    await expect(manager.execute("echo inspection fixture", { mode: "read-only" })).rejects.toBe(
      failure,
    );
    expect(close).toHaveBeenCalledOnce();
    expect(runtime.snapshot).toMatchObject({ active: 0, retained: 1, confirmed: 0 });
    await manager.drain();
    expect(close).toHaveBeenCalledTimes(2);
    manager.assertSettled();
  } finally {
    manager.dispose();
    try {
      await manager.drain();
    } finally {
      await runtime.drain();
    }
  }
});
