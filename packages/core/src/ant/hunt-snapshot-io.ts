import { getSystemErrorMap } from "node:util";
import type { Dir } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { originalDirectoryNameBytes } from "./directory-name-bytes.js";

export type Held = {
  opening: Promise<FileHandle | Dir>;
  handle?: FileHandle | Dir;
  firstClose?: Promise<void>;
  closeAttempted: boolean;
};
export type GitIgnoreReadFailure = Readonly<{
  phase: "open" | "fstat";
  code: string;
  errno: number;
}>;
type SnapshotIORefs = {
  readonly handles: Set<Held>;
  readonly operations: Set<Promise<unknown>>;
  readonly guard: () => void;
  readonly notify: () => void;
  readonly rejectIO: (original: Promise<unknown>, error: unknown) => void;
  readonly rejectClose: (error: unknown) => void;
  readonly readOnly?: () => boolean;
};

/** Physical IO uses the original Snapshot sets, admission guard and failure facts. */
export class HuntSnapshotIO {
  readonly #systemErrors = getSystemErrorMap();
  constructor(private readonly refs: SnapshotIORefs) {}

  directoryNameBytes(item: unknown): Buffer | undefined {
    return originalDirectoryNameBytes(item);
  }

  systemFailure(
    error: unknown,
    phase: "open" | "fstat",
    path?: string,
  ): GitIgnoreReadFailure | undefined {
    if (
      !(error instanceof Error) ||
      !("errno" in error) ||
      typeof error.errno !== "number" ||
      !Number.isInteger(error.errno) ||
      error.errno >= 0 ||
      !("code" in error) ||
      !("syscall" in error) ||
      error.syscall !== phase ||
      this.#systemErrors.get(error.errno)?.[0] !== error.code ||
      (phase === "open" && (!("path" in error) || error.path !== path))
    )
      return undefined;
    return Object.freeze({
      phase,
      code: String(error.code),
      errno: error.errno,
    });
  }

  async acquireOptionalIgnore(
    path: string,
    operation: () => Promise<FileHandle>,
  ): Promise<
    { kind: "opened"; held: Held } | { kind: "unreadable"; failure: GitIgnoreReadFailure }
  > {
    this.refs.guard();
    const held: Held = { opening: operation(), closeAttempted: false };
    this.refs.handles.add(held);
    const outcome = held.opening.then(
      (handle) => {
        held.handle = handle;
        return { kind: "opened" as const, held };
      },
      (error: unknown) => {
        const failure = this.systemFailure(error, "open", path);
        if (failure === undefined) throw error;
        if (held.handle !== undefined || held.firstClose !== undefined || held.closeAttempted)
          throw new Error("原失败open同时出现已获得资源，不能假closed");
        this.refs.handles.delete(held);
        this.refs.notify();
        return { kind: "unreadable" as const, failure };
      },
    );
    return this.#observe(outcome);
  }

  #observe<T>(original: Promise<T>): Promise<T> {
    this.refs.operations.add(original);
    void original.then(
      () => {
        this.refs.operations.delete(original);
        this.refs.notify();
      },
      (error: unknown) => {
        this.refs.operations.delete(original);
        this.refs.rejectIO(original, error);
        this.refs.notify();
      },
    );
    return original;
  }

  io<T>(operation: () => Promise<T>): Promise<T> {
    this.refs.guard();
    return this.#observe(operation());
  }

  async acquire(
    operation: () => Promise<FileHandle | Dir>,
    source?: Readonly<{ path: string; phase: "open" | "opendir" }>,
  ): Promise<Held> {
    this.refs.guard();
    const held: Held = { opening: operation(), closeAttempted: false };
    this.refs.handles.add(held);
    void held.opening.then(
      (handle) => {
        held.handle = handle;
      },
      () => {},
    );
    if (this.refs.readOnly?.() === true && source !== undefined) {
      const original = held.opening.catch((error: unknown) => {
        if (this.#unacquired(error, source)) {
          if (held.handle !== undefined || held.firstClose !== undefined || held.closeAttempted)
            throw new Error("原失败open同时出现已取得资源，不能假closed", { cause: error });
          this.refs.handles.delete(held);
          this.refs.notify();
        }
        throw error;
      });
      await this.#observe(original);
    } else await this.#observe(held.opening);
    return held;
  }

  #unacquired(
    error: unknown,
    source: Readonly<{ path: string; phase: "open" | "opendir" }>,
  ): boolean {
    return (
      error instanceof Error &&
      "errno" in error &&
      typeof error.errno === "number" &&
      Number.isInteger(error.errno) &&
      error.errno < 0 &&
      "code" in error &&
      this.#systemErrors.get(error.errno)?.[0] === error.code &&
      "syscall" in error &&
      error.syscall === source.phase &&
      "path" in error &&
      error.path === source.path
    );
  }

  /** Only a proven original native opendir failure acquired no Dir; unknown openings stay owned. */
  async acquireDirectory(path: string, operation: () => Promise<Dir>): Promise<Held> {
    this.refs.guard();
    const held: Held = { opening: operation(), closeAttempted: false };
    this.refs.handles.add(held);
    const outcome = held.opening.then(
      (handle) => {
        held.handle = handle;
        return held;
      },
      (error: unknown) => {
        if (
          !(error instanceof Error) ||
          !("errno" in error) ||
          typeof error.errno !== "number" ||
          !Number.isInteger(error.errno) ||
          error.errno >= 0 ||
          !("code" in error) ||
          !("syscall" in error) ||
          error.syscall !== "opendir" ||
          this.#systemErrors.get(error.errno)?.[0] !== error.code ||
          !("path" in error) ||
          error.path !== path
        )
          throw error;
        if (held.handle !== undefined || held.firstClose !== undefined || held.closeAttempted)
          throw new Error("原失败opendir同时出现已取得资源，不能假closed", { cause: error });
        this.refs.handles.delete(held);
        this.refs.notify();
        throw error;
      },
    );
    return this.#observe(outcome);
  }

  async close(held: Held): Promise<void> {
    if (held.handle === undefined) {
      try {
        await held.opening;
      } catch {
        return;
      }
    }
    const handle = held.handle;
    if (handle === undefined) throw new Error("原已取得资源未登记");
    if (!held.closeAttempted) {
      held.closeAttempted = true;
      try {
        held.firstClose = handle.close();
      } catch (error) {
        this.refs.rejectClose(error);
        throw error;
      }
      void held.firstClose.then(
        () => {
          this.refs.handles.delete(held);
          this.refs.notify();
        },
        () => {},
      );
      await this.#observe(held.firstClose);
      return;
    }
    if (held.firstClose === undefined) throw new Error("原首次关闭派发未确认，不能重调close");
    await held.firstClose;
  }

  assertSettled(failure: unknown, failedIO: unknown, retaining = 0): void {
    if (
      retaining !== 0 ||
      this.refs.handles.size !== 0 ||
      this.refs.operations.size !== 0 ||
      (this.refs.readOnly?.() !== true && (failure !== undefined || failedIO !== undefined))
    )
      throw new Error("原Snapshot Dir/FD/accepted IO/首次close未确认，保留同工件与owner", {
        cause: failure ?? failedIO ?? [...this.refs.handles][0]?.firstClose,
      });
  }
}
