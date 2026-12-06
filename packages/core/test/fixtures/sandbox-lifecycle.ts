/** RAM external ports for the two executeSandboxed lifecycle consumers, not a native issuer. */
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import type * as Fs from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Duplex, PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { expect, vi } from "vitest";
import {
  LINUX_NETWORK_NAME,
  LINUX_NETWORK_SOURCE_SHA256,
  LINUX_NETWORK_TARGETS,
  LINUX_NETWORK_VERSION,
  OriginalNativeFd,
} from "../../src/sandbox/linux-network-artifact.js";
import type { LinuxNativeArtifact } from "../../src/sandbox/linux-network-artifact.js";
import type { SandboxedExecOptions } from "../../src/sandbox/execute.js";
import type {
  SandboxExecutionClose,
  SandboxRuntimeExecution,
} from "../../src/sandbox/sandbox-runtime.js";

const ports = vi.hoisted(() => ({
  spawn: vi.fn<(...args: unknown[]) => ChildProcess>(),
  denied: [] as Error[],
  current: undefined as SandboxLifecycleFixture | undefined,
  deny(): never {
    const cause = new Error("Unexpected external IO in sandbox lifecycle fixture");
    this.denied.push(cause);
    throw cause;
  },
}));
vi.mock("node:child_process", () => ({
  spawn: ports.spawn,
  spawnSync: () => ports.deny(),
  exec: () => ports.deny(),
  execSync: () => ports.deny(),
  execFile: () => ports.deny(),
  execFileSync: () => ports.deny(),
  fork: () => ports.deny(),
}));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof Fs>();
  const current = (): SandboxLifecycleFixture => ports.current ?? ports.deny();
  const canonical = (path: Fs.PathLike): string => current().canonical(path);
  return {
    ...fs,
    realpathSync: Object.assign(canonical, { native: canonical }),
    lstatSync: (path: Fs.PathLike) => current().stat(path),
    fstatSync: (fd: number) => current().fdStat(fd),
    openSync: (path: Fs.PathLike) => current().open(path),
    closeSync: (fd: number) => current().closeFd(fd),
    existsSync: (path: Fs.PathLike) => {
      if (path !== "/usr/bin/sandbox-exec") return ports.deny();
      return current().stat(path).isFile();
    },
    readFileSync: (path: Fs.PathOrFileDescriptor) => {
      if (path === "/proc/version") return "Linux fixture";
      return ports.deny();
    },
    readSync: () => ports.deny(),
    mkdtempSync: () => ports.deny(),
    mkdirSync: () => ports.deny(),
    writeFileSync: () => ports.deny(),
    rmSync: () => ports.deny(),
    unlinkSync: () => ports.deny(),
    accessSync: () => ports.deny(),
  };
});
vi.mock("node:fs/promises", () => ({
  open: () => ports.deny(),
  realpath: () => ports.deny(),
  lstat: () => ports.deny(),
  mkdir: () => ports.deny(),
  readFile: () => ports.deny(),
  writeFile: () => ports.deny(),
  rm: () => ports.deny(),
  unlink: () => ports.deny(),
  rename: () => ports.deny(),
}));
vi.mock("../../src/sandbox/linux-network.js", () => ({
  openInstalledLinuxNetwork: (workspace: string) => {
    const f = ports.current ?? ports.deny();
    expect(workspace).toBe(f.options.workspaceRoot);
    const fd = f.open(f.artifactPath);
    const original = new OriginalNativeFd(fd, f.fdStat(fd));
    return {
      fd,
      directory: dirname(f.artifactPath),
      close: () => original.close(),
      manifest: {
        schemaVersion: 1,
        name: LINUX_NETWORK_NAME,
        version: LINUX_NETWORK_VERSION,
        arch: "x64",
        target: LINUX_NETWORK_TARGETS.x64,
        sourceSha256: LINUX_NETWORK_SOURCE_SHA256,
        binarySha256: "0".repeat(64),
        bytes: 64,
      },
    } satisfies LinuxNativeArtifact;
  },
}));

function gate() {
  let resolve!: () => void;
  const ready = new Promise<void>((done) => {
    resolve = done;
  });
  return { ready, resolve };
}
class Input extends EventEmitter {
  destroyed = false;
  readonly end = vi.fn((_bytes: Buffer, callback: (cause?: Error | null) => void) => {
    queueMicrotask(() => callback());
    return this;
  });
  destroy(): this {
    if (!this.destroyed) {
      this.destroyed = true;
      this.emit("close");
    }
    return this;
  }
}
class Child extends EventEmitter {
  stdin: Input | null;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdio: (Input | PassThrough | Duplex | number | null)[];
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly kill = vi.fn(() => true);
  constructor(input: Input, control: Duplex) {
    super();
    this.stdin = input;
    this.stdio = [input, this.stdout, this.stderr, control, 104, 105];
  }
}
const retainedFaults: SandboxLifecycleFixture[] = [];

