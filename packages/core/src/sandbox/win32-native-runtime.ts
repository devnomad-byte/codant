/** One native ingress per original daemon network owner, never per task or global. */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { SandboxNetworkBinding } from "./sandbox-network.js";
import {
  inspectWindowsNativeArtifact,
  windowsNativeDirectory,
  type WindowsNativeArtifact,
} from "./windows-native-artifact.js";

export interface WindowsNativeRuntimeOptions {
  dataDirectory: string;
  ownerId: string;
  network: SandboxNetworkBinding;
  networkIdentity: { ownerId: string; policyId: string };
  authorize: () => void;
}
export interface WindowsNativeRoute {
  readonly sid: string;
  readonly port: number;
}
const readySchema = z
  .object({
    version: z.literal(1),
    type: z.literal("network-ready"),
    ownerId: z.string(),
    policyId: z.string(),
    port: z.number().int().min(1).max(65535),
  })
  .strict();

export class WindowsNativeRuntime {
  readonly #options: WindowsNativeRuntimeOptions;
  readonly #sid: string;
  #child: ChildProcessWithoutNullStreams | undefined;
  #artifact: WindowsNativeArtifact | undefined;
  #opening: Promise<WindowsNativeRoute> | undefined;
  #closed: Promise<void> | undefined;
  #failure: unknown;
  #stopped = false;
  #settled = false;
  constructor(options: WindowsNativeRuntimeOptions) {
    this.#options = options;
    const nonce = randomBytes(16);
    this.#sid = `S-1-5-21-${nonce.readUInt32LE(0)}-${nonce.readUInt32LE(4)}-${nonce.readUInt32LE(8)}-${nonce.readUInt32LE(12)}`;
  }
  assertCurrent(): void {
    if (this.#stopped || this.#failure !== undefined)
      throw new Error("Windows 原网络 owner 已撤销或失败");
    this.#options.authorize();
    this.#options.network.assertCurrent();
  }
  prepare(): Promise<WindowsNativeRoute> {
    this.assertCurrent();
    if (this.#options.network.policy.mode !== "proxy")
      return Promise.resolve({ sid: this.#sid, port: 0 });
    this.#opening ??= this.#open();
    return this.#opening;
  }
  #open(): Promise<WindowsNativeRoute> {
    this.#artifact = inspectWindowsNativeArtifact(windowsNativeDirectory());
    this.assertCurrent();
    const child = spawn(this.#artifact.broker, ["network"], {
      windowsHide: true,
      stdio: "pipe",
      env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR },
    });
    this.#child = child;
    this.#closed = new Promise<void>((resolve, reject) => {
      child.once("error", (cause) => {
        this.#failure ??= cause;
      });
      child.once("close", (code) => {
        this.#settled = true;
        if (code !== 0 || !this.#stopped || this.#failure !== undefined) {
          this.#failure ??= new Error("Windows 原生 ingress 意外关闭");
          reject(this.#failure);
        } else resolve();
      });
    });
    void this.#closed.catch(() => undefined);
    return new Promise((resolve, reject) => {
      let response = Buffer.alloc(0),
        ready = false;
      const fail = (cause: unknown): void => {
        this.#failure ??= cause;
        reject(cause);
        this.stop();
      };
      const timer = setTimeout(() => fail(new Error("Windows 原生 ingress 准备超时")), 10000);
      child.once("error", fail);
      child.once("close", () => {
        clearTimeout(timer);
        if (!ready) fail(new Error("Windows 原生 ingress 未就绪即关闭"));
      });
      child.stdout.on("data", (chunk: Buffer) => {
        if (ready || response.length + chunk.length > 4096) {
          fail(new Error("Windows ingress 控制响应非法"));
          return;
        }
        response = Buffer.concat([response, chunk]);
        if (!response.includes(10)) return;
        try {
          const state = readySchema.parse(
            JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(response)),
          );
          if (
            state.ownerId !== this.#options.networkIdentity.ownerId ||
            state.policyId !== this.#options.networkIdentity.policyId
          )
            throw new Error("Windows ingress 原 owner 不匹配");
          this.assertCurrent();
          ready = true;
          clearTimeout(timer);
          resolve({ sid: this.#sid, port: state.port });
        } catch (cause) {
          fail(cause);
        }
      });
      child.stdin.on("error", fail);
      child.stdout.on("error", fail);
      child.stderr.on("error", fail);
      child.stderr.on("data", () => {
        /* Raw native diagnostics are not persisted or projected. */
      });
      const input = {
        version: 1,
        dataDirectory: this.#options.dataDirectory,
        ownerId: this.#options.networkIdentity.ownerId,
        policyId: this.#options.networkIdentity.policyId,
        upstreamPort: this.#options.network.proxyPort,
        routeSid: this.#sid,
      };
      child.stdin.write(`${JSON.stringify(input)}\n`, (cause) => {
        if (cause) fail(cause);
      });
    });
  }
  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    // EOF revokes the native route and closes accepted connections. No new owner is created.
    this.#child?.stdin.end();
  }
  async drain(): Promise<void> {
    this.stop();
    if (this.#closed) {
      try {
        await this.#closed;
      } catch (cause) {
        this.#failure ??= cause;
      }
    }
    if (this.#child && !this.#settled) throw new Error("Windows 原 ingress 关闭未确认");
    this.#artifact?.close();
    this.#artifact = undefined;
    if (this.#failure !== undefined) throw this.#failure;
  }
}
