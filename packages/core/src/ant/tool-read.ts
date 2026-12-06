import { open } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { createHash } from "node:crypto";
import { fileVersion, FileVersionConflict, sameFileMetadata } from "./file-version.js";
import type { FileVersion } from "./file-version.js";

export const MAX_TOOL_OUTPUT_BYTES = 64 * 1024;

export interface ToolReadBudget {
  remainingBytes: number;
}

interface ToolText {
  readonly text: string;
  readonly truncated: boolean;
  readonly mtimeMs: number;
  readonly version: FileVersion;
}

/** Post-open failures retain their actual cause and, when needed, only the original close. */
export class ToolReadFailure extends Error {
  constructor(
    cause: unknown,
    readonly confirmClose?: () => Promise<void>,
    readonly output?: string,
  ) {
    super(`文件读取未确认：${String(cause)}`, { cause });
  }
}

/** Ordinary readers transfer only their original failed close, before any further business. */
export class ToolReadOwner {
  readonly #pending = new Map<
    () => Promise<void>,
    {
      scope: object;
      failure: { readonly cause: unknown; readonly confirmClose?: () => Promise<void> };
    }
  >();
  #draining: Promise<unknown[]> | undefined;

  get hasActiveWork(): boolean {
    return this.#pending.size > 0;
  }

  assertSettled(scope: object): void {
    for (const [close, entry] of this.#pending) {
      if (entry.scope === scope) throw new ToolReadFailure(entry.failure.cause, close);
    }
  }

  capture(
    scope: object,
    failure: { readonly cause: unknown; readonly confirmClose?: () => Promise<void> },
    output?: string,
  ): never {
    if (failure.confirmClose !== undefined && !this.#pending.has(failure.confirmClose))
      this.#pending.set(failure.confirmClose, { scope, failure });
    throw new ToolReadFailure(failure.cause, failure.confirmClose, output);
  }

  /** Retired query asks for its exact original callback after physical settlement, never clears another scope. */
  async confirm(scope: object, close: () => Promise<void>): Promise<void> {
    const captured = this.#pending.get(close);
    if (captured === undefined) return;
    if (captured.scope !== scope) throw new ToolReadFailure(captured.failure.cause, close);
    try {
      await close();
      if (this.#pending.get(close) === captured) this.#pending.delete(close);
    } catch (error) {
      throw new AggregateError([captured.failure.cause, error], "原读取关闭确认仍未完成。", {
        cause: captured.failure.cause,
      });
    }
  }

  /** Confirm only captured original callbacks in this scope; excepted query retirement cannot recurse. */
  settle(scope: object, except: ReadonlySet<() => Promise<void>>): Promise<unknown[]> {
    return this.#settle(scope, except);
  }
  async #settle(scope?: object, except?: ReadonlySet<() => Promise<void>>): Promise<unknown[]> {
    const failures: unknown[] = [];
    // Live iteration includes owners transferred while an earlier close is awaited.
    for (const [close, entry] of this.#pending) {
      if ((scope !== undefined && entry.scope !== scope) || except?.has(close) === true) continue;
      try {
        await close();
        if (this.#pending.get(close) === entry) this.#pending.delete(close);
      } catch (error) {
        failures.push(
          new AggregateError([entry.failure.cause, error], `原文件关闭仍未确认：${String(error)}`, {
            cause: entry.failure.cause,
          }),
        );
      }
    }
    return failures;
  }

  drain(): Promise<unknown[]> {
    if (this.#draining) return this.#draining;
    const draining = (this.#draining = Promise.resolve().then(async () => {
      return this.#settle();
    }));
    const clear = (): void => {
      if (this.#draining === draining) this.#draining = undefined;
    };
    void draining.then(clear, clear);
    return draining;
  }
}

export async function readToolText(
  path: string,
  prefixBytes: number,
  budget: ToolReadBudget,
): Promise<ToolText> {
  const file = await open(path, "r");
  let result: ToolText | undefined;
  let failure: unknown;
  let failed = false;
  try {
    const info = await file.stat({ bigint: true });
    if (!info.isFile()) throw new Error("Not a regular file");
    const buffer = Buffer.alloc(8192);
    const decoder = new StringDecoder("utf8");
    const hash = createHash("sha256");
    let used = 0;
    let text = "";
    // One extra byte proves truncation; charge it but never expose it as content.
    while (used <= prefixBytes && budget.remainingBytes > 0) {
      const length = Math.min(buffer.length, prefixBytes + 1 - used, budget.remainingBytes);
      const { bytesRead } = await file.read(buffer, 0, length, null);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      budget.remainingBytes -= bytesRead;
      const contentBytes = Math.min(bytesRead, prefixBytes - used);
      if (contentBytes > 0) text += decoder.write(buffer.subarray(0, contentBytes));
      used += bytesRead;
    }
    const truncated = used > prefixBytes;
    if (!truncated) text += decoder.end();
    const after = await file.stat({ bigint: true });
    if (!sameFileMetadata(info, after)) throw new FileVersionConflict();
    result = {
      text,
      truncated,
      mtimeMs: Math.floor(Number(after.mtimeNs) / 1e6),
      version: fileVersion(after, used, hash.digest("hex")),
    };
  } catch (error) {
    failed = true;
    failure = error;
  }
  try {
    await file.close();
  } catch (close) {
    const cause = failed
      ? new AggregateError(
          [failure, close],
          `文件读取及关闭均未确认：${String(failure)}；${String(close)}`,
          { cause: failure },
        )
      : close;
    throw new ToolReadFailure(cause, () => file.close());
  }
  if (failed) throw new ToolReadFailure(failure);
  if (result === undefined) throw new ToolReadFailure(new Error("文件读取没有返回结果"));
  return result;
}

export function toolOutput(body: string, notes: readonly string[] = []): string {
  let suffix = notes.length > 0 ? `\n[${notes.join("；")}]` : "";
  if (Buffer.byteLength(body) + Buffer.byteLength(suffix) <= MAX_TOOL_OUTPUT_BYTES) {
    return body + suffix;
  }
  suffix = `\n[输出已截断至64KiB${notes.length > 0 ? `；${notes.join("；")}` : ""}]`;
  const prefix = Buffer.from(body).subarray(0, MAX_TOOL_OUTPUT_BYTES - Buffer.byteLength(suffix));
  return new StringDecoder("utf8").write(prefix) + suffix;
}
