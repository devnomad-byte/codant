/** Real startup, task and artifact owners; filesystem, Win32 FFI and external processes are RAM-only. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as Ant from "@codant/core/ant";
import { FakeClock, PheromoneBus } from "@codant/core/bus";
import { ScoutExecution } from "../src/scout-execution.js";
import { ScoutTaskOwner } from "../src/scout-task-owner.js";
import { isClosedWindowsPrivacyRejection } from "../../core/src/runtime-privacy-win32.js";

const ram = vi.hoisted(() => {
  const refs = new WeakMap<Buffer, Buffer>();
  const addresses = new WeakMap<Buffer, bigint>();
  const allocations = new Set<Buffer>(),
    handles = new Set<Buffer>(),
    descriptors = new Set<Buffer>();
  const sid = (rid: number) => {
    const value = Buffer.alloc(16);
    value[0] = 1;
    value[1] = 2;
    value[7] = 5;
    value.writeUInt32LE(21, 8);
    value.writeUInt32LE(rid, 12);
    return value;
  };
  return {
    refs,
    addresses,
    allocations,
    handles,
    descriptors,
    deny: vi.fn((): never => {
      throw new Error("Unexpected external IO in RAM startup");
    }),
    user: sid(1001),
    foreign: sid(2002),
    rights: 0,
    fakeFilesystem: false,
    inspectNative: false,
    inspectionFailure: undefined as Error | undefined,
    inspections: [] as string[],
    nativeAttributeCode: undefined as number | undefined,
    nativeAttributeFailure: undefined as Error | undefined,
    nativeAttributePaths: [] as string[],
    realpath: vi.fn((path: string) => path),
  };
});
vi.mock("node:fs", () => {
  const known = {
    realpathSync: Object.assign((path: string) => ram.realpath(path), { native: ram.realpath }),
    realpath: Object.assign(() => ram.deny(), { native: ram.deny }),
    lstatSync: (path: string) => {
      if (!ram.inspectNative) return ram.deny();
      ram.inspections.push(path);
      if (ram.inspectionFailure !== undefined) throw ram.inspectionFailure;
      ram.rights = 0x1301bf;
      return { isDirectory: () => true, isSymbolicLink: () => false };
    },
  };
  return new Proxy(known, {
    get: (target, key) =>
      key === "then" ? undefined : key in target ? Reflect.get(target, key) : ram.deny,
    has: () => true,
  });
});
vi.mock("node:fs/promises", () => {
  const known = {
    lstat: async () => {
      if (!ram.fakeFilesystem) return ram.deny();
      return {
        dev: 1n,
        ino: 1n,
        uid: 1n,
        mode: 0o700n,
        isDirectory: () => true,
        isSymbolicLink: () => false,
        isFile: () => false,
      };
    },
    realpath: async (path: string) => {
      if (!ram.fakeFilesystem) return ram.deny();
      return path;
    },
  };
  return new Proxy(known, {
    get: (target, key) =>
      key === "then" ? undefined : key in target ? Reflect.get(target, key) : ram.deny,
    has: () => true,
  });
});
vi.mock(
  "node:child_process",
  () =>
    new Proxy(
      {},
      { get: (_target, key) => (key === "then" ? undefined : ram.deny), has: () => true },
    ),
);
// Keep the real package exports, replacing only HuntArtifact with its real current source module.
vi.mock("@codant/core/ant", async (original) => ({
  ...(await original<typeof Ant>()),
  HuntArtifact: (await import("../../core/src/ant/hunt-artifact.js")).HuntArtifact,
}));
vi.mock("../../core/src/native-koffi.js", () => ({ loadKoffi: ram.deny }));
vi.mock("../../core/src/sandbox/win32-ffi.js", () => {
  const allocate = (size: number) => {
    const value = Buffer.alloc(size);
    ram.allocations.add(value);
    return value;
  };
  const handle = () => {
    const value = Buffer.alloc(8);
    ram.handles.add(value);
    return value;
  };
  const api = {
    getFileAttributesW: (path: string) => {
      if (/[\\/]native[\\/]windows-(?:x64|arm64)[\\/]?$/u.test(path)) {
        ram.nativeAttributePaths.push(path);
        if (ram.nativeAttributeFailure !== undefined) throw ram.nativeAttributeFailure;
        if (ram.nativeAttributeCode !== undefined) return 0xffff_ffff;
      }
      return 0x10;
    },
    getLastError: () =>
      ram.nativeAttributePaths.length > 0 ? (ram.nativeAttributeCode ?? 122) : 122,
    openProcess: handle,
    openProcessToken: (_process: Buffer, _access: number, output: Buffer) => {
      ram.refs.set(output, handle());
      return 1;
    },
    getTokenInformation: (
      _token: Buffer,
      cls: number,
      output: Buffer | null,
      size: number,
      needed: Buffer,
    ) => {
      expect(cls).toBe(1);
      needed.writeUInt32LE(32);
      if (output === null) {
        expect(size).toBe(0);
        return 0;
      }
      expect(size).toBe(32);
      ram.user.copy(output, 16);
      const user = output.subarray(16);
      ram.refs.set(output, user);
      ram.addresses.set(output, 0x1000n);
      ram.addresses.set(user, 0x1010n);
      return 1;
    },
    isValidSid: () => 1,
    getNamedSecurityInfoW: (
      _path: string,
      object: number,
      info: number,
      owner: Buffer,
      _group: Buffer,
      dacl: Buffer,
      _sacl: Buffer,
      output: Buffer,
    ) => {
      expect([object, info]).toEqual([1, 5]);
      const acl = Buffer.alloc(32);
      acl[0] = 2;
      acl.writeUInt16LE(32, 2);
      acl.writeUInt16LE(1, 4);
      acl.writeUInt16LE(24, 10);
      acl.writeUInt32LE(ram.rights >>> 0, 12);
      ram.foreign.copy(acl, 16);
      const descriptor = Buffer.alloc(8);
      ram.descriptors.add(descriptor);
      ram.refs.set(owner, ram.user);
      ram.refs.set(dacl, acl);
      ram.refs.set(output, descriptor);
      return 0;
    },
    closeHandle: (value: Buffer) => {
      expect(ram.handles.delete(value)).toBe(true);
      return 1;
    },
    localFree: (value: Buffer) => {
      expect(ram.descriptors.delete(value)).toBe(true);
      return null;
    },
  };
  return {
    win32Ffi: () => api,
    allocPtrSlot: () => allocate(8),
    allocUint32: () => allocate(4),
    decodePtr: (value: Buffer) => ram.refs.get(value) ?? null,
    decodePtrAt: (value: Buffer, offset: number) => {
      expect(offset).toBe(0);
      return ram.refs.get(value) ?? null;
    },
    decodeUint8At: (value: Buffer, offset: number) => value.readUInt8(offset),
    decodeUint16At: (value: Buffer, offset: number) => value.readUInt16LE(offset),
    decodeUint32At: (value: Buffer, offset: number) => value.readUInt32LE(offset),
    decodeUint32: (value: Buffer) => value.readUInt32LE(0),
    isNullPtr: (value: Buffer | null) => value === null,
    ptrAddress: (value: Buffer) => {
      const at = ram.addresses.get(value);
      expect(at).toBeDefined();
      return at;
    },
    sameSidAt: (left: Buffer, l: number, right: Buffer, r: number) =>
      left.subarray(l, l + 16).equals(right.subarray(r, r + 16)),
    koffiFree: (value: Buffer) => {
      expect(ram.allocations.delete(value)).toBe(true);
    },
    Win32Error: class extends Error {
      readonly api: string;
      readonly win32Code: number;
      constructor(api: string, win32Code: number, detail?: string) {
        super(`${api} failed (Win32 ${win32Code})${detail === undefined ? "" : `: ${detail}`}`);
        this.name = "Win32Error";
        this.api = api;
        this.win32Code = win32Code;
      }
    },
  };
});
function settled() {
  expect(ram.allocations.size).toBe(0);
  expect(ram.handles.size).toBe(0);
  expect(ram.descriptors.size).toBe(0);
}
beforeEach(() => {
  settled();
  ram.rights = 0;
  ram.fakeFilesystem = false;
  ram.inspectNative = false;
  ram.inspectionFailure = undefined;
  ram.inspections.length = 0;
  ram.nativeAttributeCode = undefined;
  ram.nativeAttributeFailure = undefined;
  ram.nativeAttributePaths.length = 0;
  ram.deny.mockClear();
  ram.realpath.mockReset().mockImplementation((path) => path);
});
afterEach(settled);

it("retains startup failure while retiring the real task owner after a proven pre-open rejection", async () => {
  if (process.platform !== "win32") return;
  ram.fakeFilesystem = true;
  ram.inspectNative = true;
  ram.rights = 0;
  const bus = new PheromoneBus(new FakeClock());
  const task = bus.submit({ title: "RAM native installation rejection" });
  const failures: unknown[] = [],
    closedTasks: string[] = [];
  const tasks = new ScoutTaskOwner(
    (error) => failures.push(error),
    (id) => closedTasks.push(id),
  );
  const holdArtifact = vi.spyOn(tasks, "holdArtifact");
  const evidence = vi.spyOn(bus, "appendEvidence");
  const execution = new ScoutExecution({
    bus,
    tasks,
    dataDir: "D:\\codant-test-fixtures\\RAM-only\\data",
    writeScope: { bindGeneration() {} },
    lifecycle: { assertSettled() {} },
    history: { assertSettled() {} },
    subtasks: { assertHandoffSettled() {}, assertDescendantsSettled() {} },
    onFatal: ram.deny,
  } as unknown as ConstructorParameters<typeof ScoutExecution>[0]);
  const workspace = "D:\\codant-test-fixtures\\RAM-only\\workspace";
  let original: unknown;
  let artifact: ReturnType<typeof tasks.captureArtifact>;
  const done = execution.start(task.id, workspace, async (signal, begin) => {
    const preparation = begin("ram-scout", signal);
    try {
      await preparation.prepareArtifact(workspace, workspace);
    } catch (error) {
      original = error;
      artifact = holdArtifact.mock.calls[0]?.[2];
      throw error;
    }
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      done,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("RAM original task did not settle")), 1000);
      }),
    ]);
    expect(original).toBeInstanceOf(Error);
    expect((original as Error).message).toMatch(/DACL grants sensitive access/);
    expect(isClosedWindowsPrivacyRejection(original)).toBe(true);
    expect(failures).toContain(original);
    expect(artifact?.retained.provenance.descriptorAcquired).toBe(false);
    expect(() => artifact?.assertSettled()).not.toThrow();
    expect(bus.taskGet(task.id).task.status).toBe("failed");
    expect(bus.taskGet(task.id).task.failure).toContain((original as Error).message);
    expect(evidence.mock.calls.some(([, text]) => text.includes("no-descriptor-acquired"))).toBe(
      true,
    );
    expect(evidence.mock.calls.some(([, text]) => text.includes("task-startup-failure"))).toBe(
      true,
    );
    expect(closedTasks).toEqual([task.id]);
    expect(tasks.hasActiveWork).toBe(false);
    expect(ram.inspections.length).toBeGreaterThan(0);
    expect(ram.deny).not.toHaveBeenCalled();
    settled();
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    evidence.mockRestore();
    holdArtifact.mockRestore();
    tasks.executionFor(task.id)?.close();
  }
});

it("retains the original startup owner when native installation inspection has an unknown failure", async () => {
  if (process.platform !== "win32") return;
  ram.fakeFilesystem = true;
  ram.inspectNative = true;
  ram.rights = 0;
  const sentinel = (ram.inspectionFailure = new Error("RAM unknown original inspection failure"));
  const bus = new PheromoneBus(new FakeClock());
  const task = bus.submit({ title: "RAM unknown native inspection" });
  const failures: unknown[] = [],
    closedTasks: string[] = [];
  const tasks = new ScoutTaskOwner(
    (error) => failures.push(error),
    (id) => closedTasks.push(id),
  );
  const holdArtifact = vi.spyOn(tasks, "holdArtifact");
  const evidence = vi.spyOn(bus, "appendEvidence");
  const execution = new ScoutExecution({
    bus,
    tasks,
    dataDir: "D:\\codant-test-fixtures\\RAM-only\\data",
    writeScope: { bindGeneration() {} },
    lifecycle: { assertSettled() {} },
    history: { assertSettled() {} },
    subtasks: { assertHandoffSettled() {}, assertDescendantsSettled() {} },
    onFatal: ram.deny,
  } as unknown as ConstructorParameters<typeof ScoutExecution>[0]);
  const workspace = "D:\\codant-test-fixtures\\RAM-only\\workspace";
  let original: unknown;
  let artifact: ReturnType<typeof tasks.captureArtifact>;
  const done = execution.start(task.id, workspace, async (signal, begin) => {
    const preparation = begin("ram-scout", signal);
    try {
      await preparation.prepareArtifact(workspace, workspace);
    } catch (error) {
      original = error;
      artifact = holdArtifact.mock.calls[0]?.[2];
      throw error;
    }
  });
  const record = tasks.capture(task.id);
  let returned = false;
  void done.then(() => {
    returned = true;
  });
  try {
    await tasks.drainBusiness();
    expect(original).toBe(sentinel);
    expect(isClosedWindowsPrivacyRejection(original)).toBe(false);
    expect(tasks.capture(task.id)).toBe(record);
    expect(tasks.hasActiveWork).toBe(true);
    expect(returned).toBe(false);
    expect(bus.taskGet(task.id).task.status).toBe("claimed");
    expect(() => artifact?.assertSettled()).toThrow();
    expect(tasks.settleResources().length).toBeGreaterThan(0);
    expect(evidence.mock.calls.some(([, text]) => text.includes("no-descriptor-acquired"))).toBe(
      false,
    );
    expect(closedTasks).toEqual([]);
    expect(ram.inspections).toHaveLength(1);
    expect(ram.deny).not.toHaveBeenCalled();
    settled();
  } finally {
    // RAM-only lease timer: cleanup cannot claim the product owner or original resource closed.
    tasks.executionFor(task.id)?.close();
    evidence.mockRestore();
    holdArtifact.mockRestore();
  }
});

function startNativeAttributeTask() {
  ram.fakeFilesystem = true;
  ram.inspectNative = true;
  const bus = new PheromoneBus(new FakeClock());
  const task = bus.submit({ title: "RAM native helper attributes" });
  const failures: unknown[] = [],
    closedTasks: string[] = [];
  const tasks = new ScoutTaskOwner(
    (error) => failures.push(error),
    (id) => closedTasks.push(id),
  );
  const holdArtifact = vi.spyOn(tasks, "holdArtifact");
  const evidence = vi.spyOn(bus, "appendEvidence");
  const execution = new ScoutExecution({
    bus,
    tasks,
    dataDir: "D:\\codant-test-fixtures\\RAM-only\\data",
    writeScope: { bindGeneration() {} },
    lifecycle: { assertSettled() {} },
    history: { assertSettled() {} },
    subtasks: { assertHandoffSettled() {}, assertDescendantsSettled() {} },
    onFatal: ram.deny,
  } as unknown as ConstructorParameters<typeof ScoutExecution>[0]);
  const workspace = "D:\\codant-test-fixtures\\RAM-only\\workspace";
  let original: unknown;
  let artifact: ReturnType<typeof tasks.captureArtifact>;
  const done = execution.start(task.id, workspace, async (signal, begin) => {
    const preparation = begin("ram-scout", signal);
    try {
      await preparation.prepareArtifact(workspace, workspace);
    } catch (error) {
      original = error;
      artifact = holdArtifact.mock.calls[0]?.[2];
      throw error;
    }
  });
  return {
    bus,
    task,
    tasks,
    done,
    failures,
    closedTasks,
    evidence,
    original: () => original,
    artifact: () => artifact,
    cleanup: () => {
      // RAM-only lease timer; this does not claim an unknown original resource was closed.
      tasks.executionFor(task.id)?.close();
      evidence.mockRestore();
      holdArtifact.mockRestore();
    },
  };
}

async function boundedRamWait(operation: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("RAM original task did not settle")), 2000);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

it.each([2, 3])(
  "native helper attributes: Win32 %i fails the real task and retires its original owner",
  async (code) => {
    if (process.platform !== "win32" || !["x64", "arm64"].includes(process.arch)) return;
    ram.nativeAttributeCode = code;
    const fx = startNativeAttributeTask();
    try {
      await boundedRamWait(fx.done);
      const original = fx.original();
      expect(original).toBeInstanceOf(Error);
      expect(original).toMatchObject({ api: "GetFileAttributesW", win32Code: code });
      expect(fx.failures).toContain(original);
      expect(fx.artifact()).toBeDefined();
      expect(fx.artifact()?.retained.provenance.descriptorAcquired).toBe(false);
      expect(() => fx.artifact()?.assertSettled()).not.toThrow();
      const task = fx.bus.taskGet(fx.task.id).task;
      expect(task.status).toBe("failed");
      expect(task.lease).toBeUndefined();
      expect(task.failure).toContain(`Win32 ${code}`);
      expect(
        fx.evidence.mock.calls.some(([, text]) => text.includes("no-descriptor-acquired")),
      ).toBe(true);
      expect(fx.evidence.mock.calls.some(([, text]) => text.includes("task-startup-failure"))).toBe(
        true,
      );
      expect(fx.closedTasks).toEqual([fx.task.id]);
      expect(fx.tasks.hasActiveWork).toBe(false);
      expect(ram.nativeAttributePaths).toHaveLength(1);
      expect(ram.realpath).not.toHaveBeenCalledWith(ram.nativeAttributePaths[0]);
      expect(ram.inspections).toHaveLength(0);
      expect(ram.deny).not.toHaveBeenCalled(); // Includes all opens and process launches.
      settled();
    } finally {
      fx.cleanup();
    }
  },
);

it.each(["access denied", "FFI exception"] as const)(
  "native helper attributes: %s keeps the original task owner unknown",
  async (failure) => {
    if (process.platform !== "win32" || !["x64", "arm64"].includes(process.arch)) return;
    const sentinel = new Error("RAM GetFileAttributesW FFI exception");
    if (failure === "access denied") ram.nativeAttributeCode = 5;
    else ram.nativeAttributeFailure = sentinel;
    const fx = startNativeAttributeTask();
    const record = fx.tasks.capture(fx.task.id);
    let returned = false;
    void fx.done.then(() => {
      returned = true;
    });
    try {
      await boundedRamWait(fx.tasks.drainBusiness());
      const original = fx.original();
      if (failure === "access denied") {
        expect(original).toMatchObject({ api: "GetFileAttributesW", win32Code: 5 });
      } else expect(original).toBe(sentinel);
      expect(fx.artifact()).toBeDefined();
      expect(fx.artifact()?.retained.provenance.descriptorAcquired).toBe(false);
      expect(() => fx.artifact()?.assertSettled()).toThrow();
      expect(fx.tasks.capture(fx.task.id)).toBe(record);
      expect(fx.tasks.hasActiveWork).toBe(true);
      expect(returned).toBe(false);
      expect(fx.bus.taskGet(fx.task.id).task.status).toBe("claimed");
      expect(fx.tasks.settleResources().length).toBeGreaterThan(0);
      expect(
        fx.evidence.mock.calls.some(([, text]) => text.includes("no-descriptor-acquired")),
      ).toBe(false);
      expect(fx.closedTasks).toEqual([]);
      expect(ram.nativeAttributePaths).toHaveLength(1);
      expect(ram.realpath).not.toHaveBeenCalledWith(ram.nativeAttributePaths[0]);
      expect(ram.inspections).toHaveLength(0);
      expect(ram.deny).not.toHaveBeenCalled(); // Includes all opens and process launches.
      settled();
    } finally {
      fx.cleanup();
    }
  },
);
