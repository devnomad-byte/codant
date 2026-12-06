/** Actual TS lease/process owner; its native sidecar and all IO are RAM streams. */
import { EventEmitter, once } from "node:events";
import { resolve } from "node:path";
import { PassThrough } from "node:stream";
import { randomUUID } from "node:crypto";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type * as Fs from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WindowsCheckerInputLease } from "../src/sandbox/windows-checker-input.js";
import { prepareWindowsNativeLaunch } from "../src/sandbox/win32-native.js";
import type {
  SandboxNativeContext,
  SandboxNativeControl,
  SandboxNativeLaunch,
} from "../src/sandbox/native-launch.js";

const ports = vi.hoisted(() => ({
  spawn: vi.fn(),
  inspect: vi.fn(),
  close: vi.fn(),
  denied: vi.fn((): never => {
    throw new Error("Real IO forbidden in checker input RAM test");
  }),
}));
vi.mock("node:child_process", () => ({
  spawn: ports.spawn,
  exec: ports.denied,
  execFile: ports.denied,
  fork: ports.denied,
  spawnSync: ports.denied,
  execSync: ports.denied,
  execFileSync: ports.denied,
}));
vi.mock("../src/sandbox/windows-native-artifact.js", () => ({
  inspectWindowsNativeArtifact: ports.inspect,
  windowsNativeDirectory: () => resolve("RAM", "sidecar"),
}));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof Fs>();
  const fake = Object.fromEntries(
    Object.entries(fs).map(([key, value]) => [
      key,
      typeof value === "function" ? ports.denied : value,
    ]),
  );
  return { ...fake, default: fake };
});
vi.mock("node:fs/promises", () =>
  Object.fromEntries(
    "open readFile writeFile mkdir mkdtemp rm unlink stat lstat realpath readdir opendir"
      .split(" ")
      .map((name) => [name, ports.denied]),
  ),
);
vi.mock("node:net", () => ({
  connect: ports.denied,
  createConnection: ports.denied,
  createServer: ports.denied,
}));
vi.mock("node:http", () => ({
  request: ports.denied,
  get: ports.denied,
  createServer: ports.denied,
}));
vi.mock("node:https", () => ({
  request: ports.denied,
  get: ports.denied,
  createServer: ports.denied,
}));

