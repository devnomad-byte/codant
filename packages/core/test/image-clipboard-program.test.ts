import { EventEmitter } from "node:events";
import { win32 } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ClipboardImageFailure, ClipboardImages } from "../src/ant/image-clipboard.js";

const ports = vi.hoisted(() => ({
  spawn: vi.fn(),
  program: vi.fn(),
  denied: vi.fn((): never => {
    throw new Error("External clipboard work forbidden");
  }),
}));
vi.mock("node:child_process", () => ({
  spawn: ports.spawn,
  spawnSync: ports.denied,
  exec: ports.denied,
  execSync: ports.denied,
  execFile: ports.denied,
  execFileSync: ports.denied,
  fork: ports.denied,
}));
vi.mock("../src/windows-powershell.js", () => ({
  resolveWindowsPowerShell: ports.program,
}));
vi.mock("../src/native-koffi.js", () => ({ loadKoffi: ports.denied }));

const program = Object.freeze({
  executable: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
  systemRoot: "C:\\Windows",
});
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const owners = new Set<ClipboardImages>();
const children = new Set<MemoryChild>();
const operations = new Set<Promise<unknown>>();
const releases = new Set<() => void>();
let spawned: ReturnType<typeof deferred<MemoryChild>>;
let blocked: AggregateError | undefined;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** RAM stream close events precede the original child's close acknowledgement. */
class MemoryChild extends EventEmitter {
  readonly pid = 420;
  readonly stdin = null;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly kill = vi.fn(() => {
    tracked(this.physicalClose());
    return true;
  });
  readonly #stdoutClosed = new Promise<void>((resolve) => this.stdout.once("close", resolve));
  readonly #stderrClosed = new Promise<void>((resolve) => this.stderr.once("close", resolve));
  #closing: Promise<void> | undefined;
  physicalClosed = false;

  physicalClose(): Promise<void> {
    return (this.#closing ??= Promise.resolve().then(async () => {
      this.stdout.destroy();
      this.stderr.destroy();
      await Promise.all([this.#stdoutClosed, this.#stderrClosed]);
      this.physicalClosed = true;
      this.emit("close", 0, null);
    }));
  }
}

function tracked<T>(promise: Promise<T>): Promise<T> {
  operations.add(promise);
  void promise.then(
    () => operations.delete(promise),
    () => operations.delete(promise),
  );
  return promise;
}

function captureOwner(): ClipboardImages {
  const owner = new ClipboardImages();
  owners.add(owner);
  return owner;
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (cause) {
    return cause;
  }
  throw new Error("Expected the original read to reject");
}

function holdResolver() {
  const entered = deferred<undefined>();
  const result = deferred<typeof program>();
  const release = () => result.resolve(program);
  releases.add(release);
  ports.program.mockImplementationOnce(() => {
    entered.resolve(undefined);
    return result.promise;
  });
  return { entered: entered.promise, release };
}

