import { basename, dirname, isAbsolute, resolve, sep } from "node:path";
import { realpathSync } from "node:fs";

import { loadKoffi } from "../native-koffi.js";
import { isWellFormedToolPath } from "./tool-path-encoding.js";

type Koffi = ReturnType<typeof loadKoffi>;
type NativeFunction = ReturnType<ReturnType<Koffi["load"]>["func"]>;

interface WindowsPublicationBindings {
  readonly koffi: Koffi;
  readonly create: NativeFunction;
  readonly write: NativeFunction;
  readonly rename: NativeFunction;
  readonly close: NativeFunction;
  readonly finalPath: NativeFunction;
  readonly lastError: NativeFunction;
}

export type WindowsPublicationState = "notDispatched" | "notPublished" | "unknown" | "published";
export type WindowsStagingState = "not_created" | "unconfirmed";

/** The original owner remains attached when its native work or first close is unknown. */
export class WindowsExclusivePublicationFailure extends Error {
  constructor(
    cause: unknown,
    readonly stagingPath: string,
    readonly stagingState: WindowsStagingState,
    readonly publication: WindowsPublicationState,
    readonly confirmClose?: () => Promise<void>,
  ) {
    super("Windows 文件条件发布未完成", { cause });
    this.name = "WindowsExclusivePublicationFailure";
  }
}

const STATUS_PENDING = 0x103;
const STATUS_OBJECT_NAME_COLLISION = 0xc0000035;
const FILE_RENAME_INFORMATION = 10;
const CREATE_NEW = 1;
const FILE_ATTRIBUTE_NORMAL = 0x80;
const FILE_WRITE_DELETE_SYNCHRONIZE = 0x40110080; // Include FILE_READ_ATTRIBUTES for final-path checks.
const WRITE_CHUNK_BYTES = 64 * 1024;

// A lost native callback or unconfirmed close must not release its handle or stable memory.
const retainedOwners = new Set<WindowsExclusivePublication>();
let cachedBindings: WindowsPublicationBindings | undefined;

function bindings(): WindowsPublicationBindings {
  if (cachedBindings !== undefined) return cachedBindings;
  const koffi = loadKoffi();
  if (koffi.sizeof(koffi.pointer("void")) !== 8) throw new Error("Windows 发布需要 64 位指针 ABI");
  const kernel = koffi.load("kernel32.dll");
  const nt = koffi.load("ntdll.dll");
  const result: WindowsPublicationBindings = {
    koffi,
    create: kernel.func(
      "void * __stdcall CreateFileW(str16, uint32, uint32, void *, uint32, uint32, void *)",
    ),
    write: nt.func(
      "int32 __stdcall NtWriteFile(void *, void *, void *, void *, void *, void *, uint32, void *, void *)",
    ),
    rename: nt.func("int32 __stdcall NtSetInformationFile(void *, void *, void *, uint32, int32)"),
    close: nt.func("int32 __stdcall NtClose(void *)"),
    lastError: kernel.func("uint32 __stdcall GetLastError()"),
    finalPath: kernel.func(
      "uint32 __stdcall GetFinalPathNameByHandleW(void *, void *, uint32, uint32)",
    ),
  };
  cachedBindings = result;
  return result;
}