const children: ChildProcessWithoutNullStreams[] = [];
const accepted: Promise<unknown>[] = [];
const requests: { type: string; ownerId: string }[] = [];
function framed(value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(value)),
    header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  return Buffer.concat([header, body]);
}
beforeEach(() => {
  vi.stubGlobal("fetch", ports.denied);
  ports.inspect.mockReturnValue({ broker: resolve("RAM", "sandbox.exe"), close: ports.close });
  ports.spawn.mockImplementation(() => {
    const stdin = new PassThrough(),
      stdout = new PassThrough(),
      stderr = new PassThrough();
    const child = Object.assign(new EventEmitter(), {
      pid: 1000 + children.length,
      stdin,
      stdout,
      stderr,
    }) as unknown as ChildProcessWithoutNullStreams;
    children.push(child);
    let pending = Buffer.alloc(0),
      ownerId: string | undefined;
    stdin.on("data", (raw: Buffer) => {
      pending = Buffer.concat([pending, raw]);
      while (pending.length >= 4 && pending.length >= pending.readUInt32LE(0) + 4) {
        const size = pending.readUInt32LE(0);
        const value = JSON.parse(pending.subarray(4, size + 4).toString()) as {
          ownerId: string;
          message: {
            type: string;
            dataDirectory: string;
            parent: string;
            name: string;
            networkMode: string;
            networkOwnerId: string;
            networkPolicyId: string;
          };
        };
        pending = pending.subarray(size + 4);
        requests.push({ type: value.message.type, ownerId: value.ownerId });
        if (value.message.type === "input-acquire") {
          ownerId = value.ownerId;
          const m = value.message;
          queueMicrotask(() =>
            stdout.write(
              framed({
                version: 1,
                ownerId,
                message: {
                  type: "input-ready",
                  domain: {
                    root: resolve(m.parent, m.name),
                    dataDirectory: m.dataDirectory,
                    networkMode: m.networkMode,
                    networkOwnerId: m.networkOwnerId,
                    networkPolicyId: m.networkPolicyId,
                    selectedAccountSid: "S-1-5-21-1-2-3-1001",
                    installationSHA256: "a".repeat(64),
                    rootVolume: "1",
                    rootFileId: "b".repeat(32),
                    dev: "1",
                    ino: "100",
                  },
                },
              }),
            ),
          );
        } else {
          expect(value.message.type).toBe("input-close");
          expect(value.ownerId).toBe(ownerId);
          stdin.once("finish", () =>
            queueMicrotask(() => {
              stdout.end(
                framed({ version: 1, ownerId, message: { type: "input-closed", active: 0 } }),
              );
              stderr.end();
              queueMicrotask(() => {
                stdin.destroy();
                stdout.destroy();
                stderr.destroy();
                child.emit("close", 0, null);
              });
            }),
          );
        }
      }
    });
    queueMicrotask(() => child.emit("spawn"));
    return child;
  });
});
afterEach(async () => {
  try {
    await Promise.allSettled(accepted);
    expect(ports.denied).not.toHaveBeenCalled();
    for (const child of children) {
      expect(child.stdin.destroyed).toBe(true);
      expect(child.stdout.destroyed).toBe(true);
      expect(child.stderr.destroyed).toBe(true);
    }
  } finally {
    accepted.length = 0;
    children.length = 0;
    requests.length = 0;
    vi.unstubAllGlobals();
    ports.spawn.mockReset();
    ports.inspect.mockReset();
    ports.close.mockReset();
    ports.denied.mockClear();
  }
});

it("keeps exact input permission alive until explicit retirement and preserves business loss and original first-close failure", async () => {
  const construct = (guard: () => void = () => {}) =>
    new WindowsCheckerInputLease({
      path: resolve("RAM", "inputs", randomUUID()),
      dataDirectory: resolve("RAM", "data"),
      network: { mode: "off", ownerId: randomUUID(), policyId: "c".repeat(64) },
      signal: new AbortController().signal,
      assertCurrent: guard,
      progress: () => {},
    });
  const first = construct();
  accepted.push(first.ready);
  await first.ready;
  first.assertCurrent();
  expect(requests.map((r) => r.type)).toEqual(["input-acquire"]);
  expect(ports.close).not.toHaveBeenCalled();
  const original = first.close();
  accepted.push(original);
  expect(first.close()).toBe(original);
  await original;
  first.assertClosed();
  expect(requests.map((r) => r.type)).toEqual(["input-acquire", "input-close"]);

  let calls = 0;
  const lost = new Error("Original business guard lost at ready");
  const second = construct(() => {
    if (++calls === 2) throw lost;
  });
  accepted.push(second.ready);
  await expect(second.ready).rejects.toBe(lost);
  expect(() => second.assertCurrent()).toThrow();
  const retired = second.close();
  accepted.push(retired);
  await retired;
  second.assertClosed(); // Business loss must not become protocol/physical failure.

  const firstClose = new Error("Original helper FD first close unknown");
  ports.close.mockImplementationOnce(() => {
    throw firstClose;
  });
  const third = construct();
  accepted.push(third.ready);
  await third.ready;
  const unknown = third.close();
  accepted.push(unknown);
  await expect(unknown).rejects.toBe(firstClose);
  expect(third.close()).toBe(unknown);
  try {
    third.assertClosed();
    throw new Error("Unknown first close was accepted");
  } catch (cause) {
    expect(cause).toBeInstanceOf(Error);
    expect((cause as Error).cause).toBe(firstClose);
  }
  expect(ports.close).toHaveBeenCalledTimes(3);
});