export class SandboxLifecycleFixture {
  readonly base = resolve(process.env["CODANT_ACCEPTANCE_FIXTURE"] ?? "sandbox-ram", randomUUID());
  readonly artifactPath = join(this.base, "bin", "codant-linux-network");
  readonly bwrapPath = join(this.base, "bin", "bwrap");
  readonly missingWorkspace = join(this.base, "missing-workspace");
  readonly input = new Input();
  readonly created = gate();
  readonly go = gate();
  readonly stopped = gate();
  readonly records: string[] = [];
  readonly runs = new Set<Promise<unknown>>();
  readonly fds = new Map<number, Fs.Stats>();
  readonly fdCloses: number[] = [];
  readonly controlWrites: string[] = [];
  readonly pipeCloses: Promise<void>[] = [];
  readonly spawn = ports.spawn;
  readonly options: SandboxedExecOptions;
  readonly resource: SandboxRuntimeExecution;
  readonly control: Duplex;
  readonly child: Child;
  closure: SandboxExecutionClose | undefined;
  physicalDrain: Promise<void> | undefined;
  firstDrain: Promise<void> | undefined;
  physicalFailure: unknown;
  confirmed = false;
  retained = false;
  onSpawn: (() => void) | undefined;
  native = false;
  started = false;
  finished = false;
  #nextFd = 100;
  readonly #facts = new Map<string, Fs.Stats>();
  readonly #missing = new Set<string>();
  constructor() {
    if (ports.current) throw new Error("Previous sandbox RAM owner remains active");
    expect(ports.denied).toEqual([]);
    ports.current = this;
    const executionId = randomUUID();
    this.control = new Duplex({
      read() {},
      write: (chunk: Buffer, _encoding, callback) => {
        const text = chunk.toString("ascii");
        this.controlWrites.push(text);
        if (text === `GO codant-linux-network ${LINUX_NETWORK_VERSION} ${executionId}\n`)
          this.go.resolve();
        else if (text === `STOP ${executionId}\n`) this.stopped.resolve();
        else ports.deny();
        callback();
      },
    });
    this.child = new Child(this.input, this.control);
    for (const pipe of [this.input, this.child.stdout, this.child.stderr, this.control])
      this.pipeCloses.push(new Promise<void>((done) => pipe.once("close", done)));
    const resource = {
      ownerId: randomUUID(),
      executionId,
      dataDirectory: join(this.base, "data"),
      directory: join(this.base, "data", "work"),
      assertCurrent: () => {
        if (this.confirmed || this.retained) throw new Error("RAM resource unavailable");
      },
      bind: (closure: SandboxExecutionClose) => {
        if (this.closure) throw new Error("Original closure already bound");
        this.closure = closure;
      },
      record: async (phase: string) => {
        this.records.push(phase);
      },
      retain: () => {
        this.retained = true;
      },
      drain: () => {
        if (!this.firstDrain) {
          if (!this.closure) throw new Error("Original physical closure missing");
          this.physicalDrain = this.closure.drain();
          this.firstDrain = this.physicalDrain.then(
            () => {
              this.records.push("closed");
              this.confirmed = true;
            },
            (cause: unknown) => {
              this.physicalFailure = cause;
              this.retained = true;
              throw cause;
            },
          );
          void this.firstDrain.catch(() => undefined);
        }
        return this.firstDrain;
      },
      stop: () => this.closure?.stop(),
    };
    Object.defineProperties(resource, {
      confirmed: { get: () => this.confirmed },
      retained: { get: () => this.retained },
    });
    // Only this test's external resource/journal port is replaced. bind/drain retain the actual executor closure.
    this.resource = resource as unknown as SandboxRuntimeExecution;
    this.options = {
      command: ["fixture.exe", "one argument", "literal;&"],
      mode: "read-only",
      platform: "linux",
      workspaceRoot: join(this.base, "workspace"),
      tempRoot: join(this.base, "temp"),
      bwrapPath: this.bwrapPath,
      resource: this.resource,
    };
    for (const path of [
      this.options.workspaceRoot,
      this.options.tempRoot,
      this.bwrapPath,
      this.artifactPath,
    ]) {
      this.#facts.set(path, this.fact(path === this.bwrapPath || path === this.artifactPath));
      for (let at = dirname(path); ; at = dirname(at)) {
        if (!this.#facts.has(at)) this.#facts.set(at, this.fact(false));
        if (dirname(at) === at) break;
      }
    }
    for (const name of [".git", ".codant", ".agents"])
      this.#missing.add(join(this.options.workspaceRoot, name));
    this.#missing.add(this.missingWorkspace);
    this.#missing.add(
      resolve(
        fileURLToPath(
          new URL(`../../src/native/macos-tree-darwin-${process.arch}/`, import.meta.url),
        ),
      ),
    );
    this.#facts.set(resolve("/usr/bin/sandbox-exec"), this.fact(true));
    this.spawn.mockReset().mockImplementation((file, args, options) => {
      const actual = options as { stdio: (string | number)[] };
      this.native = file === "/proc/self/fd/4";
      expect(file).toBe(this.native ? "/proc/self/fd/4" : "/usr/bin/sandbox-exec");
      expect(Array.isArray(args)).toBe(true);
      if (actual.stdio[0] === "ignore") {
        this.child.stdin = null;
        this.child.stdio[0] = null;
      }
      if (!this.native) this.child.stdio.splice(3);
      this.onSpawn?.();
      this.created.resolve();
      return this.child as unknown as ChildProcess;
    });
    vi.stubGlobal("fetch", () => ports.deny());
  }
  private fact(file: boolean): Fs.Stats {
    return {
      dev: 1,
      ino: this.#facts.size + 1,
      mode: file ? 0o100555 : 0o40555,
      uid: 0,
      gid: 0,
      nlink: 1,
      size: file ? 64 : 0,
      mtimeMs: 1,
      ctimeMs: 1,
      isFile: () => file,
      isDirectory: () => !file,
      isSymbolicLink: () => false,
    } as Fs.Stats;
  }
  stat(path: Fs.PathLike): Fs.Stats {
    const key = resolve(String(path));
    if (this.#missing.has(key))
      throw Object.assign(new Error("Known absent RAM path"), { code: "ENOENT" });
    return this.#facts.get(key) ?? ports.deny();
  }
  canonical(path: Fs.PathLike): string {
    this.stat(path);
    return resolve(String(path));
  }
  open(path: Fs.PathLike): number {
    const key = resolve(String(path));
    if (key !== this.bwrapPath && key !== this.artifactPath) return ports.deny();
    const fd = ++this.#nextFd;
    this.fds.set(fd, this.stat(path));
    return fd;
  }
  fdStat(fd: number): Fs.Stats {
    return this.fds.get(fd) ?? ports.deny();
  }
  closeFd(fd: number): void {
    if (!this.fds.delete(fd)) ports.deny();
    this.fdCloses.push(fd);
  }
  own<T>(original: Promise<T>): Promise<T> {
    this.runs.add(original);
    void original.catch(() => undefined);
    return original;
  }
  async start(options: { target?: boolean } = {}): Promise<void> {
    const original = [...this.runs].at(-1);
    if (!original) throw new Error("Missing original sandbox operation");
    const early = original.then((value: unknown) => {
      const detail =
        value !== null &&
        typeof value === "object" &&
        "output" in value &&
        typeof value.output === "string"
          ? value.output.slice(0, 512)
          : "No original result.output";
      throw new Error("Original sandbox settled before fixture spawn/control: " + detail);
    });
    await Promise.race([this.created.ready, early]);
    this.child.emit("spawn");
    if (!this.native || options.target === false) return;
    this.control.push(
      Buffer.from(
        `READY codant-linux-network ${LINUX_NETWORK_VERSION} ${this.resource.executionId}\n`,
      ),
    );
    await Promise.race([this.go.ready, early]);
    this.control.push(Buffer.from(`SPAWNED ${this.resource.executionId}\n`));
    this.started = true;
  }
  finish(
    code: number | null,
    options: { tree?: boolean; signal?: NodeJS.Signals | null } = {},
  ): void {
    if (this.finished) return;
    this.finished = true;
    if (this.native && this.started && options.tree !== false && code !== null) {
      this.control.push(
        Buffer.from(
          `EXIT ${this.resource.executionId} ${code}\nSETTLED ${this.resource.executionId}\n`,
        ),
      );
    }
    this.input.destroy();
    this.child.stdout.destroy();
    this.child.stderr.destroy();
    this.control.destroy();
    this.child.exitCode = code;
    this.child.signalCode = options.signal ?? null;
    this.child.emit("exit", code, options.signal ?? null);
    this.child.emit("close", code, options.signal ?? null);
  }
  async cleanup(): Promise<void> {
    if (!this.finished) this.finish(null, { tree: false });
    await Promise.allSettled([...this.runs]);
    await Promise.all(this.pipeCloses);
    expect(ports.denied).toEqual([]);
    expect(this.fds.size).toBe(0);
    if (this.physicalFailure !== undefined) {
      expect(this.retained).toBe(true);
      expect(this.confirmed).toBe(false);
      expect(this.firstDrain).toBeDefined();
      const [outcome] = await Promise.allSettled([this.firstDrain]);
      expect(outcome).toEqual({ status: "rejected", reason: this.physicalFailure });
      retainedFaults.push(this);
    } else if (this.closure) {
      expect(this.confirmed).toBe(true);
      expect(this.retained).toBe(false);
    }
    if (vi.isFakeTimers()) expect(vi.getTimerCount()).toBe(0);
    ports.current = undefined;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
}
export function createSandboxLifecycleFixture(): SandboxLifecycleFixture {
  return new SandboxLifecycleFixture();
}
