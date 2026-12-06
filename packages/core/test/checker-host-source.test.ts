/** Actual Source/Registration; Host file provenance and native ownership are finite RAM boundaries. */
import type * as Fs from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HuntCheckerHost } from "../src/ant/hunt-checker-host.js";
import {
  HuntCheckerHostSource,
  type HuntCheckerHostRegistration,
} from "../src/ant/hunt-checker-source.js";
import type { WindowsCheckerCodeLease } from "../src/sandbox/windows-checker-code.js";

type NativeOptions = ConstructorParameters<typeof WindowsCheckerCodeLease>[0];
type HostLease = NonNullable<Parameters<typeof HuntCheckerHost.open>[1]>;
type NativeBoundary = {
  ready: Promise<void>;
  requestClose: () => void;
  close: () => Promise<void>;
  assertClosed: () => void;
};

const ports = vi.hoisted(() => ({
  denied: vi.fn((): never => {
    throw new Error("External IO forbidden in checker source RAM test");
  }),
  realpath: vi.fn<(path: string) => string>(),
  native: vi.fn<(options: NativeOptions) => NativeBoundary>(),
  open: vi.fn<typeof HuntCheckerHost.open>(),
}));
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof Fs>();
  const denied = Object.fromEntries(
    Object.entries(actual).map(([name, value]) => [
      name,
      typeof value === "function" ? ports.denied : value,
    ]),
  );
  const realpathSync = Object.assign(() => ports.denied(), { native: ports.realpath });
  return { ...denied, realpathSync, default: { ...denied, realpathSync } };
});
vi.mock("node:fs/promises", () => ({
  open: ports.denied,
  mkdir: ports.denied,
  lstat: ports.denied,
  stat: ports.denied,
  realpath: ports.denied,
  readFile: ports.denied,
  writeFile: ports.denied,
  mkdtemp: ports.denied,
  opendir: ports.denied,
  unlink: ports.denied,
  rm: ports.denied,
}));
vi.mock("node:child_process", () => ({
  spawn: ports.denied,
  spawnSync: ports.denied,
  exec: ports.denied,
  execSync: ports.denied,
  execFile: ports.denied,
  execFileSync: ports.denied,
  fork: ports.denied,
}));
vi.mock("../src/ant/hunt-checker-host.js", () => ({
  HuntCheckerHost: { open: ports.open },
}));
vi.mock("../src/sandbox/windows-checker-code.js", () => ({
  WindowsCheckerCodeLease: class {
    readonly ready: Promise<void>;
    readonly #boundary: NativeBoundary;
    constructor(options: NativeOptions) {
      this.#boundary = ports.native(options);
      this.ready = this.#boundary.ready;
    }
    requestClose(): void {
      this.#boundary.requestClose();
    }
    close(): Promise<void> {
      return this.#boundary.close();
    }
    assertClosed(): void {
      this.#boundary.assertClosed();
    }
  },
}));

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function nativeOwner(options: NativeOptions) {
  const prepared = deferred<undefined>();
  const closeStarted = deferred<undefined>();
  const allowClose = deferred<undefined>();
  let closing: Promise<void> | undefined;
  let closed = false;
  let issued = false;
  const ready = prepared.promise.then(() => {
    issued = true;
  });
  // Only this RAM native boundary handles its own abort listener and close gates.
  const requestClose = vi.fn(() => prepared.reject(new Error("RAM native lease revoked")));
  const abort = () => {
    if (!issued) requestClose();
  };
  options.signal.addEventListener("abort", abort, { once: true });
  const close = vi.fn(
    () =>
      (closing ??= (async () => {
        requestClose();
        closeStarted.resolve(undefined);
        await allowClose.promise;
        options.signal.removeEventListener("abort", abort);
        closed = true;
      })()),
  );
  const assertClosed = vi.fn(() => {
    if (!closed) throw new Error("Original RAM native close not confirmed");
  });
  return {
    options,
    prepared,
    closeStarted,
    allowClose,
    boundary: { ready, requestClose, close, assertClosed },
  };
}

const manifest = "a".repeat(64);
const dataDirectory = resolve("RAM", "checker-source-data");
const executable = resolve("RAM", "codant.exe");
const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
if (originalPlatform === undefined) throw new Error("Missing original process.platform descriptor");
const platformDescriptor = originalPlatform;
const cleanups: (() => Promise<void>)[] = [];