function inputOptions(
  controller = new AbortController(),
): ConstructorParameters<typeof WindowsCheckerInputLease>[0] {
  return {
    path: resolve("RAM", "inputs", randomUUID()),
    dataDirectory: resolve("RAM", "data"),
    network: { mode: "off", ownerId: randomUUID(), policyId: "c".repeat(64) },
    signal: controller.signal,
    assertCurrent: () => {},
    progress: () => {},
  };
}

it("input proof describe preserves the original live domain and rejects wrong bindings and invalid receivers", async () => {
  const controller = new AbortController(),
    options = inputOptions(controller);
  const lease = new WindowsCheckerInputLease(options);
  const errors: unknown[] = [];
  accepted.push(lease.ready);
  try {
    expect(() => lease.describe(options.dataDirectory, options.network)).toThrow();
    expect(() =>
      WindowsCheckerInputLease.prototype.describe.call(
        {} as WindowsCheckerInputLease,
        options.dataDirectory,
        options.network,
      ),
    ).toThrow();
    const original = await lease.ready;
    expect(lease.describe(options.dataDirectory, options.network)).toBe(original);
    expect(lease.describe(options.dataDirectory, options.network)).toBe(original);
    expect(Object.isFrozen(original)).toBe(true);
    expect(() => lease.describe(resolve("RAM", "other-data"), options.network)).toThrow();
    for (const network of [
      { ...options.network, mode: "full" as const },
      { ...options.network, ownerId: randomUUID() },
      { ...options.network, policyId: "d".repeat(64) },
    ])
      expect(() => lease.describe(options.dataDirectory, network)).toThrow();
    controller.abort(new Error("RAM original task admission withdrawn"));
    expect(() => lease.describe(options.dataDirectory, options.network)).toThrow();
  } catch (cause) {
    errors.push(cause);
  } finally {
    try {
      const closed = lease.close();
      accepted.push(closed);
      await closed;
      lease.assertClosed();
    } catch (cause) {
      errors.push(cause);
    }
  }
  if (errors.length > 0) throw new AggregateError(errors, "Original describe or retirement failed");
  expect(() => lease.describe(options.dataDirectory, options.network)).toThrow();
});