describe.skipIf(process.platform !== "win32")("Windows clipboard fixed program", () => {
  beforeEach(() => {
    if (blocked !== undefined) throw blocked;
    ports.denied.mockClear();
    ports.program.mockReset().mockResolvedValue(program);
    spawned = deferred<MemoryChild>();
    ports.spawn.mockReset().mockImplementation(() => {
      const child = new MemoryChild();
      children.add(child);
      spawned.resolve(child);
      return child;
    });
    vi.stubGlobal("fetch", ports.denied);
    vi.stubEnv("SystemRoot", "C:\\untrusted-project");
    vi.stubEnv("WINDIR", "C:\\untrusted-project");
    vi.stubEnv("PATH", "C:\\untrusted-project");
    vi.stubEnv("PSModulePath", "C:\\untrusted-project\\Modules");
    vi.stubEnv("TEMP", "D:\\ram-clipboard-temp");
    vi.stubEnv("TMP", "D:\\ram-clipboard-tmp");
  });

  afterEach(async () => {
    const failures: unknown[] = [];
    // Seal each original owner before releasing a pending resolver, so cleanup cannot spawn.
    const drains = [...owners].map((owner) => tracked(owner.drain()));
    for (const release of releases) release();
    const closes = await Promise.allSettled([...children].map((child) => child.physicalClose()));
    for (const result of closes) if (result.status === "rejected") failures.push(result.reason);
    await Promise.allSettled([...operations]);
    for (const result of await Promise.allSettled(drains)) {
      if (result.status === "rejected") failures.push(result.reason);
      else failures.push(...result.value);
    }
    try {
      for (const owner of owners) expect(owner.hasActiveWork).toBe(false);
      for (const child of children) expect(child.physicalClosed).toBe(true);
      expect(ports.denied).not.toHaveBeenCalled();
    } catch (cause) {
      failures.push(cause);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
    if (failures.length) {
      blocked = new AggregateError(failures, "Original RAM clipboard owners retained");
      throw blocked;
    }
    owners.clear();
    children.clear();
    operations.clear();
    releases.clear();
  });

  it("uses the resolved absolute program and minimal system environment through PNG and close", async () => {
    const owner = captureOwner();
    const reading = tracked(owner.read());
    const original = await Promise.race([
      spawned.promise,
      reading.then((): never => {
        throw new Error("Capture completed before its original child was observed");
      }),
    ]);
    let settled = false;
    void reading.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    expect(ports.program).toHaveBeenCalledTimes(1);
    expect(ports.spawn).toHaveBeenCalledTimes(1);
    expect(ports.spawn).toHaveBeenCalledWith(
      program.executable,
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-STA",
        "-Command",
        expect.stringContaining("[System.Windows.Forms.Clipboard]::GetImage()"),
      ],
      {
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        cwd: program.systemRoot,
        env: {
          SystemRoot: program.systemRoot,
          WINDIR: program.systemRoot,
          PATH: win32.join(program.systemRoot, "System32"),
          PSModulePath: win32.join(win32.dirname(program.executable), "Modules"),
          TEMP: "D:\\ram-clipboard-temp",
          TMP: "D:\\ram-clipboard-tmp",
        },
      },
    );
    const encoded = png.toString("base64");
    original.stdout.write(Buffer.from(encoded.slice(0, 13)));
    original.stdout.write(Buffer.from(encoded.slice(13)));
    original.emit("exit", 0, null);
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(owner.hasActiveWork).toBe(true);
    await original.physicalClose();
    expect(Buffer.from((await reading) ?? [])).toEqual(png);
    expect(owner.hasActiveWork).toBe(false);
    expect(original.kill).not.toHaveBeenCalled();
  });

  it("reports an unavailable trusted resolver without any program fallback", async () => {
    const cause = new Error("RAM system PowerShell unavailable");
    ports.program.mockRejectedValueOnce(cause);
    const owner = captureOwner();
    const failure = await rejection(tracked(owner.read()));
    expect(failure).toBeInstanceOf(ClipboardImageFailure);
    expect(failure).toMatchObject({ kind: "missing_tool", clipboardImages: owner, cause });
    expect((failure as ClipboardImageFailure).cause).toBe(cause);
    expect((failure as ClipboardImageFailure).clipboardImages).toBe(owner);
    expect((failure as ClipboardImageFailure).message).toContain("/image");
    expect(ports.spawn).not.toHaveBeenCalled();
    expect(owner.hasActiveWork).toBe(false);
  });

  it("retains pending resolver work through abort and drain without late dispatch", async () => {
    for (const mode of ["abort", "drain"] as const) {
      const owner = captureOwner();
      const controller = new AbortController();
      const cause = new Error("RAM original caller cancelled");
      const resolver = holdResolver();
      const reading = tracked(owner.read(controller.signal));
      let readSettled = false,
        drainSettled = false;
      let draining: Promise<unknown[]> | undefined;
      void reading.then(
        () => {
          readSettled = true;
        },
        () => {
          readSettled = true;
        },
      );
      try {
        await resolver.entered;
        if (mode === "abort") controller.abort(cause);
        else {
          draining = tracked(owner.drain());
          void draining.then(
            () => {
              drainSettled = true;
            },
            () => {
              drainSettled = true;
            },
          );
        }
        await Promise.resolve();
        expect(readSettled).toBe(false);
        expect(drainSettled).toBe(false);
        expect(owner.hasActiveWork).toBe(true);
        expect(ports.spawn).not.toHaveBeenCalled();
      } finally {
        resolver.release();
      }
      const failure = await rejection(reading);
      if (mode === "abort") expect(failure).toBe(cause);
      else {
        expect(failure).toBeInstanceOf(ClipboardImageFailure);
        expect(failure).toMatchObject({ kind: "cancelled", clipboardImages: owner });
        expect(await draining).toEqual([failure]);
      }
      expect(owner.hasActiveWork).toBe(false);
      expect(ports.spawn).not.toHaveBeenCalled();
    }
  });
});