beforeEach(() => {
  Object.defineProperty(process, "platform", { ...platformDescriptor, value: "win32" });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.stubGlobal("fetch", ports.denied);
  ports.realpath.mockImplementation((path) => {
    expect(path).toBe(process.execPath);
    return executable;
  });
});
afterEach(async () => {
  try {
    for (const cleanup of cleanups.splice(0)) await cleanup();
    expect(ports.denied).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    ports.denied.mockClear();
    ports.realpath.mockReset();
    ports.native.mockReset();
    ports.open.mockReset();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    Object.defineProperty(process, "platform", platformDescriptor);
  }
});

function rig(count: number) {
  const source = new HuntCheckerHostSource(manifest);
  source.bind(dataDirectory);
  const registrations: HuntCheckerHostRegistration[] = [];
  const observations: Promise<void>[] = [];
  const natives: ReturnType<typeof nativeOwner>[] = [];
  const hosts: {
    lease: HostLease;
    issue: ReturnType<typeof deferred<undefined>>;
    host: HuntCheckerHost;
  }[] = [];
  const nativeCreated = Array.from({ length: count }, () =>
    deferred<ReturnType<typeof nativeOwner>>(),
  );
  const hostOpened = Array.from({ length: count }, () => deferred<(typeof hosts)[number]>());
  ports.native.mockImplementation((options) => {
    const created = nativeCreated[natives.length];
    if (created === undefined) throw new Error("Unexpected additional native owner");
    const native = nativeOwner(options);
    natives.push(native);
    created.resolve(native);
    return native.boundary;
  });
  ports.open.mockImplementation(async (sha256, lease) => {
    expect(sha256).toBe(manifest);
    expect(lease?.codeLease).toBeDefined();
    if (lease === undefined) throw new Error("Missing original Host guard");
    lease.assertCurrent();
    const opened = hostOpened[hosts.length];
    if (opened === undefined) throw new Error("Unexpected additional Host issuance");
    const issue = deferred<undefined>();
    // This replaces all Host filesystem/provenance work, retaining its original guard only.
    const host = Object.freeze({
      assertCurrent: lease.assertCurrent,
    }) as unknown as HuntCheckerHost;
    const entry = { lease, issue, host };
    hosts.push(entry);
    opened.resolve(entry);
    await issue.promise;
    return host;
  });
  cleanups.push(async () => {
    source.stop();
    const closing = registrations.map((registration) => registration.close());
    // Release only this test's registered finite gates; never clear unrelated timers or processes.
    for (const native of natives) {
      native.prepared.resolve(undefined);
      native.allowClose.resolve(undefined);
    }
    for (const host of hosts) host.issue.resolve(undefined);
    await Promise.all([...closing, ...observations]);
    await source.drain();
    for (const registration of registrations) registration.assertClosed();
  });
  return {
    source,
    natives,
    observe(promise: Promise<void>) {
      observations.push(promise);
      return promise;
    },
    nativeCreated(index: number) {
      const entry = nativeCreated[index];
      if (entry === undefined) throw new Error("Unexpected native readiness index");
      return entry.promise;
    },
    hostOpened(index: number) {
      const entry = hostOpened[index];
      if (entry === undefined) throw new Error("Unexpected Host issuance index");
      return entry.promise;
    },
    acquire(controller = new AbortController(), configSource?: string) {
      const assertCurrent = vi.fn();
      const progress = vi.fn();
      const registration = source.acquire({
        ...(configSource === undefined ? {} : { configSource }),
        signal: controller.signal,
        assertCurrent,
        progress,
      });
      registrations.push(registration);
      return { registration, controller, assertCurrent, progress };
    },
  };
}

it("constructs and binds source admission without checker layout, native startup or external IO", async () => {
  const source = new HuntCheckerHostSource(manifest);
  expect(source.hasActiveWork).toBe(false);
  expect(() =>
    source.acquire({ signal: new AbortController().signal, assertCurrent() {}, progress() {} }),
  ).toThrow("原checker来源准入已关闭或缺同daemon数据根");
  source.bind(dataDirectory);
  expect(() => source.bind(dataDirectory)).toThrow("checker来源只能绑定本daemon唯一解析的数据根");
  expect(ports.realpath).not.toHaveBeenCalled();
  expect(ports.native).not.toHaveBeenCalled();
  expect(ports.open).not.toHaveBeenCalled();
  await source.drain();
});