/** Do not convert a Win32 spelling into a different extended-namespace path. */
function validPath(path: string): boolean {
  if (
    !isAbsolute(path) ||
    !isWellFormedToolPath(path) ||
    path.length > 32762 ||
    resolve(path) !== path ||
    !/^[A-Za-z]:\\/u.test(path)
  )
    return false;
  return path
    .slice(3)
    .split("\\")
    .every((part) => {
      const stem = (part.split(".", 1)[0] ?? "").replace(/ +$/u, "");
      return (
        part.length > 0 &&
        part.length <= 255 &&
        part !== "." &&
        part !== ".." &&
        !/[<>:"/\\|?*\u0000-\u001f]/u.test(part) &&
        !/[. ]$/u.test(part) &&
        !/^(?:con|prn|aux|nul|conin\$|conout\$|clock\$|com[0-9¹²³]+|lpt[0-9¹²³]+)$/iu.test(stem)
      );
    });
}

/** Reject paths whose Win32 and native single-component interpretation can differ. */
function usablePaths(stagingPath: string, targetPath: string): boolean {
  if (
    !validPath(stagingPath) ||
    !validPath(targetPath) ||
    dirname(stagingPath) !== dirname(targetPath)
  )
    return false;
  const name = basename(targetPath);
  const stage = basename(stagingPath);
  return (
    name.length > 0 &&
    stage.length > 0 &&
    /^\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.patch-staging$/iu.test(
      stage,
    ) &&
    !stage.includes(":") &&
    !stage.includes("\0") &&
    !stage.includes(sep) &&
    stage.toLowerCase() !== name.toLowerCase()
  );
}

/** Returns undefined only before a filesystem operation, leaving the old link path available. */
export function createWindowsExclusivePublication(
  stagingPath: string,
  targetPath: string,
  expectedPhysicalParent: string,
): WindowsExclusivePublication | undefined {
  const expected = expectedPhysicalParent.startsWith("\\\\?\\")
    ? expectedPhysicalParent.slice(4)
    : expectedPhysicalParent;
  if (
    process.platform !== "win32" ||
    (process.arch !== "x64" && process.arch !== "arm64") ||
    !usablePaths(stagingPath, targetPath) ||
    (!/^[A-Za-z]:\\$/u.test(expected) && !validPath(expected))
  )
    return undefined;
  try {
    const inspected = realpathSync.native(expected);
    const physical = inspected.startsWith("\\\\?\\") ? inspected.slice(4) : inspected;
    if (physical !== expected) return undefined;
    return new WindowsExclusivePublication(bindings(), stagingPath, targetPath, expected);
  } catch {
    return undefined;
  }
}

/** One action owns the fresh staging handle until publication and its first close settle. */
export class WindowsExclusivePublication {
  readonly #native: WindowsPublicationBindings;
  readonly stagingPath: string;
  readonly #targetName: string;
  readonly #expectedPhysicalParent: string;
  readonly #memory = new Set<unknown>();
  #handle: unknown;
  #started = false;
  #createIssued = false;
  #publication: WindowsPublicationState = "notDispatched";
  #uncertain: Error | undefined;
  #closeResult: Promise<void> | undefined;
  #closed = false;
  #publishing = false;
  #pending = 0;

  constructor(
    native: WindowsPublicationBindings,
    stagingPath: string,
    targetPath: string,
    expectedPhysicalParent: string,
  ) {
    this.#native = native;
    this.stagingPath = stagingPath;
    this.#targetName = basename(targetPath);
    this.#expectedPhysicalParent = expectedPhysicalParent;
  }

  #allocate(size: number): unknown {
    const pointer: unknown = this.#native.koffi.alloc("uint8", Math.max(1, size));
    this.#memory.add(pointer);
    return pointer;
  }

  #buffer(pointer: unknown, size: number): Buffer {
    return Buffer.from(this.#native.koffi.view(pointer, size));
  }

  #free(pointer: unknown): void {
    if (this.#uncertain !== undefined || !this.#memory.has(pointer)) return;
    try {
      this.#native.koffi.free(pointer);
      this.#memory.delete(pointer);
    } catch (error) {
      throw this.#markUnknown(error);
    }
  }

  #markUnknown(cause: unknown): Error {
    const error = cause instanceof Error ? cause : new Error("Windows 原生操作状态未知");
    this.#uncertain ??= error;
    retainedOwners.add(this);
    return error;
  }

  /** A thrown dispatch or missing native completion cannot be treated as no side effect. */
  #call(
    fn: NativeFunction,
    args: readonly unknown[],
    map?: (value: unknown) => unknown,
  ): Promise<unknown> {
    return new Promise((resolveCall, rejectCall) => {
      this.#pending += 1;
      try {
        fn.async(...args, (error: unknown, value: unknown) => {
          this.#pending -= 1;
          if (error !== null && error !== undefined) {
            rejectCall(this.#markUnknown(error));
            return;
          }
          try {
            resolveCall(map === undefined ? value : map(value));
          } catch (cause) {
            rejectCall(cause);
          }
        });
      } catch (error) {
        rejectCall(this.#markUnknown(error));
      }
    });
  }

  /** Refuse to write user bytes if the opened stage resolved outside its frozen physical parent. */
  async #assertPhysicalParent(): Promise<void> {
    const capacity = 32768;
    const output = this.#allocate(capacity * 2);
    try {
      const length = await this.#call(this.#native.finalPath, [this.#handle, output, capacity, 0]);
      if (
        typeof length !== "number" ||
        !Number.isInteger(length) ||
        length <= 0 ||
        length >= capacity
      )
        throw new Error("Windows 暂存文件物理位置无法确认");
      const path = this.#buffer(output, capacity * 2)
        .subarray(0, length * 2)
        .toString("utf16le");
      if (!path.startsWith("\\\\?\\") || path.startsWith("\\\\?\\UNC\\"))
        throw new Error("Windows 暂存文件物理位置无法确认");
      const actual = dirname(path.slice(4));
      if (actual !== this.#expectedPhysicalParent)
        throw new Error("Windows 暂存文件父目录与原审批位置不一致");
    } finally {
      this.#free(output);
    }
  }

  async #status(fn: NativeFunction, args: readonly unknown[]): Promise<number> {
    const raw = await this.#call(fn, args);
    if (typeof raw !== "number" || !Number.isInteger(raw))
      throw this.#markUnknown(new Error("Windows 原生操作返回无效状态"));
    const status = raw >>> 0;
    if (status === STATUS_PENDING)
      throw this.#markUnknown(new Error("Windows 同步文件句柄返回 pending，原内存及句柄保留"));
    return status;
  }

  /** Never repeat a failed original close: the numeric handle may already have been reused. */
  async confirmClose(): Promise<void> {
    if (this.#publishing) throw new Error("Windows 原发布动作仍在进行，不能关闭原句柄");
    return this.#closeOnce();
  }

  async #closeOnce(): Promise<void> {
    if (this.#uncertain !== undefined) throw this.#uncertain;
    if (this.#pending !== 0) throw new Error("Windows 原生操作尚未结束，不能关闭原句柄");
    if (this.#closeResult !== undefined) return this.#closeResult;
    if (this.#closed || this.#handle === undefined) {
      this.#closed = true;
      retainedOwners.delete(this);
      return;
    }
    const handle = this.#handle;
    this.#closeResult = (async () => {
      const value = await this.#call(this.#native.close, [handle]);
      if (value !== 0) throw this.#markUnknown(new Error("Windows 原句柄首次关闭未确认"));
      this.#handle = undefined;
      this.#closed = true;
      for (const pointer of this.#memory) this.#free(pointer);
      retainedOwners.delete(this);
    })();
    return this.#closeResult;
  }

  async publish(
    content: string | Uint8Array,
    beforeWrite?: () => void,
  ): Promise<{ publishedStagingPath: string }> {
    if (this.#started) throw new Error("Windows 原发布动作不能重复派发");
    this.#started = true;
    this.#publishing = true;
    try {
      const bytes = typeof content === "string" ? Buffer.from(content) : Buffer.from(content);
      beforeWrite?.();
      retainedOwners.add(this);
      this.#createIssued = true;
      const handle = await this.#call(
        this.#native.create,
        [
          `\\\\?\\${this.stagingPath}`,
          FILE_WRITE_DELETE_SYNCHRONIZE,
          0,
          null,
          CREATE_NEW,
          FILE_ATTRIBUTE_NORMAL,
          null,
        ],
        (value) => {
          if (typeof value !== "bigint")
            throw this.#markUnknown(new Error("Windows 排他创建返回未知句柄"));
          if (value === 0n)
            throw this.#markUnknown(new Error("Windows 排他创建返回空句柄，结果未确认"));
          if (value === -1n || value === 0xffffffffffffffffn) {
            let code: unknown;
            try {
              // Koffi 3.3.1 restores the worker's last error during this synchronous callback.
              code = this.#native.lastError();
            } catch (cause) {
              throw new Error("Windows 排他创建失败，系统错误码未确认", { cause });
            }
            if (
              typeof code !== "number" ||
              !Number.isInteger(code) ||
              code < 0 ||
              code > 0xffffffff
            )
              throw new Error("Windows 排他创建失败，系统错误码未确认");
            throw new Error(`Windows 排他创建失败 (Win32 ${code})`);
          }
          if (value < 0n || value > 0xffffffffffffffffn)
            throw this.#markUnknown(new Error("Windows 排他创建返回无效句柄"));
          // Capture the original handle even if Koffi reported a dispatch error before this callback.
          this.#handle = value;
          return value;
        },
      );
      beforeWrite?.();
      await this.#assertPhysicalParent();
      for (let offset = 0; offset < bytes.length;) {
        beforeWrite?.();
        const count = Math.min(WRITE_CHUNK_BYTES, bytes.length - offset);
        const io = this.#allocate(16);
        const data = this.#allocate(count);
        try {
          this.#buffer(io, 16).fill(0);
          this.#buffer(data, count).set(bytes.subarray(offset, offset + count));
          const status = await this.#status(this.#native.write, [
            handle,
            null,
            null,
            null,
            io,
            data,
            count,
            null,
            null,
          ]);
          if (status !== 0)
            throw new Error(`Windows 暂存写入失败 (NTSTATUS 0x${status.toString(16)})`);
          const written = this.#buffer(io, 16).readBigUInt64LE(8);
          if (written === 0n || written > BigInt(count))
            throw this.#markUnknown(new Error("Windows 暂存写入字节数未确认"));
          offset += Number(written);
        } finally {
          this.#free(data);
          this.#free(io);
        }
      }
      beforeWrite?.();
      await this.#assertPhysicalParent();
      beforeWrite?.();
      const name = Buffer.from(this.#targetName, "utf16le");
      const size = 24 + name.length;
      const info = this.#allocate(size);
      const io = this.#allocate(16);
      try {
        const view = this.#buffer(info, size);
        view.fill(0); // ReplaceIfExists=false and RootDirectory=null, using the original file handle.
        view.writeUInt32LE(name.length, 16);
        view.set(name, 20);
        this.#buffer(io, 16).fill(0);
        this.#publication = "unknown";
        const status = await this.#status(this.#native.rename, [
          handle,
          io,
          info,
          size,
          FILE_RENAME_INFORMATION,
        ]);
        if (status === STATUS_OBJECT_NAME_COLLISION) this.#publication = "notPublished";
        if (status !== 0)
          throw new Error(`Windows 条件发布失败 (NTSTATUS 0x${status.toString(16)})`);
        this.#publication = "published";
      } finally {
        this.#free(io);
        this.#free(info);
      }
      await this.#closeOnce();
      return { publishedStagingPath: this.stagingPath };
    } catch (cause) {
      let failure = cause;
      if (this.#uncertain === undefined) {
        try {
          await this.#closeOnce();
        } catch (close) {
          failure = new AggregateError([cause, close], "Windows 原操作及关闭未确认", { cause });
        }
      }
      throw new WindowsExclusivePublicationFailure(
        failure,
        this.stagingPath,
        this.#createIssued ? "unconfirmed" : "not_created",
        this.#publication,
        this.#closed ? undefined : () => this.confirmClose(),
      );
    } finally {
      this.#publishing = false;
    }
  }
}
