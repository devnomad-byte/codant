import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { isAbsolute } from "node:path";

import { assertKeyringProvider, KeyringOperationError } from "./keyring-common.js";
import type { KeyringOperation } from "./keyring-common.js";

export type KeyringCommandReply = Readonly<{
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: Buffer;
  stderrBytes: number;
}>;
export type KeyringCommand = Readonly<{
  executable: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  provider: string;
  operation: KeyringOperation;
  stdin: Buffer;
}>;

type ProcessOwner = { readonly closed: Promise<void> };
const MAX_PENDING = 16;
const MAX_OUTPUT = 64 * 1024;
const MAX_ERROR = 16 * 1024;
const MAX_INPUT = 64 * 1024;
const TIMEOUT_MS = 10_000;

/** Selection is host-owned. No caller-supplied command, shell or inherited model secrets. */
export function keyringCommandEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of [
    "SystemRoot",
    "WINDIR",
    "USERPROFILE",
    "LOCALAPPDATA",
    "APPDATA",
    "TEMP",
    "TMP",
    "HOME",
    "XDG_RUNTIME_DIR",
    "DBUS_SESSION_BUS_ADDRESS",
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
  ]) {
    const value = process.env[name];
    if (value !== undefined && value.length <= 4096 && !value.includes("\0")) env[name] = value;
  }
  return env;
}

/** One real host/client owns every pending child, including rejected operations. */
export class KeyringProcessOwner {
  readonly #owners = new Map<string, ProcessOwner>();

  get hasActiveWork(): boolean {
    return this.#owners.size !== 0;
  }

  /** A rejection never loses the original child; capacity remains held until its close. */
  async run(input: KeyringCommand): Promise<KeyringCommandReply> {
    assertKeyringProvider(input.provider, input.operation);
    if (
      !isAbsolute(input.executable) ||
      input.executable.includes("\0") ||
      input.args.length > 32 ||
      input.args.some((value) => typeof value !== "string" || value.includes("\0")) ||
      input.stdin.length > MAX_INPUT
    )
      throw new KeyringOperationError("invalid", input.operation);
    if (this.#owners.has(input.provider) || this.#owners.size >= MAX_PENDING)
      throw new KeyringOperationError("busy", input.operation);

    let confirmClose!: () => void;
    const owner: ProcessOwner = {
      closed: new Promise<void>((resolve) => {
        confirmClose = resolve;
      }),
    };
    this.#owners.set(input.provider, owner);
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(input.executable, [...input.args], {
        env: { ...input.env },
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch {
      // Synchronous spawn failure produced no child object or pipe to abandon.
      this.#owners.delete(input.provider);
      confirmClose();
      throw new KeyringOperationError("unavailable", input.operation);
    }

    return new Promise<KeyringCommandReply>((resolve, reject) => {
      const output: Buffer[] = [];
      let outputBytes = 0;
      let errorBytes = 0;
      let settled = false;
      let stopped = false;
      let closed = false;
      let firstFailure: KeyringOperationError | undefined;
      const secretInput = Buffer.from(input.stdin);
      const wipeInput = () => {
        secretInput.fill(0);
      };
      const fail = (state: "unknown" | "invalid" | "unavailable") => {
        firstFailure ??= new KeyringOperationError(state, input.operation);
        if (!settled) {
          settled = true;
          reject(firstFailure);
        }
      };
      const stop = (state: "unknown" | "invalid") => {
        fail(state);
        if (!closed && !stopped) {
          stopped = true;
          try {
            child.kill("SIGTERM");
          } catch {
            /* Same owner remains until actual close. */
          }
        }
      };
      const timer = setTimeout(() => {
        stop("unknown");
      }, TIMEOUT_MS);
      child.stdout.on("data", (value: unknown) => {
        if (closed || firstFailure !== undefined) return;
        if (!Buffer.isBuffer(value) || outputBytes + value.length > MAX_OUTPUT) {
          stop("invalid");
          return;
        }
        outputBytes += value.length;
        output.push(Buffer.from(value));
      });
      child.stderr.on("data", (value: unknown) => {
        if (closed || firstFailure !== undefined) return;
        if (!Buffer.isBuffer(value) || errorBytes + value.length > MAX_ERROR) {
          stop("invalid");
          return;
        }
        errorBytes += value.length;
        // Error output is never retained, parsed as a credential or exposed in errors.
      });
      child.stdout.on("error", () => {
        stop("unknown");
      });
      child.stderr.on("error", () => {
        stop("unknown");
      });
      child.stdin.on("error", () => {
        stop("unknown");
      });
      child.on("error", (cause: unknown) => {
        const code =
          typeof cause === "object" && cause !== null && "code" in cause ? cause.code : undefined;
        if (
          child.pid === undefined &&
          (code === "ENOENT" || code === "EACCES" || code === "ENOEXEC")
        )
          fail("unavailable");
        else stop("unknown");
      });
      child.once("close", (code, signal) => {
        closed = true;
        clearTimeout(timer);
        wipeInput();
        if (this.#owners.get(input.provider) === owner) this.#owners.delete(input.provider);
        confirmClose();
        if (!settled) {
          settled = true;
          if (signal !== null) reject(new KeyringOperationError("unknown", input.operation));
          else
            resolve({
              code,
              signal,
              stdout: Buffer.concat(output, outputBytes),
              stderrBytes: errorBytes,
            });
        }
        for (const part of output) part.fill(0);
      });
      try {
        child.stdin.end(secretInput, wipeInput);
      } catch {
        stop("unknown");
      }
    });
  }

  /** Drain only waits the exact original owners. It does not retry, kill or fabricate close. */
  async drain(): Promise<void> {
    await Promise.all([...this.#owners.values()].map((owner) => owner.closed));
  }
}