it("registers two Hunts synchronously and issues each Host only after its own native readiness", async () => {
  const original = rig(2);
  const configSource = resolve(dataDirectory, "config.toml");
  const first = original.acquire(new AbortController(), configSource);
  const second = original.acquire();
  expect(original.source.hasActiveWork).toBe(true);
  expect(ports.native).not.toHaveBeenCalled();
  expect(ports.open).not.toHaveBeenCalled();
  const [nativeA, nativeB] = await Promise.all([
    original.nativeCreated(0),
    original.nativeCreated(1),
  ]);
  expect(nativeA.options).toMatchObject({
    dataDirectory,
    configSource,
    hostExecutable: executable,
    manifestSHA256: manifest,
  });
  expect(nativeB.options.signal).toBe(second.controller.signal);
  expect(nativeB.options).not.toHaveProperty("configSource");
  expect(ports.open).not.toHaveBeenCalled();
  nativeA.prepared.resolve(undefined);
  const openedA = await original.hostOpened(0);
  expect(ports.open).toHaveBeenCalledTimes(1);
  openedA.issue.resolve(undefined);
  const hostA = await first.registration.ready;
  nativeB.prepared.resolve(undefined);
  const openedB = await original.hostOpened(1);
  openedB.issue.resolve(undefined);
  const hostB = await second.registration.ready;
  expect(hostA).not.toBe(hostB);
  original.source.stop();
  expect(() => original.acquire()).toThrow("原checker来源准入已关闭或缺同daemon数据根");
  expect(() => hostA.assertCurrent()).not.toThrow();
  expect(() => hostB.assertCurrent()).not.toThrow();
  first.controller.abort(new Error("only first Hunt cancelled"));
  expect(() => hostA.assertCurrent()).toThrow("only first Hunt cancelled");
  expect(() => hostB.assertCurrent()).not.toThrow();
  const closeA = first.registration.close();
  await nativeA.closeStarted.promise;
  expect(nativeB.boundary.requestClose).not.toHaveBeenCalled();
  expect(nativeB.boundary.close).not.toHaveBeenCalled();
  nativeA.allowClose.resolve(undefined);
  await closeA;
  expect(original.source.hasActiveWork).toBe(true);
  expect(() => hostA.assertCurrent()).toThrow("本次Hunt checker来源使用权已撤销");
  expect(() => hostB.assertCurrent()).not.toThrow();
});

it("seals admission and retains registration through original ready and physical native close gates", async () => {
  const original = rig(1);
  const hunt = original.acquire();
  const native = await original.nativeCreated(0);
  native.prepared.resolve(undefined);
  const opened = await original.hostOpened(0);
  let closed = false;
  const closing = hunt.registration.close();
  expect(hunt.registration.close()).toBe(closing);
  const closedObserved = original.observe(
    closing.then(() => {
      closed = true;
    }),
  );
  original.source.stop();
  expect(() => original.acquire()).toThrow("原checker来源准入已关闭或缺同daemon数据根");
  expect(native.boundary.requestClose).not.toHaveBeenCalled();
  expect(native.boundary.close).not.toHaveBeenCalled();
  expect(original.source.hasActiveWork).toBe(true);
  expect(() => opened.host.assertCurrent()).toThrow("本次Hunt checker来源使用权已撤销");
  opened.issue.resolve(undefined);
  await expect(hunt.registration.ready).rejects.toThrow("本次Hunt checker来源使用权已撤销");
  await native.closeStarted.promise;
  expect(native.boundary.requestClose).toHaveBeenCalledOnce();
  let drained = false;
  const draining = original.observe(
    original.source.drain().then(() => {
      drained = true;
    }),
  );
  expect(closed).toBe(false);
  expect(drained).toBe(false);
  expect(original.source.hasActiveWork).toBe(true);
  expect(() => hunt.registration.assertClosed()).toThrow("本次Hunt checker来源物理资源尚未闭合");
  native.allowClose.resolve(undefined);
  await Promise.all([closedObserved, draining]);
  expect(closed).toBe(true);
  expect(drained).toBe(true);
  expect(original.source.hasActiveWork).toBe(false);
  expect(() => hunt.registration.assertClosed()).not.toThrow();
  expect(() => opened.host.assertCurrent()).toThrow("本次Hunt checker来源使用权已撤销");
});