it.skipIf(process.platform !== "win32")(
  "input proof launch serializes two original live domains and rejects invalid leases before artifact inspection",
  async () => {
    const first = inputOptions(),
      second = { ...inputOptions(), network: first.network };
    const leases = [new WindowsCheckerInputLease(first), new WindowsCheckerInputLease(second)];
    accepted.push(...leases.map((lease) => lease.ready));
    // The installation/route port is RAM. The native launch producer and framed controller are actual.
    const runtime = {
      assertCurrent: vi.fn(),
      prepare: vi.fn(async () => ({ port: 0, sid: "S-1-5-21-1-2-3-1999" })),
    } as unknown as NonNullable<SandboxNativeContext["windowsRuntime"]>;
    const context: SandboxNativeContext = {
      command: [resolve("RAM", "fixed-node")],
      workspaceRoot: first.path,
      cwd: first.path,
      mode: "read-only",
      tempDir: resolve("RAM", "temp"),
      dataDirectory: first.dataDirectory,
      ownerId: randomUUID(),
      executionId: randomUUID(),
      network: { policy: { mode: first.network.mode } } as NonNullable<
        SandboxNativeContext["network"]
      >,
      networkIdentity: { ownerId: first.network.ownerId, policyId: first.network.policyId },
      windowsRuntime: runtime,
      checkerInputs: leases,
      env: {},
      readOnlyRoots: [first.path, second.path],
      missingReadOnlyRoots: [],
      writableRoots: [],
    };
    const prepare = (value: SandboxNativeContext) => {
      const original = prepareWindowsNativeLaunch(value);
      accepted.push(original);
      return original;
    };
    let launch: SandboxNativeLaunch | undefined, control: SandboxNativeControl | undefined;
    let native:
      | {
          child: ChildProcessWithoutNullStreams;
          stdin: PassThrough;
          stdout: PassThrough;
          stderr: PassThrough;
        }
      | undefined;
    const sent: unknown[] = [],
      failures: Error[] = [],
      errors: unknown[] = [];
    try {
      const domains = await Promise.all(leases.map((lease) => lease.ready));
      const inspections = ports.inspect.mock.calls.length;
      for (const invalid of [
        { ...context, checkerInputs: [leases[0] as WindowsCheckerInputLease] },
        { ...context, dataDirectory: resolve("RAM", "wrong-data") },
        {
          ...context,
          networkIdentity: { ownerId: first.network.ownerId, policyId: "e".repeat(64) },
        },
      ])
        await expect(prepare(invalid)).rejects.toThrow();
      expect(ports.inspect).toHaveBeenCalledTimes(inspections);
      launch = await prepare(context);
      const stdin = new PassThrough(),
        stdout = new PassThrough(),
        stderr = new PassThrough();
      const child = Object.assign(new EventEmitter(), {
        pid: 2000,
        stdin,
        stdout,
        stderr,
      }) as unknown as ChildProcessWithoutNullStreams;
      native = { child, stdin, stdout, stderr };
      children.push(child);
      let pending = Buffer.alloc(0);
      stdin.on("data", (raw: Buffer) => {
        pending = Buffer.concat([pending, raw]);
        while (pending.length >= 4 && pending.length >= pending.readUInt32LE(0) + 4) {
          const size = pending.readUInt32LE(0);
          sent.push(JSON.parse(pending.subarray(4, size + 4).toString()) as unknown);
          pending = pending.subarray(size + 4);
        }
      });
      control = launch.start(child, {
        authorize: async () => {},
        state: () => {},
        output: ports.denied,
        inputComplete: () => {},
        fail: (cause) => {
          failures.push(cause);
        },
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        version: 1,
        ownerId: context.ownerId,
        executionId: context.executionId,
        message: {
          type: "prepare",
          request: {
            inputDomains: domains,
            dataDirectory: first.dataDirectory,
            workspaceRoot: first.path,
            readOnlyRoots: [first.path, second.path],
            network: { ...context.networkIdentity, mode: first.network.mode },
          },
        },
      });
    } catch (cause) {
      errors.push(cause);
    } finally {
      try {
        if (native !== undefined) {
          const finished = once(native.stdin, "finish");
          accepted.push(finished);
          control?.requestStop();
          for (const message of [
            { type: "prepared" },
            { type: "input-complete" },
            { type: "tree-settled", code: 1, active: 0, stopped: true },
          ])
            native.stdout.write(
              framed({
                version: 1,
                ownerId: context.ownerId,
                executionId: context.executionId,
                message,
              }),
            );
          // Only RAM streams are ended on a failed assertion. The real controller still must prove its phase.
          if (!native.stdin.writableEnded) native.stdin.end();
          await finished;
          native.stdout.end();
          native.stderr.end();
          const closed = [native.stdin, native.stdout, native.stderr].map((stream) => {
            if (stream.closed) return Promise.resolve([]);
            const original = once(stream, "close");
            stream.destroy();
            return original;
          });
          accepted.push(...closed);
          await Promise.all(closed);
          native.child.emit("close", 0, null);
          if (control !== undefined) {
            const drained = control.drain();
            accepted.push(drained);
            await drained;
            control.assertTreeSettled();
          }
        }
      } catch (cause) {
        errors.push(cause);
      }
      try {
        launch?.closeArtifact();
      } catch (cause) {
        errors.push(cause);
      }
      const closed = leases.map((lease) => lease.close());
      accepted.push(...closed);
      const results = await Promise.allSettled(closed);
      for (const result of results) if (result.status === "rejected") errors.push(result.reason);
      for (const lease of leases) {
        try {
          lease.assertClosed();
        } catch (cause) {
          errors.push(cause);
        }
      }
    }
    if (errors.length > 0) throw new AggregateError(errors, "Original launch or retirement failed");
    expect(failures).toEqual([]);
    const inspections = ports.inspect.mock.calls.length;
    await expect(prepare(context)).rejects.toThrow();
    expect(ports.inspect).toHaveBeenCalledTimes(inspections);
  },
);
